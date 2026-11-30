import { SearchPage } from '@aicos/contracts';
import type { ApiClient } from './api.js';
import { compareApiRead } from './native-api.js';

export function runFinder(url: () => string, tenant: () => string) {
  const path = (query: Record<string, string>, id: string) =>
    `/v1/tenants/${id}/run-search?${new URLSearchParams(query)}`;
  return {
    find: (client: ApiClient, query: Record<string, string>, id = tenant()) =>
      client.at(url()).get(path(query, id)),
    ok: async (client: ApiClient, query: Record<string, string>, id = tenant()) =>
      SearchPage.parse(await compareApiRead(client.at(url()), client, path(query, id), {})),
  };
}
