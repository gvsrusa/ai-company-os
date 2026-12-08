'use client';

import { useActionState, useId, useState } from 'react';
import type { EmployeeMcpGrantView } from '@aicos/contracts';
import type { FormState } from '@/server/forms';
import { Button } from '@/components/ui/button';
import { FormError, Submit } from './fields';
import { accessText, grantChanges } from './mcp-grant-diff';

/**
 * One employee's tools on one MCP server (Cowork 07b): native checkboxes, the effective result and
 * its reason per tool, then a review of additions and removals before Save. The draft survives a
 * stale answer: the page re-renders with the current basis and the person reviews again.
 */
export function McpGrantField({
  view,
  action,
}: {
  view: EmployeeMcpGrantView;
  action: (prev: FormState, fd: FormData) => Promise<FormState>;
}) {
  const id = useId();
  const held = view.tools.filter((t) => t.requested).map((t) => t.name);
  const [selected, setSelected] = useState<string[]>(held);
  const [reviewing, setReviewing] = useState(false);
  const [state, formAction] = useActionState(async (prev: FormState, fd: FormData) => {
    const next = await action(prev, fd);
    setReviewing(false);
    return next;
  }, {});
  const changes = grantChanges(view.tools, selected);
  const who = view.agent.name;
  const where = view.connection.displayName;
  const canAdd = view.connection.status === 'active';
  const toggle = (name: string, on: boolean) =>
    setSelected((s) => (on ? [...s, name] : s.filter((n) => n !== name)));
  const room = view.maxTools - view.otherGrantCount;

  if (view.tools.length === 0)
    return (
      <p className="text-muted-foreground text-sm">
        {view.connection.discovery === 'discovered'
          ? `${where} offers no tools.`
          : `No tools observed on ${where} yet. Verify the connection to discover its tools.`}
      </p>
    );

  return (
    <form
      action={formAction}
      // React resets a form after its action; that would untick the controlled checkboxes in the
      // DOM while `selected` still holds them, so a stale answer would hide the kept selection.
      // Everything here is controlled or derived from state, so the native reset is cancelled.
      onReset={(e) => e.preventDefault()}
      className="grid gap-4"
    >
      <FormError message={state.error} />
      {state.done && !state.error && changes.length === 0 ? (
        <p role="status" className="notice ok">
          {state.done}
        </p>
      ) : null}
      <input type="hidden" name="version" value={view.version} />
      <input type="hidden" name="policyVersion" value={view.basis.policyVersion} />
      <input type="hidden" name="discoveryDigest" value={view.basis.discoveryDigest} />
      {selected.map((n) => (
        <input key={n} type="hidden" name="tools" value={n} />
      ))}
      <fieldset disabled={!view.canEdit || reviewing} className="grid gap-0">
        <legend className="mb-2 text-[13px] font-semibold">
          {who}&apos;s tools on {where}
        </legend>
        <ul className="grid">
          {view.tools.map((t) => {
            const on = selected.includes(t.name);
            // A tool can always be removed; it can be added only while the server offers it.
            const addable = canAdd && t.discovered;
            const describe = `${id}-${t.name}`;
            return (
              <li key={t.name} className="flex items-start gap-3 border-b py-2 last:border-b-0">
                <input
                  id={`${id}-${t.name}-box`}
                  type="checkbox"
                  className="mt-1 size-4 shrink-0"
                  checked={on}
                  disabled={!on && !addable}
                  aria-describedby={describe}
                  onChange={(e) => toggle(t.name, e.currentTarget.checked)}
                />
                <label htmlFor={`${id}-${t.name}-box`} className="grid min-w-0 flex-1 gap-0.5">
                  <span className="sr-only">
                    {who}, {where}:{' '}
                  </span>
                  <span className="font-mono text-[13px] break-all">{t.name}</span>
                  {t.description ? (
                    <span className="text-muted-foreground text-[13px] break-words">
                      {t.description}
                    </span>
                  ) : null}
                </label>
                <span id={describe} className="w-48 shrink-0 text-right text-[13px] max-sm:w-32">
                  <span className={t.effective ? 'text-success' : 'text-muted-foreground'}>
                    {accessText(t)}
                  </span>
                  <span className="text-muted-foreground block">
                    {t.risk === 'read' ? 'Read-only' : 'High risk'}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      </fieldset>
      {view.canEdit ? (
        <p className="text-muted-foreground text-[13px]">
          {who} holds {view.otherGrantCount} other tool(s); up to {room} can be granted on {where}.
          Read-only marks are set per server on the Integrations page.
        </p>
      ) : (
        <p className="notice">
          <strong>Read-only.</strong> You can see who has which tools. Changing grants needs owner
          or admin authority.
        </p>
      )}
      {view.canEdit && !reviewing ? (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="lg"
            disabled={changes.length === 0}
            onClick={() => setReviewing(true)}
          >
            Review {changes.length || ''} change{changes.length === 1 ? '' : 's'}
          </Button>
          {changes.length > 0 ? (
            <Button type="button" size="lg" variant="outline" onClick={() => setSelected(held)}>
              Discard changes
            </Button>
          ) : null}
        </div>
      ) : null}
      {view.canEdit && reviewing ? (
        <section aria-labelledby={`${id}-review`} className="grid gap-3">
          <h3 id={`${id}-review`} className="text-[13px] font-semibold">
            Review changes for {who} on {where}
          </h3>
          <ul className="grid gap-1 text-sm">
            {changes.map((c) => (
              <li key={c.name}>
                <span className="font-medium">{c.change === 'add' ? 'Add' : 'Remove'}</span>{' '}
                <span className="font-mono">{c.name}</span>
                {c.change === 'add'
                  ? c.effectiveAfter
                    ? c.approvalRequired
                      ? `: ${who} can request it; each call needs approval.`
                      : `: ${who} can call it (read-only).`
                    : `: granted, but not usable because ${c.blockedBy ?? 'it is not effective'}.`
                  : c.losesAccess
                    ? `: ${who} loses access in new runs.`
                    : ': it was not effective.'}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Submit pending="Saving…">Save grant</Submit>
            <Button type="button" size="lg" variant="outline" onClick={() => setReviewing(false)}>
              Back to editing
            </Button>
          </div>
        </section>
      ) : null}
    </form>
  );
}
