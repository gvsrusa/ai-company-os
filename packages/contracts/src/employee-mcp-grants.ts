import { z } from 'zod';
import { MCP_TOOL_NAME } from '@aicos/domain';
import { Timestamp, Uuid, Version } from './common.js';
import { Connection, DiscoveredTool } from './engineering.js';
import { AgentStatus, IntegrationToolId } from './runtime.js';

/**
 * Cowork 07b: one employee's grant to one MCP server (BATCH2.md §07b). The selection names local
 * tool names only; the server builds `mcp:<alias>:<tool>` from the connection the path names, so a
 * caller can never aim a grant at another server or alias. Effective access follows the same rule
 * as a fresh run: requested ∧ permitted by the company execution policy ∧ discovered on an active
 * connection. Every tool that is not read-only stays high risk and needs `mcp.call` approval.
 */

/** The employee bound of `allowedTools` (`AgentCreate`). */
export const EMPLOYEE_MAX_TOOLS = 30;

/** What the person reviewed; a write is refused as stale when any part has changed. */
export const EmployeeMcpGrantBasis = z
  .object({
    agentVersion: Version,
    /** 0 while the company still uses the default execution policy. */
    policyVersion: z.number().int().min(0),
    connectionVersion: Version,
    /** sha256 over the connection status, its discovered tools and their read-only marks. */
    discoveryDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    lastVerifiedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'EmployeeMcpGrantBasis' });

export const EMPLOYEE_MCP_TOOL_REASONS = [
  'effective',
  'not_requested',
  'not_discovered',
  'connection_inactive',
  'policy_denies',
] as const;

export const EmployeeMcpToolAccess = z
  .object({
    name: z.string().regex(MCP_TOOL_NAME),
    toolId: IntegrationToolId,
    /** Null when the server no longer offers a tool the employee still holds. */
    description: DiscoveredTool.shape.description.nullable(),
    requested: z.boolean(),
    discovered: z.boolean(),
    policyPermitted: z.boolean(),
    effective: z.boolean(),
    risk: z.enum(['read', 'high']),
    approvalRequired: z.boolean(),
    reason: z.enum(EMPLOYEE_MCP_TOOL_REASONS),
  })
  .strict()
  .meta({ id: 'EmployeeMcpToolAccess' });

export const EMPLOYEE_MCP_DISCOVERY = [
  'never_verified',
  'pending',
  'discovered',
  'failed',
  'revoked',
] as const;

export const EmployeeMcpGrantView = z
  .object({
    companyId: Uuid,
    agent: z
      .object({
        id: Uuid,
        name: z.string(),
        roleTitle: z.string(),
        status: AgentStatus,
        version: Version,
      })
      .strict(),
    connection: z
      .object({
        id: Uuid,
        alias: z.string(),
        displayName: z.string(),
        status: Connection.shape.status,
        discovery: z.enum(EMPLOYEE_MCP_DISCOVERY),
        version: Version,
        lastVerifiedAt: Timestamp.nullable(),
        lastError: z.string().nullable(),
      })
      .strict(),
    policy: z.object({ version: z.number().int().min(0), isDefault: z.boolean() }).strict(),
    basis: EmployeeMcpGrantBasis,
    tools: z.array(EmployeeMcpToolAccess),
    /** Grants the employee holds that are not on this server (built-ins, HTTP, other servers). */
    otherGrantCount: z.number().int().min(0),
    maxTools: z.literal(EMPLOYEE_MAX_TOOLS),
    canEdit: z.boolean(),
    observedAt: Timestamp,
    /** The employee version (also the ETag); send it as `If-Match`. */
    version: Version,
  })
  .strict()
  .meta({ id: 'EmployeeMcpGrantView' });

export const EmployeeMcpGrantUpdate = z
  .object({
    tools: z
      .array(z.string().regex(MCP_TOOL_NAME))
      .max(EMPLOYEE_MAX_TOOLS)
      .refine((t) => new Set(t).size === t.length, { message: 'tools must be distinct' }),
    basis: EmployeeMcpGrantBasis.pick({ policyVersion: true, discoveryDigest: true }).strict(),
  })
  .strict()
  .meta({ id: 'EmployeeMcpGrantUpdate' });

export type EmployeeMcpGrantView = z.infer<typeof EmployeeMcpGrantView>;
export type EmployeeMcpToolAccess = z.infer<typeof EmployeeMcpToolAccess>;
export type EmployeeMcpGrantUpdate = z.infer<typeof EmployeeMcpGrantUpdate>;
export type EmployeeMcpGrantBasis = z.infer<typeof EmployeeMcpGrantBasis>;
