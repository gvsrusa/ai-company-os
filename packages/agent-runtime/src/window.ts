import type { ChatMessage, ToolCall } from './model.js';
import { untrusted } from './tools.js';

/**
 * ADR-0137: the bounded model-facing conversation of a private-pool run.
 *
 * Every model step of a pool run is one pool job that carries the whole conversation. The run's
 * own record (events, artifacts, the workflow's message list, publication inputs) is never
 * changed; this module only derives what one call sends. It keeps, as they are, the pinned
 * messages (instructions and run brief), every message the caller marks as kept (the current
 * repair request) and the latest turn. Older turns are first shortened (long call arguments and
 * results replaced by short factual records: path, operation, recorded outcome and the verified
 * digest when there is one), then, oldest first, left out as whole turns (an assistant message
 * with all of its tool results), so call/result pairing always holds. A left-out stretch is
 * named by one platform note. Pure and deterministic: it runs inside the Temporal workflow.
 */

/** At most this many messages in one private model call (the pool contract's own cap). */
export const POOL_MODEL_MAX_MESSAGES = 500;

/**
 * ADR-0147: the bound of one hosted model step's serialized activity input (the Temporal payload
 * the workflow schedules: envelope token, sequence, route index, usage, tools, the window record
 * and the messages), well inside Temporal's payload limits and the history it is recorded in.
 */
export const HOSTED_MODEL_INPUT_MAX_BYTES = 512 * 1024;
/** What the payload encoding adds around the JSON input (metadata, framing); counted too. */
export const HOSTED_PAYLOAD_OVERHEAD_BYTES = 256;

/** Which transport a window is bounded for: its limit as the model's notes name it. */
export type WindowTransport = 'pool' | 'hosted';
const LIMIT_TEXT: Record<WindowTransport, string> = {
  pool: "the private worker's job limit",
  hosted: "the platform's model request limit",
};

/** UTF-8 length of a string, exactly as Buffer.byteLength counts it (a lone surrogate: 3). */
export function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i += 1;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

/** The UTF-8 length of a value's JSON serialization (what a pool job body measures). */
export const jsonBytes = (v: unknown): number => utf8Bytes(JSON.stringify(v) ?? 'null');

/** What a window must always keep, by position in the run's conversation. */
export interface WindowShape {
  /** Leading messages sent as they are: the instructions and the run brief. */
  pinned: number;
  /** Later positions always sent as they are (a repair request). */
  keep: readonly number[];
}

export interface ModelWindowInput extends WindowShape {
  messages: readonly ChatMessage[];
  /** The serialized job without its messages: the whole job body with `messages: []`. */
  fixedBytes: number;
  limitBytes: number;
  maxMessages?: number;
  /** Names the limit in the platform's notes; default `pool` (ADR-0137 wording). */
  transport?: WindowTransport;
}

export type ModelWindow =
  | {
      ok: true;
      messages: ChatMessage[];
      /** The serialized size of the whole job with these messages. */
      bytes: number;
      shortenedTurns: number;
      omittedTurns: number;
      /** ADR-0147: the whole job with every message as it is (what was not sent is the rest). */
      fullBytes: number;
      fullMessages: number;
    }
  | {
      ok: false;
      /** The whole job with only what cannot be left out (pinned, kept, latest turn, a note). */
      bytes: number;
      messages: number;
    };

type Form = 'full' | 'short' | 'omitted';
interface Turn {
  start: number;
  end: number;
}

/** Positions of the turns after the head: each from an assistant message to the next one. */
function turnsOf(
  messages: readonly ChatMessage[],
  pinned: number,
): { head: number; turns: Turn[] } {
  let head = Math.min(pinned, messages.length);
  while (head < messages.length && messages[head]?.role !== 'assistant') head += 1;
  const turns: Turn[] = [];
  messages.forEach((m, i) => {
    if (i < head) return;
    const last = turns.at(-1);
    if (m.role === 'assistant' || !last) turns.push({ start: i, end: i + 1 });
    else last.end = i + 1;
  });
  return { head, turns };
}

