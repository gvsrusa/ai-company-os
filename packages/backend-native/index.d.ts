export function designTokenProperties(tree: string): string;
export function decodeScreenshot(data: Buffer): { width: number; height: number; rgba: Buffer };
export function compareScreenshots(
  left: Buffer,
  right: Buffer,
  tolerance: number,
): {
  differingPixels: number;
  totalPixels: number;
  deviation: number;
};

export function can(role: string, action: string): boolean;

interface SecretBinding {
  tenantId: string;
  companyId: string;
  name: string;
  version: number;
}
export function sealVault(
  row: SecretBinding,
  version: number,
  master: Buffer,
  value: Buffer,
): { valueCt: Buffer; dataKeyCt: Buffer };
export function openVault(
  row: SecretBinding,
  version: number,
  master: Buffer,
  wrapped: Buffer,
  value: Buffer,
): Buffer;
export function rewrapVault(
  row: SecretBinding,
  from: number,
  oldKey: Buffer,
  to: number,
  newKey: Buffer,
  wrapped: Buffer,
): Buffer;

export class NativeRateLimiter {
  constructor(limit: number, windowMs: number);
  consume(key: string, now: number): boolean;
}
interface QueuePosition {
  ts: string;
  id: string;
  k: string;
}
export function catalogEventOperations(doc: string): string;
export function diffCatalogEvents(baseline: string, candidate: string, asyncapi: boolean): string;
export function diffOpenApi(baseline: string, candidate: string): string;
export const MAX_PINNED_COMPARISONS: number;
export function orderCatalogVersions(latest: string | null, rows: string, pins: string): string;
export function selectCatalogComparisons(
  versions: string,
  candidateBytes: number,
  budget: string,
): string;
export function catalogImpactEvidence(value: string): string;
export function checkOpenApi(doc: string): string;
export function checkAsyncApi(doc: string): string;
export function checkEventSchema(doc: string): string;
export function schemaStructureIssues(doc: string): string;
export function contractPreflight(doc: string, checkDangling: boolean): string[];
export function workQueueSourceKinds(kind: string): string[];
export function workQueuePage(
  candidates: Array<QueuePosition & { recordType: string }>,
  kind: string | undefined,
  after: QueuePosition | undefined,
  limit: number,
): number[];
export class NativeCursorCodec {
  constructor(key: string);
  seal(scope: string, json: string): string;
  open(scope: string, token: string): string | null;
}

export function stopReportOperation(
  dir: string,
  platform: string,
  poolId: string,
  now: number,
  operation: string,
): Promise<string>;

export class NativeHttpMetrics {
  observe(route: string, method: string, status: number, seconds: number): void;
  render(): string;
}
export function escapeMetricLabel(value: string): string;
export function renderMetricGauges(
  pool: { total: number; idle: number; max: number; waiting: number } | null,
  ops: {
    outbox: number;
    observedMs: number;
    oldestMs?: number | undefined;
    relayMs?: number | undefined;
    schedulerMs?: number | undefined;
  } | null,
): string;

export function workspaceArchive(
  bytes: Buffer,
  destination: string | null,
  mask: number,
): Promise<string | null>;
export function workspaceRevision(bytes: Buffer): string;
export function workspaceTreeRevision(
  base: string,
  files: { path: string; value: string | null }[],
  contents: boolean,
): string;
export function editWorkspaceText(
  before: Buffer,
  request: { revision: string; oldText: string; newText: string; start: number | null },
  maxBytes: number,
  maxSerializedBytes?: number,
): {
  content: string;
  bytes: number;
  sha256: string;
  revision: string;
  start: number;
  removedBytes: number;
  insertedBytes: number;
};

export function workspaceFileRevision(
  root: string,
  relative: string,
  displayPath: string,
  deleting: boolean,
): Promise<{ revision?: string; refusal?: string }>;

export function sandboxTestOutcome(
  runner: 'node_test' | 'python_unittest',
  output: { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean } | null,
): {
  outcome:
    | 'passed'
    | 'failed'
    | 'no_tests'
    | 'all_skipped'
    | 'unreadable_report'
    | 'missing_dependencies'
    | 'timed_out'
    | 'unsupported_runner';
  tests: number | null;
  passing: number | null;
  failed: number | null;
  skipped: number | null;
  todo: number | null;
  expectedFailures: number | null;
};

