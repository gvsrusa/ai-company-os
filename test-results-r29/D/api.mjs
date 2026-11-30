export const API = 'http://localhost:4000';
export async function client(tenant, user = 'alice@alpha.test') {
  const tok = await (
    await fetch('http://localhost:8080/realms/aicos/protocol/openid-connect/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'password', client_id: 'aicos-test', username: user, password: 'dev-only-Password1!', scope: 'openid' }),
    })
  ).json();
  return async (method, path, body, ifMatch) => {
    const r = await fetch(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${tok.access_token}`, 'x-tenant-id': tenant, 'content-type': 'application/json', ...(ifMatch ? { 'if-match': `"${ifMatch}"` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
}
