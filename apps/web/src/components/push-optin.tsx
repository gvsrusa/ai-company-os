'use client';

import { useEffect, useId, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { subscribePushAction, unsubscribePushAction } from '@/app/notification-actions';
import { PushDevices, type PushDevice } from '@/components/push-devices';
import { endpointDigest } from '@/components/push-digest';

type Kind =
  | 'approval'
  | 'task_review'
  | 'failed_run'
  | 'blocked_task'
  | 'verification_due'
  | 'staging_invalidated'
  | 'migration_ready'
  | 'plan_ready'
  | 'plan_failed'
  | 'rework_requested'
  | 'capability_question'
  | 'run_outcome_unknown';
/** `optIn`: never chosen for you; a new subscription starts without it (ADR-0134). */
const KINDS: { value: Kind; label: string; optIn?: true }[] = [
  { value: 'approval', label: 'Approvals' },
  { value: 'task_review', label: 'Reviews' },
  { value: 'failed_run', label: 'Failed runs and handoffs' },
  { value: 'blocked_task', label: 'Blocked tasks' },
  { value: 'verification_due', label: 'Production checks' },
  // ADR-0096: each its own opt-in; an existing subscription does not gain them.
  { value: 'staging_invalidated', label: 'Staging evidence changes' },
  { value: 'migration_ready', label: 'Migrations to close' },
  // ADR-0101: its own opt-in too; opens the exact draft and its review controls.
  { value: 'plan_ready', label: 'Plans ready for review' },
  // ADR-0103: separate from ready plans; the reason stays on the authenticated page.
  { value: 'plan_failed', label: 'Plans that failed to generate' },
  // ADR-0117: opens the task's run preview; nothing starts until you choose.
  { value: 'rework_requested', label: 'Requested rework to start' },
  // ADR-0125: opens the request's answer form; the question itself stays on the page.
  { value: 'capability_question', label: 'Provider questions to answer or recover' },
  // ADR-0134: owners only, off unless chosen; opens the run's outcome panel, nothing else.
  { value: 'run_outcome_unknown', label: 'Run outcomes still unknown (owners)', optIn: true },
];

const KIND_LABELS: Record<string, string> = Object.fromEntries(
  KINDS.map((k) => [k.value, k.label]),
);

export interface PushState {
  /** False when the deployment has no VAPID keys. */
  available: boolean;
  publicKey: string | null;
  /** The person's browsers here (ADR-0141): no endpoint URLs, only their digests. */
  subscriptions: (PushDevice & { kinds: Kind[] })[];
}

/** What this browser can do, found out after mount (the server cannot know). */
type Local =
  | { state: 'checking' }
  | { state: 'unsupported' }
  | { state: 'blocked' }
  | { state: 'ready'; digest: string | null };

const keyBytes = (b64url: string) => {
  const s = atob(b64url.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};
const sameKey = (a: ArrayBuffer | null, b: Uint8Array) =>
  !!a && a.byteLength === b.length && new Uint8Array(a).every((x, i) => x === b[i]);

/**
 * "Notify me in this browser" (ADR-0058): opts this browser in for push in this organization,
 * per work-queue kind. Notifications say only what kind of item waits and in which company; a
 * click opens the item. Turning it off here leaves other organizations' opt-ins alone.
 */
export function PushOptIn({ tenantId, push }: { tenantId: string; push: PushState | null }) {
  const router = useRouter();
  const id = useId();
  const [local, setLocal] = useState<Local>({ state: 'checking' });
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [pending, start] = useTransition();

  useEffect(() => {
    let live = true;
    void (async () => {
      if (
        !('serviceWorker' in navigator) ||
        !('PushManager' in window) ||
        !('Notification' in window)
      )
        return live && setLocal({ state: 'unsupported' });
      if (Notification.permission === 'denied') return live && setLocal({ state: 'blocked' });
      const reg = await navigator.serviceWorker.getRegistration('/');
      const sub = await reg?.pushManager.getSubscription();
      const digest = sub ? await endpointDigest(sub.endpoint) : null;
      if (live) setLocal({ state: 'ready', digest });
    })().catch(() => live && setLocal({ state: 'unsupported' }));
    return () => {
      live = false;
    };
  }, []);

  const mine =
    local.state === 'ready' && local.digest
      ? (push?.subscriptions.find((s) => s.endpointDigest === local.digest) ?? null)
      : null;
  // The person's unsaved choice; until they change something, what is saved (or every kind
  // that is not opt-in only).
  const [edited, setKinds] = useState<Kind[] | null>(null);
  const kinds = edited ?? mine?.kinds ?? KINDS.filter((k) => !k.optIn).map((k) => k.value);

  const status = !push
    ? 'Browser notifications are unavailable right now. Reload the page to try again.'
    : !push.available
      ? 'Browser notifications are off on this deployment: an operator has not set VAPID keys.'
      : local.state === 'unsupported'
        ? 'This browser cannot show notifications.'
        : local.state === 'blocked'
          ? 'Notifications are blocked for this site. Allow them in your browser’s site settings, then reload.'
          : mine
            ? `On in this browser for ${KINDS.filter((k) => mine.kinds.includes(k.value))
                .map((k) => k.label.toLowerCase())
                .join(', ')}.`
            : 'Off in this browser.';
  const usable = Boolean(push?.available && push.publicKey && local.state === 'ready');

  function save() {
    if (!push?.publicKey) return;
    const appKey = keyBytes(push.publicKey);
    setMessage(null);
    start(async () => {
      try {
        if (kinds.length === 0) {
          setMessage({
            tone: 'error',
            text: 'Choose at least one kind, or turn notifications off.',
          });
          return;
        }
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          setLocal(permission === 'denied' ? { state: 'blocked' } : local);
          setMessage({ tone: 'error', text: 'Notifications were not allowed in this browser.' });
          return;
        }
        const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        await navigator.serviceWorker.ready;
        let sub = await reg.pushManager.getSubscription();
        // Subscribed with another server key (the deployment's keys changed): start over.
        if (sub && !sameKey(sub.options.applicationServerKey, appKey)) {
          await sub.unsubscribe();
          sub = null;
        }
        sub ??= await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appKey,
        });
        const json = sub.toJSON();
        const r = await subscribePushAction(tenantId, {
          endpoint: json.endpoint,
          keys: { p256dh: json.keys?.p256dh, auth: json.keys?.auth },
          kinds,
        });
        if (!r.ok) {
          setMessage({ tone: 'error', text: r.message });
          return;
        }
        setLocal({ state: 'ready', digest: await endpointDigest(sub.endpoint) });
        setKinds(null);
        setMessage({ tone: 'ok', text: mine ? 'Saved.' : 'Notifications are on in this browser.' });
        router.refresh();
      } catch {
        setMessage({
          tone: 'error',
          text: 'This browser could not subscribe. Nothing was changed. Try again.',
        });
      }
    });
  }

  function turnOff() {
    if (!mine) return;
    setMessage(null);
    start(async () => {
      const r = await unsubscribePushAction(tenantId, mine.id);
      if (!r.ok) {
        setMessage({ tone: 'error', text: r.message });
        return;
      }
      setMessage({ tone: 'ok', text: 'Notifications are off in this browser.' });
      router.refresh();
    });
  }

  return (
    <details className="border-b px-4 py-3">
      <summary className="cursor-pointer font-semibold">
        Notify me in this browser
        <span className="ml-2 font-normal text-muted-foreground">
          {local.state === 'checking' && push?.available ? 'Checking this browser…' : status}
        </span>
      </summary>
      <div className="mt-3 grid gap-3">
        <p className="m-0 text-[13px] text-muted-foreground">
          A notification names only the kind of item and its company, never a title or content;
          selecting it opens the item. This applies to this organization in this browser only.
        </p>
        {usable && (
          <fieldset className="field checks" aria-describedby={`${id}-hint`}>
            <legend>Notify me about</legend>
            {KINDS.map((k) => (
              <label key={k.value}>
                <input
                  type="checkbox"
                  name="kinds"
                  value={k.value}
                  checked={kinds.includes(k.value)}
                  onChange={(e) =>
                    setKinds(
                      e.target.checked
                        ? [...kinds, k.value].sort(
                            (a, b) =>
                              KINDS.findIndex((x) => x.value === a) -
                              KINDS.findIndex((x) => x.value === b),
                          )
                        : kinds.filter((x) => x !== k.value),
                    )
                  }
                />{' '}
                {k.label}
              </label>
            ))}
            <span id={`${id}-hint`} className="sr-only">
              Only items you can act on are sent.
            </span>
          </fieldset>
        )}
        {usable && (
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="lg" onClick={save} disabled={pending}>
              {pending ? 'Saving…' : mine ? 'Save' : 'Notify me in this browser'}
            </Button>
            {mine && (
              <Button
                type="button"
                variant="outline"
                size="lg"
                onClick={turnOff}
                disabled={pending}
              >
                Turn off in this browser
              </Button>
            )}
          </div>
        )}
        <p
          className={message ? `notice ${message.tone} m-0` : 'sr-only'}
          role={message?.tone === 'error' ? 'alert' : 'status'}
        >
          {message?.text}
        </p>
        {push && (
          <PushDevices
            tenantId={tenantId}
            devices={push.subscriptions}
            current={local.state === 'ready' ? local.digest : null}
            kindLabels={KIND_LABELS}
            headingId={`${id}-devices`}
          />
        )}
      </div>
    </details>
  );
}