export function signWorkEnvelope(json: string, key: string): string;
export function verifyWorkEnvelope(
  token: string,
  key: string,
  now: number,
): { runId: string; tenantId: string; exp: number };

export function workspaceLineDiff(
  before: string,
  after: string,
  maxLines: number,
  maxChars: number,
  maxWork: number,
  context: number,
): string;

export const MODEL_MAX_OUTPUT: 4096;
export const MODEL_FRAMING_BASE: 256;
export const MODEL_FRAMING_PER_MESSAGE: 32;
export const MODEL_FRAMING_PER_TOOL: 32;
export function modelInputCeiling(body: string, messages: number, tools: number): number;
export function modelOutputCeiling(total: number, used: number): number;
export function modelStepAllowance(
  total: number,
  usage: readonly { prompt: number; completion: number }[],
): number;
export function modelCallCost(
  prompt: number,
  completion: number,
  promptRate: number,
  completionRate: number,
): number;
export function reserveModelCost(
  prompt: bigint,
  output: bigint,
  promptRate: bigint,
  outputRate: bigint,
): bigint;
export const ROUTE_MIN_SAMPLES: 5;
export const ROUTE_NEUTRAL_REVIEW_RATE: 0.5;
export interface ObservedRouteStats {
  route: string;
  samples: number;
  successRate: number;
  p50LatencyMs: number | null;
  meanCostMicros: number;
  reviewSamples?: number;
  reviewAcceptRate?: number;
}
export function orderModelRoutes(
  routes: readonly string[],
  observed: boolean,
  stats: readonly ObservedRouteStats[],
): string[];
export function nextModelFallback(
  routes: readonly string[],
  index: number,
  allowed: readonly string[],
): { fallback: true; index: number; route: string } | { fallback: false; reason: string };
export function routeReviewRate(
  samples: number | undefined,
  acceptance: number | undefined,
): number;
export function sameReceiptModel(route: string, model: string): boolean;
export function modelUsageReceipt(
  fields: {
    object: string | undefined;
    id: string | undefined;
    model: string | undefined;
    created: number | undefined;
    prompt: number | undefined;
    completion: number | undefined;
  } | null,
  expected: string,
):
  | { kind: 'unusable'; reason: string }
  | {
      kind: 'found';
      record: {
        id: string;
        model: string;
        created: number | null;
        promptTokens: number;
        completionTokens: number;
      };
    };
export function parseModelReply(
  provider: 'ollama' | 'openai-compatible',
  body: string,
  priced: boolean,
):
  | { json: string }
  | { failure: 'malformed' | 'model' | 'type'; message: string; responseId?: string };
export function stripModelReasoning(text: string): string;

export function serializeModelRequest(
  provider: 'ollama' | 'openai-compatible',
  input: string,
  store: boolean,
): string;

export class NativeModelTransport {
  constructor(roots: string[]);
  call(): NativeModelCall;
}
interface NativeModelCall {
  cancel(): void;
  send(
    url: string,
    follow: boolean,
    body?: string,
    authorization?: string,
  ): Promise<{
    status: number;
    body: Buffer;
    incomplete: boolean;
    failure?: 'aborted' | 'not_sent' | 'unknown';
    /** `Retry-After` of a 429, as sent. */
    retryAfter?: string;
  }>;
}

interface NativeVapid {
  readonly publicKey: string;
  readonly subject: string;
  authorization(endpoint: string, now: number): string;
}
export function loadPushVapid(
  publicKey: string,
  privateKey: string,
  subject: string,
): NativeVapid | null;
export function encryptPushPayload(
  plaintext: Buffer,
  point: string,
  auth: string,
  salt?: Buffer,
  sender?: Buffer,
): Buffer;

export function pushDeliveryState(
  status: string,
  attempts: number,
  retry: boolean,
  response: number | null,
  reason: string | null,
): string;
export function pushEndpointDigest(endpoint: string): string;

