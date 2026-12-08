import { getCACertificates } from 'node:tls';
import { NativeModelTransport } from '@aicos/backend-native';

let transport: NativeModelTransport | undefined;

/** HTTP boundary for model requests and stored completion receipts. */
export async function modelHttp(url: URL, init: RequestInit): Promise<Response> {
  // Preserve explicitly configured Node proxy routing until the proxy transport is ported.
  if (
    process.env.NODE_USE_ENV_PROXY === '1' ||
    /(?:^|\s)--use-env-proxy(?:\s|$)/.test(process.env.NODE_OPTIONS ?? '') ||
    process.execArgv.includes('--use-env-proxy')
  )
    return fetch(url, init);
  transport ??= new NativeModelTransport(getCACertificates('default'));
  const native = transport.call();
  const signal = init.signal;
  signal?.throwIfAborted();
  const stop = () => native.cancel();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const reply = await native.send(
      url.href,
      init.redirect !== 'manual',
      typeof init.body === 'string' ? init.body : undefined,
      new Headers(init.headers).get('authorization') ?? undefined,
    );
    if (reply.failure) {
      if (reply.failure === 'aborted') signal?.throwIfAborted();
      // The billing adapter distinguishes a proven connection failure from an ambiguous send.
      const error = new TypeError('model request failed');
      if (reply.failure === 'not_sent') Object.assign(error, { cause: { code: 'MODEL_NOT_SENT' } });
      throw error;
    }
    if (reply.incomplete) {
      return new Response(
        new ReadableStream({
          start(c) {
            c.error(new TypeError('incomplete model response'));
          },
        }),
        { status: reply.status },
      );
    }
    const empty = [204, 205, 304].includes(reply.status);
    return new Response(empty ? null : new Uint8Array(reply.body), {
      status: reply.status,
      ...(reply.retryAfter ? { headers: { 'retry-after': reply.retryAfter } } : {}),
    });
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}
