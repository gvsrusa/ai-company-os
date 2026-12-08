import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';
import { png, wav } from '../support/media-bytes.js';

/**
 * Cowork 14g (ADR-0245): from a session a person attaches an image, reviews where it goes
 * (this session, who can read it, the charge and retention, and why a model cannot take it),
 * sends it with a message, then discards a staged audio file and sees its receipt. Transcription
 * is shown as unavailable: no qualified speech backend exists on this deployment. Microphone
 * access is refused, so file selection is offered instead. Real stack: Keycloak sign-in through
 * the UI and BFF, and the API.
 */
const run = Date.now().toString(36);

async function token(username = 'alice@alpha.test') {
  const res = await fetch(OIDC.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: OIDC.testClientId,
      username,
      password: OIDC.password,
      scope: 'openid',
    }),
  });
  expect(res.ok).toBe(true);
  return ((await res.json()) as { access_token: string }).access_token;
}

test('a person attaches, reviews, sends and discards session media', async ({ page, context }) => {
  test.setTimeout(180_000);
  const bearer = await token();
  let tenant = '';
  const call = async <T = { id: string }>(method: string, path: string, body?: unknown) => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(tenant ? { 'X-Tenant-Id': tenant } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return (await res.json().catch(() => null)) as T;
  };
  tenant = (await call('POST', '/v1/tenants', { slug: `sm-${run}`, name: `Media ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  const project = (
    await call('POST', `/v1/companies/${company}/projects`, { slug: 'media', name: 'Media' })
  ).id;
  const session = (
    await call<{ session: { id: string } }>('POST', `/v1/projects/${project}/cowork-sessions`, {
      title: 'Media work',
      clientSessionId: randomUUID(),
    })
  ).session.id;

  await context.clearPermissions(); // the microphone is not granted
  // Headless Chromium leaves an ungranted microphone request pending (no prompt to answer), and
  // neither --deny-permission-prompts nor CDP Browser.setPermission settles it; answer it as a
  // browser does when the person refuses: NotAllowedError.
  await context.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () =>
      Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
  });
  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.goto(`/t/${tenant}/c/${company}/cowork/sessions/${session}`);

  const pane = page.getByRole('region', { name: 'Images and audio' });
  await expect(pane.getByText('No images or audio yet.')).toBeVisible();

  // Attach an image and review where it goes.
  await pane.getByLabel('Choose an image or audio file').setInputFiles({
    name: 'chart.png',
    mimeType: 'image/png',
    buffer: png(8, 6),
  });
  await expect(pane.getByText('Only you can see this. Not sent.')).toBeVisible();
  await expect(pane.getByRole('img', { name: 'Attached image chart.png' })).toBeVisible();
  await pane.getByRole('button', { name: 'Review where it goes' }).click();
  const where = pane.getByRole('region', { name: 'Where it goes' });
  await expect(where.getByText(/This session/)).toBeVisible();
  await expect(where.getByText(/A model:/)).toBeVisible();
  await expect(where.getByRole('button', { name: 'Send to this session' })).toBeDisabled();
  await where.getByLabel('Message to send with it').fill('The chart from today.');
  await where.getByRole('button', { name: 'Send to this session' }).click();
  await expect(pane.getByText('Sent to this session.').first()).toBeVisible();
  await expect(page.getByText('The chart from today.')).toBeVisible();

  // Audio: transcription is unavailable and says why; discarding leaves a receipt.
  await pane.getByLabel('Choose an image or audio file').setInputFiles({
    name: 'note.wav',
    mimeType: 'audio/wav',
    buffer: wav(1),
  });
  await pane.getByRole('button', { name: 'Review where it goes' }).click();
  await expect(pane.getByText(/Transcription:/)).toBeVisible();
  await expect(pane.getByRole('button', { name: 'Transcribe' })).toBeDisabled();
  await pane.getByRole('button', { name: 'Discard', exact: true }).focus();
  await page.keyboard.press('Enter');
  await pane.getByRole('button', { name: 'Discard it' }).click();
  await expect(pane.getByText('Discarded. Its bytes are gone.')).toBeVisible();
  await expect(pane.getByText(/Receipt:/)).toBeVisible();

  // Recording needs an explicit opt-in; a refused microphone falls back to choosing a file.
  await expect(pane.getByRole('button', { name: 'Record audio' })).toBeDisabled();
  await pane.getByLabel('Let this page record from my microphone').check();
  await pane.getByRole('button', { name: 'Record audio' }).click();
  await expect(pane.getByRole('alert')).toContainText(/Choose an audio file/);
  await expect(pane.getByLabel('Choose an image or audio file')).toBeVisible();

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(pane).toBeVisible();
  }
  const axe = await new AxeBuilder({ page }).include('#media').analyze();
  expect(axe.violations).toEqual([]);
});
