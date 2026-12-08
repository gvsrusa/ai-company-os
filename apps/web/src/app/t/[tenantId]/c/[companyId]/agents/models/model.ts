import type {
  Agent,
  ExecutionPolicy,
  ModelEndpoint,
  ModelRouteVerificationResult,
} from '@aicos/contracts';
import type { z } from 'zod';

/**
 * Cowork 07a: what the Models and providers page shows about each model route, derived only from
 * the employee, policy and endpoint reads and the verification receipts. A configured endpoint by
 * itself supplies no capability or health fact: only a current receipt says what was observed.
 */
type AgentT = z.infer<typeof Agent>;
type PolicyT = z.infer<typeof ExecutionPolicy>;
type EndpointT = z.infer<typeof ModelEndpoint>;
type Receipt = ModelRouteVerificationResult;

export type Provider =
  | { kind: 'ollama'; model: string }
  | { kind: 'endpoint'; alias: string; model: string; endpoint: EndpointT | null }
  | { kind: 'other'; provider: string };

export function provider(route: string, endpoints: EndpointT[]): Provider {
  const [name = '', ...rest] = route.split(':');
  if (name === 'ollama') return { kind: 'ollama', model: rest.join(':') };
  if (name === 'openai-compatible' && rest.length >= 2) {
    const [alias = '', ...model] = rest;
    return {
      kind: 'endpoint',
      alias,
      model: model.join(':'),
      endpoint: endpoints.find((e) => e.alias === alias) ?? null,
    };
  }
  return { kind: 'other', provider: name };
}

export type Price =
  | { kind: 'configured'; prompt: number; completion: number }
  | { kind: 'zero'; local: boolean }
  | { kind: 'unknown'; why: string };

/** The price a run is charged for this route, by the same rules as the API's receipts. */
export function price(p: Provider): Price {
  if (p.kind === 'ollama') return { kind: 'zero', local: true };
  if (p.kind === 'other')
    return { kind: 'unknown', why: `No price is configured for the ${p.provider} provider.` };
  if (!p.endpoint)
    return { kind: 'unknown', why: `No endpoint named ${p.alias} is configured for this company.` };
  const { pricePer1kPromptMicros: prompt, pricePer1kCompletionMicros: completion } = p.endpoint;
  return prompt === 0 && completion === 0
    ? { kind: 'zero', local: false }
    : { kind: 'configured', prompt, completion };
}

/** An employee's use of one route: its place in the order and why it may or may not be used. */
export type Use = {
  agent: AgentT;
  position: number;
  allowed: boolean;
  reason: string;
};

export function routeUse(agent: AgentT, route: string, policy: PolicyT): Use | null {
  const position = agent.modelRoutes.indexOf(route);
  if (position < 0) return null;
  const allowed = policy.allowedModelRoutes.includes(route);
  const v = policyLabel(policy);
  let reason: string;
  if (!allowed) reason = `Not allowed by ${v}, so it is skipped.`;
  else if (policy.routing === 'observed')
    reason = `Allowed by ${v}. Observed routing ranks allowed routes by measured success, latency and cost.`;
  else if (position === 0) {
    reason = `Preferred route, allowed by ${v}.`;
  } else {
    const before = agent.modelRoutes.slice(0, position);
    const allowedBefore = before.filter((r) => policy.allowedModelRoutes.includes(r));
    reason =
      allowedBefore.length === 0
        ? `Fallback ${position + 1}, allowed by ${v}. No route before it is allowed, so ordered routing does not reach it: the preferred route must be allowed.`
        : `Fallback ${position + 1}, allowed by ${v}: tried only when the allowed routes before it are unavailable.`;
  }
  return { agent, position, allowed, reason };
}

export const policyLabel = (policy: PolicyT) =>
  policy.isDefault ? 'the default policy' : `policy version ${policy.version}`;

/**
 * What ordered routing does for an employee now: the routes it would try, in order. Ordered
 * routing needs the preferred route allowed (ADR-0034); observed routing ranks the allowed ones.
 */
export function usable(agent: AgentT, policy: PolicyT): string[] {
  const allowed = agent.modelRoutes.filter((r) => policy.allowedModelRoutes.includes(r));
  if (
    policy.routing === 'ordered' &&
    !policy.allowedModelRoutes.includes(agent.modelRoutes[0] ?? '')
  )
    return [];
  return allowed;
}

export type Impact = { agent: AgentT; strands: boolean };

/**
 * The employees a policy change that removes `route` affects. `strands` marks an active one left
 * with no route it may use.
 */
export function disableImpact(route: string, agents: AgentT[], policy: PolicyT): Impact[] {
  const after: PolicyT = {
    ...policy,
    allowedModelRoutes: policy.allowedModelRoutes.filter((r) => r !== route),
  };
  return agents
    .filter((a) => a.status !== 'retired' && a.modelRoutes.includes(route))
    .map((agent) => ({ agent, strands: usable(agent, after).length === 0 }));
}

/** Every route the page lists: allowed by policy, or configured on an employee. */
export function routes(policy: PolicyT, agents: AgentT[]): { allowed: string[]; denied: string[] } {
  const configured = agents.filter((a) => a.status !== 'retired').flatMap((a) => a.modelRoutes);
  const denied = [...new Set(configured)].filter((r) => !policy.allowedModelRoutes.includes(r));
  return { allowed: [...policy.allowedModelRoutes], denied: denied.sort() };
}

/** The receipt for an employee and route, only while it still matches the current revisions. */
export function lastVerified(receipts: Receipt[], agentId: string, route: string) {
  const r = receipts.find((x) => x.agentId === agentId && x.route === route);
  if (!r) return { kind: 'none' as const };
  return r.current
    ? { kind: 'current' as const, receipt: r }
    : { kind: 'stale' as const, receipt: r };
}

export const OUTCOME_WORD: Record<Receipt['outcome']['status'], string> = {
  observed: 'Observed',
  unreachable: 'Unreachable',
  authRequired: 'Credential refused',
  unsupported: 'Unsupported',
  policyDenied: 'Denied by policy',
  unavailable: 'No check available',
};

/** One sentence on what a check found, naming only the operation it observed. */
export function outcomeText(o: Receipt['outcome']): string {
  if (o.status === 'observed')
    return `${o.operation === 'ollamaTags' ? 'Ollama listed the model' : 'The endpoint listed the model'} (${o.modelsReported} model${o.modelsReported === 1 ? '' : 's'} reported, ${o.latencyMs} ms). Only the model list was read; nothing was generated.`;
  return o.reason;
}

/** Moves one route up or down; returns the same array when the move is out of range. */
export function move(list: string[], index: number, by: -1 | 1): string[] {
  const to = index + by;
  if (index < 0 || to < 0 || to >= list.length) return list;
  return list.map((r, i) => (i === index ? list[to] : i === to ? list[index] : r) ?? r);
}
