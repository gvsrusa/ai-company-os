'use client';

import { useEffect, useId, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import type { z } from 'zod';
import type { CoworkNotificationPreferences, DeviceTestResult } from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import { when } from '@/components/chrome';
import { endpointDigest } from '@/components/push-digest';
import { COWORK_CLASSES, DEVICE_TEST_TEXT } from '@/components/push-labels';
import { saveCoworkPreferencesAction, testDeviceAction } from './preference-actions';

type Prefs = z.infer<typeof CoworkNotificationPreferences>;
type Test = z.infer<typeof DeviceTestResult>;
type Field = (typeof COWORK_CLASSES)[number]['field'];
type Choices = Record<Field, boolean>;

/** What this browser reports about its own notification permission (never sent to the server). */
type Permission = 'checking' | 'other' | 'unsupported' | NotificationPermission;

const choicesOf = (p: Prefs): Choices => ({
  turnComplete: p.turnComplete,
  needsInput: p.needsInput,
  toolPermission: p.toolPermission,
  routineEvent: p.routineEvent,
});

const PERMISSION_TEXT: Record<Permission, string> = {
  checking: 'Checking this browser…',
  other: 'Shown only on that browser itself.',
  unsupported: 'This browser cannot show notifications.',
  default: 'Not asked yet: the browser will ask when notifications are turned on here.',
  granted: 'Allowed in this browser.',
  denied: 'Blocked in this browser’s site settings: nothing can be shown until you allow it there.',
};

/**
 * ADR-0247 "Cowork alerts on this browser": four independent choices for one of the person's
 * own browsers, saved at the revision they saw, plus the facts that decide whether an alert can
 * appear: the browser's own permission (read here, on that browser only), the server's sender,
 * the device pause and the last test. Muting a class never changes the turn, decision or routine
 * it is about; they stay in the app.
 */
export function CoworkPreferences({
  tenantId,
  subscriptionId,
  deviceName,
  endpoint,
  initial,
}: {
  tenantId: string;
  subscriptionId: string;
  deviceName: string;
  /** The device's endpoint digest, to tell whether this page is open on that browser. */
  endpoint: string;
  initial: Prefs;
}) {
  const id = useId();
  const router = useRouter();
  const [saved, setSaved] = useState<Prefs>(initial);
  const [choices, setChoices] = useState<Choices>(choicesOf(initial));
  const [test, setTest] = useState<Test | null>(initial.lastTest);
  const [permission, setPermission] = useState<Permission>('checking');
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [pending, start] = useTransition();
  const [testing, startTest] = useTransition();

  // A fresh server read (after a conflict or another tab's save) replaces what is shown.
  const [seen, setSeen] = useState(initial);
  if (seen !== initial) {
    setSeen(initial);
    setSaved(initial);
    setChoices(choicesOf(initial));
    setTest(initial.lastTest);
  }

  useEffect(() => {
    let live = true;
    void (async () => {
      if (!('Notification' in window) || !('serviceWorker' in navigator))
        return live && setPermission('unsupported');
      const reg = await navigator.serviceWorker.getRegistration('/');
      const sub = await reg?.pushManager.getSubscription();
      const here = sub ? (await endpointDigest(sub.endpoint)) === endpoint : false;
      if (live) setPermission(here ? Notification.permission : 'other');
    })().catch(() => live && setPermission('unsupported'));
    return () => {
      live = false;
    };
  }, [endpoint]);

  const dirty = COWORK_CLASSES.some((c) => choices[c.field] !== saved[c.field]);

  const save = () =>
    start(async () => {
      setMessage(null);
      const r = await saveCoworkPreferencesAction(tenantId, subscriptionId, {
        expectedRevision: saved.revision,
        ...choices,
      });
      if (r.ok) {
        setSaved(r.preferences);
        setChoices(choicesOf(r.preferences));
        setMessage({ tone: 'ok', text: `Saved for ${deviceName}.` });
      } else {
        setMessage({ tone: 'error', text: r.message });
        if (r.conflict) router.refresh();
      }
    });

  const sendTest = () =>
    startTest(async () => {
      setMessage(null);
      const r = await testDeviceAction(tenantId, subscriptionId);
      if (r.ok) {
        setTest(r.result);
        setMessage({ tone: 'ok', text: DEVICE_TEST_TEXT[r.result.outcome] });
      } else setMessage({ tone: 'error', text: r.message });
    });

  const anyOn = COWORK_CLASSES.some((c) => saved[c.field]);
  return (
    <div className="grid gap-4 px-4 py-4">
      <dl className="kv m-0">
        <dt>Browser permission</dt>
        <dd>{PERMISSION_TEXT[permission]}</dd>
        <dt>Server sender</dt>
        <dd>
          {saved.senderAvailable
            ? 'Available.'
            : 'Not set up on this deployment (no VAPID keys): nothing can be sent to any browser.'}
        </dd>
        <dt>Device</dt>
        <dd>
          {saved.pausedUntil ? (
            <>
              Paused until <span className="tabular-nums">{when(saved.pausedUntil)}</span>: alerts
              planned meanwhile are skipped and not sent later.
            </>
          ) : (
            'Not paused.'
          )}
        </dd>
        <dt>Last test</dt>
        <dd>
          {test ? (
            <>
              {DEVICE_TEST_TEXT[test.outcome]}
              {test.httpStatus !== null && test.outcome !== 'accepted' && (
                <> (HTTP {test.httpStatus})</>
              )}{' '}
              <span className="tabular-nums text-muted-foreground">{when(test.at)}</span>
            </>
          ) : (
            'No test sent yet.'
          )}
        </dd>
      </dl>
      <fieldset className="field checks" aria-describedby={`${id}-hint`}>
        <legend>Alert this browser when</legend>
        {COWORK_CLASSES.map((c) => (
          <label key={c.field}>
            <input
              type="checkbox"
              name={c.field}
              checked={choices[c.field]}
              disabled={pending}
              aria-describedby={`${id}-${c.field}`}
              onChange={(e) => setChoices({ ...choices, [c.field]: e.target.checked })}
            />{' '}
            {c.label}
            <small id={`${id}-${c.field}`} className="block text-muted-foreground">
              {c.help}
            </small>
          </label>
        ))}
        <span id={`${id}-hint`} className="text-[13px] text-muted-foreground">
          {saved.revision === 0
            ? 'Nothing is saved for this browser yet: every Cowork alert is off.'
            : anyOn
              ? 'An alert names only its kind and company. Opening it signs you in and rechecks that the item is still yours to see.'
              : 'Every Cowork alert is off for this browser.'}{' '}
          A muted or missed alert leaves the turn, question or routine waiting in the app.
        </span>
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="lg" onClick={save} disabled={pending || !dirty}>
          {pending ? 'Saving…' : 'Save Cowork alerts'}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="lg"
          onClick={sendTest}
          disabled={testing || !saved.senderAvailable}
        >
          {testing ? 'Sending test…' : 'Send a test notification'}
          <span className="sr-only"> to {deviceName}</span>
        </Button>
      </div>
      {/* Two persistent regions, as in the opt-in control: the role never changes with the text. */}
      <p
        className={message && message.tone !== 'error' ? `notice ${message.tone} m-0` : 'sr-only'}
        role="status"
      >
        {message && message.tone !== 'error' ? message.text : null}
      </p>
      <p
        className={message?.tone === 'error' ? `notice ${message.tone} m-0` : 'sr-only'}
        role="alert"
      >
        {message?.tone === 'error' ? message.text : null}
      </p>
    </div>
  );
}
