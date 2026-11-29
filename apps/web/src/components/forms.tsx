'use client';

import { useActionState, useEffect, useRef } from 'react';
import { toast } from 'sonner';
import {
  createCompanyAction,
  createProjectAction,
  createTenantAction,
  updateCompanyAction,
  type FormState,
} from '@/app/actions';
import {
  Field,
  FormError,
  SelectField,
  SLUG_HELP,
  SLUG_PATTERN,
  Submit,
  useFocusInvalid,
} from './fields';
import { useCloseOverlay } from './overlay';

const COMPANY_STATUSES = ['draft', 'active', 'paused', 'archived'] as const;
const initial: FormState = {};

/** A URL name suggested from a display name: lowercase ASCII words joined by hyphens. */
const slugify = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);

export function CreateTenantForm({ idempotencyKey }: { idempotencyKey: string }) {
  const [state, action] = useActionState(createTenantAction, initial);
  const formRef = useFocusInvalid(state);
  // The URL name follows the organization name until the person edits it themselves.
  const slugEdited = useRef(Boolean(state.values?.slug));
  return (
    <form
      ref={formRef}
      action={action}
      className="stack"
      noValidate
      onInput={(e) => {
        const el = e.target as HTMLInputElement;
        const slug = e.currentTarget.elements.namedItem('slug');
        if (el.name === 'slug') slugEdited.current = el.value !== '';
        else if (el.name === 'name' && !slugEdited.current && slug instanceof HTMLInputElement)
          slug.value = slugify(el.value);
      }}
    >
      <FormError message={state.error} />
      <input type="hidden" name="idempotencyKey" value={state.nextKey ?? idempotencyKey} />
      <Field
        id="tenant-name"
        name="name"
        label="Organization name"
        required
        maxLength={200}
        defaultValue={state.values?.name}
        error={state.fieldErrors?.name}
        autoComplete="organization"
      />
      <Field
        id="tenant-slug"
        name="slug"
        label="URL name"
        help={SLUG_HELP}
        required
        pattern={SLUG_PATTERN}
        maxLength={63}
        defaultValue={state.values?.slug}
        error={state.fieldErrors?.slug}
      />
      <Submit pending="Creating organization…">Create organization</Submit>
    </form>
  );
}

export function CreateCompanyForm({
  tenantId,
  idempotencyKey,
}: {
  tenantId: string;
  idempotencyKey: string;
}) {
  const [state, action] = useActionState(createCompanyAction.bind(null, tenantId), initial);
  const formRef = useFocusInvalid(state);
  return (
    <form ref={formRef} action={action} className="stack" noValidate>
      <FormError message={state.error} />
      <input type="hidden" name="idempotencyKey" value={state.nextKey ?? idempotencyKey} />
      <Field
        id="company-name"
        name="name"
        label="Company name"
        required
        maxLength={200}
        defaultValue={state.values?.name}
        error={state.fieldErrors?.name}
      />
      <Field
        id="company-slug"
        name="slug"
        label="URL name"
        help={SLUG_HELP}
        required
        pattern={SLUG_PATTERN}
        maxLength={63}
        defaultValue={state.values?.slug}
        error={state.fieldErrors?.slug}
      />
      <SelectField
        id="company-status"
        name="status"
        label="Status"
        options={COMPANY_STATUSES}
        defaultValue={state.values?.status ?? 'active'}
        error={state.fieldErrors?.status}
      />
      <Submit pending="Creating company…">Create company</Submit>
    </form>
  );
}

export function EditCompanyForm({
  tenantId,
  companyId,
  name,
  status,
  version,
}: {
  tenantId: string;
  companyId: string;
  name: string;
  status: string;
  version: number;
}) {
  const [state, action] = useActionState(
    updateCompanyAction.bind(null, tenantId, companyId),
    initial,
  );
  const formRef = useFocusInvalid(state);
  const saved = !state.error && state.values?.version;
  const v = state.values ?? { name, status, version: String(version) };
  const close = useCloseOverlay();
  // Inside a dialog the form closes on save, so the confirmation is a toast; inline it stays.
  useEffect(() => {
    if (!saved || !close) return;
    toast.success(`Saved as version ${saved}.`);
    close();
  }, [saved, close]);
  return (
    <form ref={formRef} action={action} className="stack" noValidate key={v.version}>
      <FormError message={state.error} />
      {state.conflict && (
        <div className="notice error">
          Their version (v{state.conflict.version}):
          <dl>
            <dt>Name</dt>
            <dd>{state.conflict.name}</dd>
            <dt>Status</dt>
            <dd>{state.conflict.status}</dd>
          </dl>
        </div>
      )}
      <div role="status" aria-live="polite">
        {saved && !close ? (
          <p className="notice ok">Saved as version {state.values?.version}.</p>
        ) : null}
      </div>
      <input type="hidden" name="version" value={v.version} />
      <Field
        id="edit-name"
        name="name"
        label="Company name"
        required
        maxLength={200}
        defaultValue={v.name}
        error={state.fieldErrors?.name}
      />
      <SelectField
        id="edit-status"
        name="status"
        label="Status"
        options={COMPANY_STATUSES}
        defaultValue={v.status}
        error={state.fieldErrors?.status}
      />
      <Submit pending="Saving…">Save changes</Submit>
    </form>
  );
}

export function CreateProjectForm({
  tenantId,
  companyId,
  idempotencyKey,
  objectives = [],
  onlyIfFirst = false,
}: {
  tenantId: string;
  companyId: string;
  idempotencyKey: string;
  objectives?: { id: string; title: string }[];
  /** ADR-0171: create the company's first project only, then open its checklist. */
  onlyIfFirst?: boolean;
}) {
  const [state, action] = useActionState(
    createProjectAction.bind(null, tenantId, companyId),
    initial,
  );
  const formRef = useFocusInvalid(state);
  return (
    <form ref={formRef} action={action} className="stack" noValidate>
      <FormError message={state.error} />
      <input type="hidden" name="idempotencyKey" value={state.nextKey ?? idempotencyKey} />
      {onlyIfFirst && <input type="hidden" name="onlyIfFirst" value="yes" />}
      <Field
        id="project-name"
        name="name"
        label="Project name"
        required
        maxLength={200}
        defaultValue={state.values?.name}
        error={state.fieldErrors?.name}
      />
      <Field
        id="project-slug"
        name="slug"
        label="URL name"
        help={SLUG_HELP}
        required
        pattern={SLUG_PATTERN}
        maxLength={63}
        defaultValue={state.values?.slug}
        error={state.fieldErrors?.slug}
      />
      <Field
        id="project-description"
        name="description"
        label="Description"
        help="Optional. What this project is for."
        maxLength={2000}
        multiline
        defaultValue={state.values?.description}
        error={state.fieldErrors?.description}
      />
      {objectives.length > 0 && (
        <SelectField
          id="project-objective"
          name="objectiveId"
          label="Objective"
          options={[
            { value: '', label: 'No objective' },
            ...objectives.map((o) => ({ value: o.id, label: o.title })),
          ]}
          defaultValue={state.values?.objectiveId ?? ''}
          error={state.fieldErrors?.objectiveId}
        />
      )}
      <Submit pending="Creating project…">Create project</Submit>
    </form>
  );
}
