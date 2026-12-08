import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

/**
 * A local stand-in for the Telegram Bot API (ADR-0232). The adapter is not yet qualified, so
 * tests never reach Telegram: this loopback server answers `getMe` and `sendMessage` for the
 * tokens it knows and records every send it received. `next` scripts how the following sends are
 * answered: delivered, rate limited (429 with retry_after), rejected (400/403), a server error
 * (500, ambiguous) or a dropped connection after the request arrived (ambiguous).
 */
export type SendMode = 'ok' | '429' | '400' | '403' | '500' | 'drop';

export interface StandInSend {
  token: string;
  /** sendMessage, sendDocument or sendPhoto. */
  method: string;
  chatId: number;
  text: string;
  /** Cowork 20b: the file a sendDocument / sendPhoto carried. */
  file?: { field: string; name: string; type: string; bytes: Buffer };
  answered: SendMode;
}

/** Parse a multipart/form-data body into its fields and the one file part. */
function multipart(raw: Buffer, contentType: string) {
  const boundary = /boundary=([^;]+)/.exec(contentType)?.[1];
  const fields: Record<string, string> = {};
  let file: StandInSend['file'];
  if (!boundary) return { fields, file };
  const sep = Buffer.from(`--${boundary}`);
  let at = raw.indexOf(sep);
  while (at !== -1) {
    const next = raw.indexOf(sep, at + sep.length);
    if (next === -1) break;
    const part = raw.subarray(at + sep.length + 2, next - 2);
    const split = part.indexOf('\r\n\r\n');
    const head = part.subarray(0, split).toString('utf8');
    const body = part.subarray(split + 4);
    const name = /name="([^"]+)"/.exec(head)?.[1] ?? '';
    const filename = /filename="([^"]*)"/.exec(head)?.[1];
    if (filename !== undefined)
      file = {
        field: name,
        name: filename,
        type: /Content-Type: ([^\r\n]+)/i.exec(head)?.[1] ?? '',
        bytes: Buffer.from(body),
      };
    else fields[name] = body.toString('utf8');
    at = next;
  }
  return { fields, file };
}

export interface TelegramStandIn {
  url: string;
  bots: Map<string, { id: number; username: string }>;
  sends: StandInSend[];
  next: SendMode[];
  retryAfter: number;
  /** Messages the stand-in confirmed (as Telegram would hold them). */
  delivered(): StandInSend[];
  close(): Promise<void>;
}

export async function startTelegramStandIn(
  bots: Record<string, { id: number; username: string }>,
): Promise<TelegramStandIn> {
  let messageId = 1000;
  const state: TelegramStandIn = {
    url: '',
    bots: new Map(Object.entries(bots)),
    sends: [],
    next: [],
    retryAfter: 2,
    delivered: () => state.sends.filter((s) => s.answered === 'ok'),
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
  const reply = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const read = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  };
  const server = createServer((req, res) => {
    void (async () => {
      const m = /^\/bot([^/]+)\/(getMe|sendMessage|sendDocument|sendPhoto)$/.exec(req.url ?? '');
      const raw = await read(req);
      if (!m) return reply(res, 404, { ok: false, error_code: 404, description: 'Not Found' });
      const [, token, method] = m;
      const bot = state.bots.get(token!);
      if (!bot) return reply(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
      if (method === 'getMe')
        return reply(res, 200, {
          ok: true,
          result: { id: bot.id, is_bot: true, first_name: 'Test bot', username: bot.username },
        });
      let body: { chat_id: number; text: string };
      let file: StandInSend['file'];
      if (method === 'sendMessage') {
        body = JSON.parse(raw.toString('utf8') || '{}') as { chat_id: number; text: string };
      } else {
        const parsed = multipart(raw, String(req.headers['content-type'] ?? ''));
        body = { chat_id: Number(parsed.fields.chat_id), text: parsed.fields.caption ?? '' };
        file = parsed.file;
      }
      const mode = state.next.shift() ?? 'ok';
      state.sends.push({
        token: token!,
        method: method!,
        chatId: body.chat_id,
        text: body.text,
        ...(file ? { file } : {}),
        answered: mode,
      });
      switch (mode) {
        case 'ok':
          return reply(res, 200, {
            ok: true,
            result: { message_id: ++messageId, chat: { id: body.chat_id }, text: body.text },
          });
        case '429':
          return reply(res, 429, {
            ok: false,
            error_code: 429,
            description: 'Too Many Requests',
            parameters: { retry_after: state.retryAfter },
          });
        case '400':
          return reply(res, 400, { ok: false, error_code: 400, description: 'Bad Request' });
        case '403':
          return reply(res, 403, { ok: false, error_code: 403, description: 'Forbidden' });
        case '500':
          return reply(res, 500, { ok: false, error_code: 500, description: 'Internal' });
        case 'drop':
          req.socket.destroy();
      }
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return state;
}
