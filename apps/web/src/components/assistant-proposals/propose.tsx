import { randomUUID } from 'node:crypto';
import { ActionForm, type FieldSpec } from '@/components/action-form';
import { FormOverlay } from '@/components/overlay';
import { proposeAction, type ProposeTarget } from './actions';

/**
 * Cowork 05c (ADR-0240): open a proposal from a real setting. The form starts at the current
 * values; only fields that differ are proposed. It writes nothing to the record: the proposal is
 * reviewed and applied by someone with the editor's own authority.
 */
type Choice = { mode: 'fixed'; value: string } | { mode: 'lastUsed' };
const choiceValue = (c: Choice) => (c.mode === 'fixed' ? `fixed:${c.value}` : 'lastUsed');

export function ProposeSettingsChange({
  tenantId,
  companyId,
  agentId,
  name,
  revision,
  current,
}: {
  tenantId: string;
  companyId: string;
  agentId: string;
  name: string;
  revision: number;
  current: { avatar: string; emoji: string | null; suggestions: string[] };
}) {
  const fields: FieldSpec[] = [
    {
      kind: 'select',
      name: 'avatar',
      label: 'Avatar',
      options: [
        { value: 'initials', label: 'Initials' },
        { value: 'chip', label: 'Chip' },
        { value: 'spark', label: 'Spark' },
        { value: 'eye', label: 'Eye' },
      ],
      defaultValue: current.avatar,
    },
    {
      kind: 'text',
      name: 'emoji',
      label: 'Emoji (optional)',
      maxLength: 16,
      defaultValue: current.emoji ?? '',
    },
    {
      kind: 'textarea',
      name: 'suggestions',
      label: 'Prompt suggestions, one per line',
      help: 'At most six, each up to 500 characters.',
      maxLength: 3100,
      defaultValue: current.suggestions.join('\n'),
    },
  ];
  return (
    <FormOverlay
      kind="sheet"
      variant="ghost"
      trigger="Propose a change…"
      title={`Propose a change to ${name}`}
      description={`Made against settings revision ${revision}. An owner or admin reviews the difference before anything changes.`}
    >
      <ActionForm
        id="propose-settings"
        action={proposeAction.bind(
          null,
          tenantId,
          companyId,
          { type: 'assistantSettings', agentId },
          revision,
          'avatar',
          current,
        )}
        idempotencyKey={randomUUID()}
        fields={fields}
        submit="Create proposal"
        pending="Creating…"
      />
    </FormOverlay>
  );
}

export function ProposeDefaultsChange({
  tenantId,
  companyId,
  target,
  name,
  revision,
  routes,
  current,
}: {
  tenantId: string;
  companyId: string;
  target: Extract<ProposeTarget, { type: 'pickerDefaults' }>;
  name: string;
  revision: number;
  routes: string[];
  current: { model: Choice; reasoning: Choice };
}) {
  return (
    <FormOverlay
      kind="sheet"
      variant="ghost"
      trigger="Review a change first…"
      title={`Review a change to your defaults for ${name}`}
      description={`Made against your defaults revision ${revision}. You see the difference before applying it; the permission choice is never part of a proposal.`}
    >
      <ActionForm
        id="propose-defaults"
        action={proposeAction.bind(null, tenantId, companyId, target, revision, 'model', current)}
        idempotencyKey={randomUUID()}
        fields={[
          {
            kind: 'select',
            name: 'model',
            label: 'Model',
            options: [
              { value: 'lastUsed', label: 'What I used last' },
              ...routes.map((r) => ({ value: `fixed:${r}`, label: `Always ${r}` })),
            ],
            defaultValue: choiceValue(current.model),
          },
          {
            kind: 'select',
            name: 'reasoning',
            label: 'Thought level',
            options: [
              { value: 'lastUsed', label: 'What I used last' },
              { value: 'fixed:low', label: 'Low' },
              { value: 'fixed:medium', label: 'Medium' },
              { value: 'fixed:high', label: 'High' },
            ],
            defaultValue: choiceValue(current.reasoning),
          },
        ]}
        submit="Create proposal"
        pending="Creating…"
      />
    </FormOverlay>
  );
}
