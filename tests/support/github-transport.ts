import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as httpServer, type RequestListener } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { ProviderError, type RepositoryService } from '@aicos/integrations';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Serve the fixed GitHub origin locally through a CONNECT proxy trusted only by the test child. */
export async function githubTransport(handler: RequestListener) {
  const dir = mkdtempSync(join(tmpdir(), 'aicos-github-'));
  const openssl = (...args: string[]) =>
    execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  const sockets = new Set<Duplex>();
  const proxy = httpServer();
  try {
    openssl(
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=AI Company OS test CA',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-keyout',
      'ca.key',
      '-out',
      'ca.pem',
    );
    openssl(
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      '/CN=api.github.com',
      '-keyout',
      'server.key',
      '-out',
      'server.csr',
    );
    writeFileSync(
      join(dir, 'extensions'),
      'subjectAltName=DNS:api.github.com\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n',
    );
    openssl(
      'x509',
      '-req',
      '-in',
      'server.csr',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-days',
      '1',
      '-extfile',
      'extensions',
      '-out',
      'server.pem',
    );
    const server = httpsServer(
      { key: readFileSync(join(dir, 'server.key')), cert: readFileSync(join(dir, 'server.pem')) },
      handler,
    );
    proxy.on('connect', (req, socket, head) => {
      if (req.url !== 'api.github.com:443') {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) socket.unshift(head);
      server.emit('connection', socket);
    });
    await new Promise<void>((resolve, reject) => {
      proxy.once('error', reject);
      proxy.listen(0, '127.0.0.1', resolve);
    });
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('GitHub fixture has no port');
    return {
      env: {
        NODE_EXTRA_CA_CERTS: join(dir, 'ca.pem'),
        NODE_USE_ENV_PROXY: '1',
        https_proxy: `http://127.0.0.1:${address.port}`,
        no_proxy: 'localhost,127.0.0.1',
      },
      async close() {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (e) {
    proxy.close();
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

export function githubRepositoryTransport(
  service: (token: string) => Pick<RepositoryService, 'getRepository'>,
) {
  return githubTransport(async (req, res) => {
    const route = /^\/repos\/([^/]+)\/([^/]+)(?:\/git\/ref\/heads\/(.+))?$/.exec(req.url ?? '');
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token || req.method !== 'GET' || !route) {
      res.writeHead(token ? 404 : 401).end();
      return;
    }
    try {
      const r = await service(token).getRepository(
        decodeURIComponent(route[1]!),
        decodeURIComponent(route[2]!),
      );
      if (route[3] && decodeURIComponent(route[3]) !== r.defaultBranch) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify(
          route[3]
            ? { object: { sha: r.headSha } }
            : {
                id: Number(r.providerRepoId),
                owner: { login: r.owner },
                name: r.name,
                default_branch: r.defaultBranch,
                private: r.visibility === 'private',
              },
        ),
      );
    } catch (err) {
      if (err instanceof ProviderError && err.status === 0) {
        res.destroy();
      } else {
        res.writeHead(err instanceof ProviderError ? err.status : 503).end();
      }
    }
  });
}