export function classifyIntegrationAddress(address: string): 'public' | 'loopback' | 'private';
export class NativeOutboundTransport {
  constructor(roots: string[]);
  send(req: {
    url: string;
    method: string;
    headers: { name: string; value: string }[];
    body?: Buffer;
    allowLoopback: boolean;
    allowPrivate: boolean;
    timeoutMs: number;
    maxBytes: number;
    truncate: boolean;
    resolved?: string[];
  }): Promise<{
    status: number;
    headers: Record<string, string>;
    body: Buffer;
    truncated: boolean;
    failure?: 'refused' | 'transient' | 'overflow';
    message?: string;
  }>;
}

export function resolveIntegrationHost(
  host: string,
  allowLoopback: boolean,
  allowPrivate: boolean,
  plain: boolean,
): Promise<{
  addresses: { address: string; family: number }[];
  failure?: string;
  refused: boolean;
}>;

interface ReadonlyReply {
  login?: string;
  columns: string[];
  rows: string[];
  truncated: boolean;
  failure?: 'query' | 'network' | 'outbound' | 'database';
  message?: string;
}
export class NativeReadonlyPostgres {
  constructor(roots: string[]);
  verify(connection: string, allowLoopback: boolean, allowPrivate: boolean): Promise<ReadonlyReply>;
  query(
    connection: string,
    allowLoopback: boolean,
    allowPrivate: boolean,
    query: string,
    rowCap: number,
    maxBytes: number,
  ): Promise<ReadonlyReply>;
}

export function integrationCsv(rows: string[][]): string;

export function signIntegrationEvent(body: Uint8Array, timestamp: number, secret: string): string;
export function verifyIntegrationEvent(
  body: Uint8Array,
  signature: string | undefined,
  timestamp: string | undefined,
  secret: string,
  now: number,
  tolerance: number,
): boolean;

interface NativeRestReply {
  status: number;
  contentType?: string;
  body: string;
  sha256: string;
  truncated: boolean;
  host?: string;
  failure?: 'refused' | 'transient' | 'overflow' | 'credential' | 'url';
  message?: string;
}
export class NativeScopedCall {
  constructor(
    base: string,
    globs: string[],
    method: string,
    path: string,
    query: { key: string; value: string }[],
  );
  readonly url: string;
  send(
    transport: NativeOutboundTransport,
    options: {
      allowLoopback: boolean;
      allowPrivate: boolean;
      token: string | null;
      json?: string;
      hasJson: boolean;
      timeoutMs: number;
    },
  ): Promise<NativeRestReply>;
}
export function probeRestConnection(
  transport: NativeOutboundTransport,
  base: string,
  allowLoopback: boolean,
  allowPrivate: boolean,
  token: string | null,
): Promise<NativeRestReply>;

interface NativeMcpReply {
  json?: string;
  failure?: 'protocol' | 'transient' | 'network' | 'type';
  message?: string;
}
export function parseMcpResponse(type: string, body: string, id: number): NativeMcpReply;
export class NativeMcpClient {
  constructor(
    endpoint: string,
    token: string | null,
    allowLoopback: boolean,
    allowPrivate: boolean,
    timeoutMs?: number,
  );
  connect(transport: NativeOutboundTransport): Promise<NativeMcpReply>;
  list(transport: NativeOutboundTransport): Promise<NativeMcpReply>;
  call(transport: NativeOutboundTransport, name: string, args: string): Promise<NativeMcpReply>;
}

export interface PrototypeView {
  viewport: 'desktop' | 'narrow';
  width: number;
  height: number;
  png: Buffer;
  violations: { id: string; impact: string | null; help: string; nodes: number }[];
  critical: number;
  serious: number;
  cssVars: Record<string, string>;
}

export class NativePrototypeRenderer {
  constructor(node: string, driverScript: string, axeSource: string);
  render(html: string, tokens: string): Promise<PrototypeView[]>;
  close(): Promise<void>;
}

export function acceptanceSummary(json: string, maxBytes: number): string;
export function searchExcerpt(text: string, query: string, max: number): string;
