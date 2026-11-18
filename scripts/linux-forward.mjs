// Container-only helper for scripts/verify-linux.sh: forwards the loopback ports the test suites
// and the OIDC issuer (http://localhost:8080) expect to the Compose service hostnames, so the
// suites run unmodified inside a container on the Compose network. No dependencies.
import { createServer, connect } from 'node:net';

const MAP = [
  [55432, 'postgres', 5432],
  [8080, 'keycloak', 8080],
  [7233, 'temporal', 7233],
];
for (const [local, host, port] of MAP) {
  createServer((c) => {
    const u = connect(port, host);
    c.pipe(u).pipe(c);
    const end = () => (c.destroy(), u.destroy());
    c.on('error', end);
    u.on('error', end);
  }).listen(local, '127.0.0.1', () => console.log(`forward 127.0.0.1:${local} -> ${host}:${port}`));
}
