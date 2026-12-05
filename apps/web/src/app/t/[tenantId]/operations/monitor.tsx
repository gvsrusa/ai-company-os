import { CompanyMonitor, CompanyPage } from '@aicos/contracts';
import Link from 'next/link';
import { Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { api } from '@/server/api';
import { must } from '@/server/data';
import { setMonitorModeAction } from './actions';

const RULE_NAMES: Record<string, string> = {
  revoked_mandate_use: 'Acting under a revoked mandate',
  paused_company_effect: 'Acting while the company is paused',
  quarantined_knowledge_use: 'Acting after quarantined knowledge',
  repeated_denied_destination: 'Repeatedly refused destination',
  spend_without_evidence: 'Spend without new evidence',
  repeated_identical_failure: 'Same failure again and again',
};
const ruleName = (r: string) => RULE_NAMES[r] ?? r;

/**
 * ADR-0203: what the rules monitor saw, per company. Every rule observes; an owner or admin may
 * let the one deterministic rule (a run acting under a revoked mandate) pause the company's new
 * work. A pause the monitor makes is resumed by a person under "New task runs".
 */
export async function MonitorSection({ tenantId }: { tenantId: string }) {
  const t = { tenantId };
  // ponytail: one read per company on the first 50, as the admission section does.
  const companies = await api(
    CompanyPage,
    `/v1/tenants/${encodeURIComponent(tenantId)}/companies?limit=50`,
    t,
  ).then(must);
  const rows = await Promise.all(
    companies.items.map(async (c) => ({
      c,
      m: await api(CompanyMonitor, `/v1/companies/${encodeURIComponent(c.id)}/monitor`, t).then(
        must,
      ),
    })),
  );
  return (
    <Section id="monitor-h" title="Monitor" className="md:col-span-2">
      {rows.length === 0 ? (
        <p className="m-0 px-4 py-5 text-muted-foreground">No companies yet.</p>
      ) : (
        <ul className="m-0 list-none divide-y p-0">
          {rows.map(({ c, m }) => {
            const actable = m.rules.find((r) => r.actable);
            const acting = actable?.mode === 'act';
            const recent = m.observations.slice(0, 5);
            return (
              <li key={c.id} className="px-4 py-3">
                <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
                  <div className="min-w-48 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link href={`/t/${tenantId}/c/${c.id}`} className="font-medium">
                        {c.name}
                      </Link>
                      {acting ? (
                        <StatusBadge status="pending" text="May pause new runs" />
                      ) : (
                        <StatusBadge status="observing" text="Observing only" />
                      )}
                    </div>
                    <p className="m-0 mt-1 text-sm text-muted-foreground">
                      {acting
                        ? 'A run acting under a revoked mandate pauses new task runs here. Other rules only record what they see.'
                        : 'Rules record what they see; nothing is stopped by the monitor.'}
                    </p>
                  </div>
                  {m.changePermitted && actable && (
                    <FormOverlay
                      trigger={
                        <span>
                          {acting ? 'Stop automatic pause' : 'Allow automatic pause'}
                          <span className="sr-only">{`: ${c.name}`}</span>
                        </span>
                      }
                      variant="outline"
                      size="sm"
                      title={`${acting ? 'Stop automatic pause' : 'Allow automatic pause'} for ${c.name}`}
                      description={actable.description}
                    >
                      <p className="m-0 mb-3 text-sm">
                        {acting
                          ? 'The monitor goes back to recording this rule only.'
                          : 'Only this rule can pause the company. The pause stops new task runs and running work at its next step; resuming stays with an owner or admin.'}
                      </p>
                      <ActionForm
                        id={`monitor-${c.id}`}
                        action={setMonitorModeAction.bind(
                          null,
                          tenantId,
                          c.id,
                          c.name,
                          actable.rule,
                          actable.version,
                          acting ? 'observe' : 'act',
                        )}
                        submit={acting ? 'Stop automatic pause' : 'Allow automatic pause'}
                        pending="Saving…"
                        fields={[]}
                      />
                    </FormOverlay>
                  )}
                </div>
                {recent.length === 0 ? (
                  <p className="m-0 mt-2 text-sm text-muted-foreground">Nothing observed.</p>
                ) : (
                  <ul className="m-0 mt-2 list-none space-y-1 p-0 text-sm">
                    {recent.map((o) => (
                      <li key={o.id} className="flex flex-wrap items-center gap-2">
                        <StatusBadge
                          status={o.verdict === 'violation' ? 'failed' : 'pending'}
                          text={o.verdict === 'violation' ? 'Violation' : 'Suspect'}
                        />
                        <span className="break-words">
                          {ruleName(o.rule)}
                          {o.subject ? ` (${o.subject})` : ''}
                        </span>
                        {o.runId && (
                          <Link href={`/t/${tenantId}/run/${o.runId}`} className="text-sm">
                            Run
                          </Link>
                        )}
                        <span className="text-muted-foreground">
                          {o.action === 'paused_company'
                            ? 'Paused new task runs'
                            : o.action === 'already_paused'
                              ? 'Already paused'
                              : 'Recorded only'}
                          {', '}
                          {when(o.observedAt)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}