/** The note that names left-out turns; platform text only (nothing from the model or a tool). */
export function omissionNote(
  turns: number,
  calls: number,
  transport: WindowTransport = 'pool',
): ChatMessage {
  return {
    role: 'user',
    content: `[Platform note] ${turns} earlier turn${turns === 1 ? '' : 's'} of this run (${calls} tool call${calls === 1 ? '' : 's'}) are left out of this conversation so that it fits ${LIMIT_TEXT[transport]}. Nothing was undone: every write recorded as committed is still in the working copy. Use workspace_read or workspace_list to look at files again.`,
  };
}

const LONG_STRING = 256;
const LONG_TEXT = 2000;
const SMALL_RESULT = 512;

function shortValue(v: unknown): unknown {
  if (typeof v === 'string')
    return v.length > LONG_STRING
      ? `[${utf8Bytes(v)} bytes left out of this earlier call by the platform]`
      : v;
  if (Array.isArray(v)) return v.map(shortValue);
  if (v !== null && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shortValue(x)]));
  return v;
}

function shortCall(c: ToolCall): ToolCall {
  return { ...c, arguments: shortValue(c.arguments) as Record<string, unknown> };
}

function shortText(s: string): string {
  if (s.length <= LONG_TEXT) return s;
  return `${s.slice(0, LONG_TEXT / 2)}\n[${s.length - LONG_TEXT / 2} more characters of this earlier answer left out by the platform]`;
}

/** Operations whose committed result is a new file content (ADR-0147: the edit too). */
const WRITES = new Set(['workspace_write', 'workspace_edit']);
const WRAPPED = /^<tool_result name="([A-Za-z0-9_.:-]*)" trust="untrusted-data">\n([^\n]*)\n/;
const str = (v: unknown, max = 300) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
const pick = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/**
 * The short factual record of an earlier tool result: the operation, its path, the recorded
 * outcome (a refused write says nothing was written; a committed one carries the verified
 * digest), never the content. Values from the result stay untrusted data in the wrapper.
 */
