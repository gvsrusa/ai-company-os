const tok = await (await fetch('http://localhost:8080/realms/aicos/protocol/openid-connect/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'password', client_id: process.env.CID, username: 'alice@alpha.test', password: 'dev-only-Password1!', scope: 'openid' }) })).json();
const r = await fetch(`http://localhost:4000${process.argv[2]}`, { headers: { Authorization: `Bearer ${tok.access_token}`, 'X-Tenant-Id': '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4' } });
console.log(r.status, (await r.text()).slice(0, 3000));
