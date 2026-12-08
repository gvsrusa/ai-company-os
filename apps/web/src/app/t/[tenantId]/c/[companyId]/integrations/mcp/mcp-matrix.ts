import type { z } from 'zod';
import type {
  Agent as AgentSchema,
  Connection as ConnectionSchema,
  EMPLOYEE_MCP_DISCOVERY,
} from '@aicos/contracts';

type Agent = z.infer<typeof AgentSchema>;
type Connection = z.infer<typeof ConnectionSchema>;

export type Discovery = (typeof EMPLOYEE_MCP_DISCOVERY)[number];

/** The same discovery states the grant read reports (never verified, pending, failed are distinct). */
export function discovery(c: Pick<Connection, 'status' | 'lastVerifiedAt'>): Discovery {
  if (c.status === 'revoked') return 'revoked';
  if (c.status === 'active') return 'discovered';
  if (c.status === 'failed') return 'failed';
  return c.lastVerifiedAt ? 'pending' : 'never_verified';
}

export interface MatrixCell {
  /** Tools of this server the employee holds. */
  requested: number;
  /** Of those, what a fresh run would be given. */
  effective: number;
  /** Held names the server no longer offers. */
  stale: number;
  /** Tools the server's last discovery offered. */
  offered: number;
}

/**
 * One employee × server cell, read from the company lists: requested ∧ permitted by the execution
 * policy ∧ discovered on an active connection (the rule the grant read and a run start apply).
 * The detail read is authoritative; this is the overview.
 */
export function matrixCell(
  agent: Pick<Agent, 'allowedTools'>,
  server: Pick<Connection, 'alias' | 'status' | 'tools'>,
  policyTools: readonly string[],
): MatrixCell {
  const prefix = `mcp:${server.alias ?? ''}:`;
  const held = agent.allowedTools
    .filter((t) => t.startsWith(prefix))
    .map((t) => t.slice(prefix.length));
  const offered = new Set(server.tools.map((t) => t.name));
  return {
    requested: held.length,
    effective:
      server.status === 'active'
        ? held.filter((n) => offered.has(n) && policyTools.includes(prefix + n)).length
        : 0,
    stale: held.filter((n) => !offered.has(n)).length,
    offered: offered.size,
  };
}

export function cellText(c: MatrixCell): string {
  if (c.requested === 0) return 'No tools';
  const base = `${c.requested} granted, ${c.effective} effective`;
  return c.stale ? `${base}, ${c.stale} no longer offered` : base;
}

/** Servers shown as columns: MCP connections, revoked ones only while someone still holds a grant. */
export function serverColumns<C extends Pick<Connection, 'provider' | 'alias' | 'status'>>(
  connections: C[],
  agents: Pick<Agent, 'allowedTools'>[],
): C[] {
  return connections.filter(
    (c) =>
      c.provider === 'mcp' &&
      (c.status !== 'revoked' ||
        agents.some((a) => a.allowedTools.some((t) => t.startsWith(`mcp:${c.alias ?? ''}:`)))),
  );
}
