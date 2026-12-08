import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { sha } from './skill-intake.js';

/**
 * A local stand-in for a read-only public skill registry (ADR-0234, `skill-registry-v1`). The
 * adapter is not yet qualified, so tests never reach a public registry: this loopback server
 * answers search, package and archive GETs for the packages it holds, and records every request
 * it received (method, URL, headers, body) so tests can inspect exactly what left the API.
 *
 * Knobs: `extraResults` (mixed search results), `redirects` (path → Location, answered 302),
 * `serve` (package@version → bytes served instead of the listed bytes), `claim` (package@version
 * → digest listed instead of the real one), `down` (answer 503), `raw` (path → [status, body]).
 */
export interface StandInVersion {
  version: string;
  bytes: Buffer;
  yanked?: boolean;
  publishedAt?: string;
}
export interface StandInPackage {
  package: string;
  name: string;
  description?: string;
  publisher: string;
  versions: StandInVersion[];
  reputation?: { value: number; source: string; observedAt: string } | null;
}
export interface StandInRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}
export interface SkillRegistryStandIn {
  url: string;
  packages: Map<string, StandInPackage>;
  requests: StandInRequest[];
  extraResults: unknown[];
  redirects: Map<string, string>;
  serve: Map<string, Buffer>;
  claim: Map<string, string>;
  raw: Map<string, [number, string]>;
  down: boolean;
  /** Replace (or add) one version's bytes, as a registry republishing a version would. */
  republish(pkg: string, version: string, bytes: Buffer): void;
  close(): Promise<void>;
}

export async function startSkillRegistryStandIn(
  packages: StandInPackage[],
): Promise<SkillRegistryStandIn> {
  const state: SkillRegistryStandIn = {
    url: '',
    packages: new Map(packages.map((p) => [p.package, p])),
    requests: [],
    extraResults: [],
    redirects: new Map(),
    serve: new Map(),
    claim: new Map(),
    raw: new Map(),
    down: false,
    republish(pkg, version, bytes) {
      const p = state.packages.get(pkg)!;
      const v = p.versions.find((x) => x.version === version);
      if (v) v.bytes = bytes;
      else p.versions.push({ version, bytes });
    },
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      state.requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: { ...req.headers },
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const u = new URL(req.url ?? '/', 'http://stand-in');
      if (req.method !== 'GET') return json(res, 405, { error: 'read-only' });
      if (state.down) return json(res, 503, { error: 'down' });
      const redirect = state.redirects.get(u.pathname);
      if (redirect) {
        res.writeHead(302, { location: redirect });
        return res.end();
      }
      const raw = state.raw.get(u.pathname);
      if (raw) {
        res.writeHead(raw[0], { 'content-type': 'application/json' });
        return res.end(raw[1]);
      }
      const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      if (parts[0] !== 'v1' || parts[1] !== 'skills') return json(res, 404, {});
      if (parts.length === 2) {
        const q = (u.searchParams.get('q') ?? '').toLowerCase();
        const results = [...state.packages.values()]
          .filter((p) => `${p.package} ${p.name} ${p.description ?? ''}`.toLowerCase().includes(q))
          .map((p) => ({
            kind: 'skill',
            package: p.package,
            name: p.name,
            description: p.description ?? '',
            publisher: p.publisher,
            latestVersion: p.versions.at(-1)!.version,
          }));
        return json(res, 200, { results: [...results, ...state.extraResults] });
      }
      const p = state.packages.get(parts[2]!);
      if (!p) return json(res, 404, {});
      if (parts.length === 3)
        return json(res, 200, {
          package: p.package,
          name: p.name,
          description: p.description ?? '',
          publisher: p.publisher,
          versions: p.versions.map((v) => ({
            version: v.version,
            digest: state.claim.get(`${p.package}@${v.version}`) ?? sha(v.bytes),
            bytes: v.bytes.length,
            publishedAt: v.publishedAt ?? '2026-11-01T00:00:00Z',
            yanked: v.yanked ?? false,
          })),
          ...(p.reputation === undefined ? {} : { reputation: p.reputation }),
        });
      const v = p.versions.find((x) => x.version === parts[3]);
      if (!v || parts[4] !== 'archive' || parts.length !== 5) return json(res, 404, {});
      const bytes = state.serve.get(`${p.package}@${v.version}`) ?? v.bytes;
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': bytes.length });
      res.end(bytes);
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return state;
}
