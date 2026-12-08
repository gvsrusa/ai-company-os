'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { redirect, unstable_rethrow } from 'next/navigation';
import type { z } from 'zod';
import {
  SKILL_INTAKE_LIMITS,
  SkillIntake,
  SkillIntakeInstallReceipt,
  SkillRevocationBatch,
} from '@aicos/contracts';
import { api, type ApiResult } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { bytesLabel, intakeHref } from './intake-model';

const NO_ANSWER =
  'No answer came back, so the change may already be saved. Reload the page to see what is true before trying again.';
const STALE_IMPACT =
  'What this revocation affects changed since you reviewed it. Nothing was revoked. The page now shows the current impact; review it and confirm again.';
const STALE_INSTALL =
  'An installation changed since you reviewed this upload. Nothing was installed. The page now shows what is installed; review it and try again.';

async function send<T extends z.ZodType>(
  schema: T,
  path: string,
  opts: Parameters<typeof api>[2],
  values: Record<string, string>,
  stale: string,
): Promise<{ ok: true; data: z.infer<T> } | { ok: false; state: FormState }> {
  let r: ApiResult<z.infer<T>>;
  try {
    r = await api(schema, path, { ...opts, canWriteCookies: true });
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, state: { error: NO_ANSWER, values } };
  }
  if (r.ok) return { ok: true, data: r.data };
  if (r.status === 412) return { ok: false, state: { error: stale, values } };
  return { ok: false, state: fromProblem(r.problem, values) };
}
const co = (companyId: string) => `/v1/companies/${encodeURIComponent(companyId)}`;
const files = (fd: FormData, k: string) =>
  fd.getAll(k).filter((f): f is File => typeof f !== 'string' && f.size >= 0 && f.name !== '');

/**
 * Upload a folder, a folder of packages, a ZIP or one SKILL.md for review. Nothing is installed:
 * the API returns one result per candidate and the page opens on them.
 */
export async function intakeAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    source: text(fd, 'source'),
    publisherKind: text(fd, 'publisherKind'),
    publisherName: text(fd, 'publisherName'),
    sourceRef: text(fd, 'sourceRef'),
  };
  const third = values.publisherKind === 'thirdParty';
  const fieldErrors: Record<string, string> = {};
  if (!values.publisherName.trim()) fieldErrors.publisherName = 'Name the publisher.';
  if (third && !values.sourceRef.trim())
    fieldErrors.sourceRef = 'Say where a third-party package came from.';
  const folder = files(fd, 'folder');
  const single = files(fd, 'file')[0];
  const source = values.source;
  const picked = source === 'folder' || source === 'parent' ? folder : single ? [single] : [];
  if (picked.length === 0)
    fieldErrors.source =
      source === 'folder' || source === 'parent' ? 'Choose a folder.' : 'Choose a file.';
  const size = picked.reduce((n, f) => n + f.size, 0);
  if (size > SKILL_INTAKE_LIMITS.inputBytes)
    fieldErrors.source = `That is ${bytesLabel(size)}; an upload holds at most ${bytesLabel(SKILL_INTAKE_LIMITS.inputBytes)}.`;
  if (Object.keys(fieldErrors).length) return { fieldErrors, values };

  let paths: string[] = [];
  try {
    const parsed: unknown = JSON.parse(text(fd, 'paths') || '[]');
    if (Array.isArray(parsed)) paths = parsed.filter((p): p is string => typeof p === 'string');
  } catch {
    paths = [];
  }
  const claim = {
    publisher: { kind: third ? 'thirdParty' : 'company', name: values.publisherName.trim() },
    sourceRef: third ? values.sourceRef.trim() : null,
  };
  let body: object;
  if (source === 'folder' || source === 'parent')
    body = {
      source,
      entries: await Promise.all(
        folder.map(async (f, i) => ({
          path: paths[i] || f.name,
          type: 'file',
          executable: false,
          contentBase64: Buffer.from(await f.arrayBuffer()).toString('base64'),
        })),
      ),
      ...claim,
    };
  else if (!single) return { fieldErrors: { source: 'Choose a file.' }, values };
  else if (source === 'zip')
    body = {
      source,
      archiveBase64: Buffer.from(await single.arrayBuffer()).toString('base64'),
      ...claim,
    };
  else body = { source: 'skillMd', content: await single.text(), ...claim };

  const r = await send(
    SkillIntake,
    `${co(companyId)}/skill-intakes`,
    {
      method: 'POST',
      body,
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey') || randomUUID(),
    },
    values,
    STALE_INSTALL,
  );
  if (!r.ok) return r.state;
  redirect(intakeHref(tenantId, companyId, { intake: r.data.id }, 'intake'));
}

/**
 * Install exactly the selected candidates of one upload, each bound to the digest and
 * installation revision shown on the page.
 */
export async function installSelectedAction(
  tenantId: string,
  companyId: string,
  intakeId: string,
  reviewed: Record<string, { packageDigest: string; priorRevision: number }>,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const chosen = fd.getAll('items').filter((v): v is string => typeof v === 'string');
  const items = chosen.flatMap((id) => {
    const r = reviewed[id];
    return r ? [{ itemId: id, ...r }] : [];
  });
  if (items.length === 0) return { fieldErrors: { items: 'Select at least one package.' } };
  const r = await send(
    SkillIntakeInstallReceipt,
    `${co(companyId)}/skill-intakes/${encodeURIComponent(intakeId)}/installations`,
    {
      method: 'POST',
      body: { items },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey') || randomUUID(),
    },
    {},
    STALE_INSTALL,
  );
  revalidatePath(`/t/${tenantId}/c/${companyId}/agents/skills`);
  if (!r.ok) return r.state;
  const names = r.data.items.map((i) => `${i.version.name} ${i.version.version}`).join(', ');
  return {
    done: r.data.approved
      ? `Installed ${names}.`
      : `Saved ${names} as your draft${r.data.items.length === 1 ? '' : 's'}. An owner or admin reviews ${r.data.items.length === 1 ? 'it' : 'them'} before anyone can use ${r.data.items.length === 1 ? 'it' : 'them'}.`,
  };
}

/** Revoke exactly the reviewed set, bound to the impact digest the page showed. */
export async function revokeBatchAction(
  tenantId: string,
  companyId: string,
  reviewed: { versionIds: string[]; impactDigest: string },
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { reason: text(fd, 'reason') };
  if (!values.reason.trim()) return { fieldErrors: { reason: 'Give a reason.' }, values };
  const r = await send(
    SkillRevocationBatch,
    `${co(companyId)}/skill-revocation-batches`,
    {
      method: 'POST',
      body: { ...reviewed, reason: values.reason.trim() },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey') || randomUUID(),
    },
    values,
    STALE_IMPACT,
  );
  revalidatePath(`/t/${tenantId}/c/${companyId}/agents/skills`);
  if (!r.ok) return r.state;
  redirect(intakeHref(tenantId, companyId, {}));
}
