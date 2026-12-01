import { ProviderError, type RepositoryService } from '@aicos/integrations';
import { githubTransport } from './github-tls.js';

export { githubTransport } from './github-tls.js';

export function githubRepositoryTransport(
  service: (
    token: string,
  ) => Pick<RepositoryService, 'getRepository'> &
    Partial<Pick<RepositoryService, 'downloadTarball'>>,
) {
  return githubTransport(async (req, res) => {
    const archive = /^\/repos\/([^/]+)\/([^/]+)\/tarball\/([a-f0-9]{40})$/.exec(req.url ?? '');
    const route = /^\/repos\/([^/]+)\/([^/]+)(?:\/git\/ref\/heads\/(.+))?$/.exec(req.url ?? '');
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (token && req.method === 'GET' && archive) {
      try {
        const repo = service(token);
        if (!repo.downloadTarball) {
          res.writeHead(404).end();
          return;
        }
        const bytes = await repo.downloadTarball(
          decodeURIComponent(archive[1]!),
          decodeURIComponent(archive[2]!),
          archive[3]!,
        );
        res.setHeader('Content-Type', 'application/gzip');
        res.end(Buffer.from(bytes));
        return;
      } catch (err) {
        if (err instanceof ProviderError && err.status === 0) res.destroy();
        else res.writeHead(err instanceof ProviderError ? err.status : 503).end();
        return;
      }
    }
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