export function resultRecord(
  name: string,
  content: string,
  args: Record<string, unknown> | undefined,
  transport: WindowTransport = 'pool',
): string {
  if (utf8Bytes(content) <= SMALL_RESULT) return content;
  const path = str(args?.path);
  let facts: Record<string, unknown>;
  const m = WRAPPED.exec(content);
  let data: Record<string, unknown> | null = null;
  if (m) {
    try {
      const parsed = JSON.parse(m[2] ?? '') as unknown;
      if (parsed !== null && typeof parsed === 'object') data = parsed as Record<string, unknown>;
    } catch {
      data = null;
    }
  }
  if (content.startsWith('Refused:')) {
    facts = { operation: name, path, outcome: 'refused', reason: content.slice(9, 309) };
  } else if (!m || !data) {
    facts = { operation: name, path, outcome: 'recorded', resultBytes: utf8Bytes(content) };
  } else if (m[1] === 'tool_error') {
    facts = {
      operation: name,
      path,
      outcome: WRITES.has(name) ? 'refused: nothing was written' : 'failed',
      message: str(data.message),
    };
  } else if (WRITES.has(name)) {
    facts = {
      operation: name,
      path: str(data.written) ?? str(data.edited) ?? path,
      outcome: 'committed',
      sha256: str(data.sha256, 64),
    };
  } else if (name === 'workspace_read') {
    facts = pick({
      operation: name,
      path: str(data.path) ?? path,
      outcome: 'read',
      start: num(data.start),
      end: num(data.end),
      size: num(data.size),
      bytes: typeof data.content === 'string' ? utf8Bytes(data.content) : undefined,
      complete: typeof data.complete === 'boolean' ? data.complete : undefined,
      // ADR-0151: the revision a page or whole read gave (what an edit names).
      revision: str(data.revision, 71),
    });
  } else if (name === 'workspace_search') {
    // ADR-0151: what was searched and whether it was exhaustive, never the excerpts.
    facts = pick({
      operation: name,
      path: str(data.path) ?? path,
      outcome: 'searched',
      matches: Array.isArray(data.matches) ? data.matches.length : undefined,
      exhaustive: typeof data.exhaustive === 'boolean' ? data.exhaustive : undefined,
    });
  } else if (name === 'workspace_children') {
    // ADR-0156: which directory was listed and how far, never the names.
    facts = pick({
      operation: name,
      path: str(data.path) ?? path,
      outcome: 'listed',
      entries: Array.isArray(data.entries) ? data.entries.length : undefined,
      complete: typeof data.complete === 'boolean' ? data.complete : undefined,
    });
  } else if (name === 'workspace_list') {
    facts = pick({
      operation: name,
      path: str(data.path) ?? path,
      outcome: 'listed',
      files: Array.isArray(data.files) ? data.files.length : undefined,
      total: num(data.total),
      complete: typeof data.complete === 'boolean' ? data.complete : undefined,
    });
  } else if (name === 'run_tests') {
    facts = pick({
      operation: name,
      outcome: str(data.outcome, 40),
      tests: num(data.tests),
      exitCode: num(data.exitCode),
      timedOut: typeof data.timedOut === 'boolean' ? data.timedOut : undefined,
    });
  } else {
    facts = { operation: name, outcome: 'succeeded', resultBytes: utf8Bytes(content) };
  }
  return `${untrusted(name, pick({ earlierResult: true, ...facts }))}\nThis earlier result was shortened by the platform to keep the conversation within ${LIMIT_TEXT[transport]}; read the file again with workspace_read if you need its content.`;
}

function shortTurn(
  messages: readonly ChatMessage[],
  t: Turn,
  keep: ReadonlySet<number>,
  transport: WindowTransport,
) {
  const out: ChatMessage[] = [];
  const a = messages[t.start] as Extract<ChatMessage, { role: 'assistant' }>;
  const args = new Map((a.toolCalls ?? []).map((c) => [c.id, c.arguments]));
  out.push({
    ...a,
    content: shortText(a.content),
    ...(a.toolCalls ? { toolCalls: a.toolCalls.map(shortCall) } : {}),
  });
  messages.slice(t.start + 1, t.end).forEach((m, j) => {
    if (m.role === 'tool')
      out.push({
        ...m,
        content: resultRecord(m.name, m.content, args.get(m.toolCallId), transport),
      });
    else
      out.push(
        keep.has(t.start + 1 + j) || m.role === 'assistant'
          ? m
          : { ...m, content: shortText(m.content) },
      );
  });
  return out;
}

function keptOf(messages: readonly ChatMessage[], t: Turn, keep: ReadonlySet<number>) {
  return messages.slice(t.start, t.end).filter((_, j) => keep.has(t.start + j));
}

const callsOf = (m: ChatMessage) => (m.role === 'assistant' ? (m.toolCalls?.length ?? 0) : 0);

