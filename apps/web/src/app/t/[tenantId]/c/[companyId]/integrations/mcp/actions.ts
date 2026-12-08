'use server';

import { revalidatePath } from 'next/cache';
import { EmployeeMcpGrantView } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/**
 * Saves one employee's grant to one MCP server (Cowork 07b). The basis the person reviewed travels
 * with the selection; a changed employee, policy or discovery comes back as a stale result and the
 * page re-renders with the current state while the client keeps the unsaved selection.
 */
export async function saveMcpGrantAction(
  tenantId: string,
  companyId: string,
  agentId: string,
  connectionId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const tools = fd.getAll('tools').filter((x): x is string => typeof x === 'string');
  const version = Number(text(fd, 'version'));
  const r = await api(
    EmployeeMcpGrantView,
    `/v1/agents/${encodeURIComponent(agentId)}/mcp-grants/${encodeURIComponent(connectionId)}`,
    {
      method: 'PUT',
      body: {
        tools,
        basis: {
          policyVersion: Number(text(fd, 'policyVersion')),
          discoveryDigest: text(fd, 'discoveryDigest'),
        },
      },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/c/${companyId}/integrations/mcp`);
  if (!r.ok) {
    if (r.status === 412)
      return {
        error: `${r.problem.detail} Your selection is kept; the current state is shown, so review the changes and save again.`,
      };
    return fromProblem(r.problem, {});
  }
  return {
    done: `Saved. ${r.data.agent.name} now holds ${r.data.tools.filter((t) => t.requested).length} tool(s) on ${r.data.connection.displayName}.`,
  };
}
