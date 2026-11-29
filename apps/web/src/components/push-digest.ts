/**
 * SHA-256 of a push endpoint, base64url without padding: the API's `endpointDigest` (ADR-0141).
 * Lets this browser find its own subscription in "My notification devices" without the list
 * carrying endpoint URLs. Null where Web Crypto is unavailable (not a secure context).
 */
export async function endpointDigest(endpoint: string): Promise<string | null> {
  if (!globalThis.crypto?.subtle) return null;
  const bytes = new Uint8Array(
    await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint)),
  );
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