/** The model-facing conversation for one call within the job limit, or what cannot fit. */
export function modelWindow(input: ModelWindowInput): ModelWindow {
  const max = input.maxMessages ?? POOL_MODEL_MAX_MESSAGES;
  const { messages } = input;
  const keep = new Set(input.keep);
  const { head, turns } = turnsOf(messages, input.pinned);
  const forms: Form[] = turns.map(() => 'full');
  type Part = {
    turn: Turn;
    full: ChatMessage[];
    short: ChatMessage[] | null;
    kept: ChatMessage[];
    stats: Partial<Record<Form, { bytes: number; n: number }>>;
  };
  const parts: Part[] = turns.map((t) => ({
    turn: t,
    full: messages.slice(t.start, t.end),
    short: null,
    kept: keptOf(messages, t, keep),
    stats: {},
  }));
  const sizes = (list: readonly ChatMessage[]) => list.reduce((s, m) => s + jsonBytes(m), 0);
  const headMsgs = messages.slice(0, head);
  const headBytes = sizes(headMsgs);
  const listOf = (p: Part, f: Form): ChatMessage[] => {
    if (f === 'full') return p.full;
    if (f === 'omitted') return p.kept;
    p.short ??= shortTurn(messages, p.turn, keep, input.transport ?? 'pool');
    return p.short;
  };
  const stat = (p: Part, f: Form) => {
    const hit = p.stats[f];
    if (hit) return hit;
    const list = listOf(p, f);
    const s = { bytes: sizes(list), n: list.length };
    p.stats[f] = s;
    return s;
  };
  const note = () => {
    let omitted = 0;
    let calls = 0;
    parts.forEach((p, i) => {
      if (forms[i] !== 'omitted') return;
      omitted += 1;
      calls += p.full[0] ? callsOf(p.full[0]) : 0;
    });
    return omitted ? omissionNote(omitted, calls, input.transport ?? 'pool') : null;
  };
  const measure = () => {
    const n0 = note();
    let n = headMsgs.length + (n0 ? 1 : 0);
    let bytes = headBytes + (n0 ? jsonBytes(n0) : 0);
    parts.forEach((p, i) => {
      const s = stat(p, forms[i] ?? 'full');
      n += s.n;
      bytes += s.bytes;
    });
    // The array: brackets and one comma between messages; `fixedBytes` already counts `[]`.
    return { n, bytes: input.fixedBytes + bytes + Math.max(0, n - 1) };
  };
  const fits = (m: { n: number; bytes: number }) => m.n <= max && m.bytes <= input.limitBytes;
  const older = turns.length - 1; // the latest turn always stays as it is
  let m = measure();
  const full = m;
  // The message cap first (shortening never removes a message), then the byte limit.
  for (let i = 0; i < older && m.n > max; i += 1) {
    forms[i] = 'omitted';
    m = measure();
  }
  for (let i = 0; i < older && !fits(m); i += 1) {
    if (forms[i] !== 'full') continue;
    forms[i] = 'short';
    m = measure();
  }
  for (let i = 0; i < older && !fits(m); i += 1) {
    if (forms[i] === 'omitted') continue;
    forms[i] = 'omitted';
    m = measure();
  }
  if (!fits(m)) return { ok: false, bytes: m.bytes, messages: m.n };
  const n0 = note();
  const out: ChatMessage[] = [...headMsgs];
  if (n0) out.push(n0);
  parts.forEach((p, i) => out.push(...listOf(p, forms[i] ?? 'full')));
  return {
    ok: true,
    messages: out,
    bytes: m.bytes,
    shortenedTurns: forms.filter((f) => f === 'short').length,
    omittedTurns: forms.filter((f) => f === 'omitted').length,
    fullBytes: full.bytes,
    fullMessages: full.n,
  };
}

/**
 * What one model step can never leave out, measured without the job's own fields: the serialized
 * messages and tools beyond the empty arrays of the job body. The platform adds the route's (and
 * its fallback's) fields and refuses a step whose indispensable job is over the limit before any
 * spend is held or anything is dispatched.
 */
export function indispensable(
  messages: readonly ChatMessage[],
  shape: WindowShape,
  tools: unknown,
): { payloadBytes: number; messages: number } {
  // A limit of 0 forces every older turn out: what remains is the indispensable conversation.
  const w = modelWindow({ ...shape, messages, fixedBytes: 2, limitBytes: 0, maxMessages: 0 });
  const bytes = w.bytes - 2 + (jsonBytes(tools) - 2);
  return { payloadBytes: bytes, messages: w.ok ? w.messages.length : w.messages };
}
