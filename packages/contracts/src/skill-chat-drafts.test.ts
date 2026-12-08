import { describe, expect, it } from 'vitest';
import {
  SkillChatDraftCreate,
  SkillChatDraftEdit,
  SkillChatDraftSelection,
  SkillChatDraftSubmit,
} from './skill-chat-drafts.js';

const id = '00000000-0000-4000-8000-000000000001';
const id2 = '00000000-0000-4000-8000-000000000002';
const digest = 'sha256:' + 'a'.repeat(64);

describe('skill chat draft contracts (Cowork 06c)', () => {
  it('accepts an ordered, redacted selection and refuses overlap, duplicates and extras', () => {
    const ok = {
      mode: 'new',
      key: 'triage-notes',
      messages: [
        {
          messageId: id,
          redactions: [
            { start: 0, end: 4 },
            { start: 6, end: 9 },
          ],
        },
        { messageId: id2, redactions: [] },
      ],
    };
    expect(SkillChatDraftSelection.safeParse(ok).success).toBe(true);
    expect(SkillChatDraftCreate.safeParse({ ...ok, selectionDigest: digest }).success).toBe(true);
    const bad = [
      { ...ok, messages: [] },
      { ...ok, messages: [ok.messages[0], ok.messages[0]] },
      { ...ok, messages: [{ messageId: id, redactions: [{ start: 3, end: 3 }] }] },
      {
        ...ok,
        messages: [
          {
            messageId: id,
            redactions: [
              { start: 0, end: 5 },
              { start: 4, end: 6 },
            ],
          },
        ],
      },
      { ...ok, mode: 'install' },
      { ...ok, body: 'history' },
    ];
    for (const b of bad) expect(SkillChatDraftSelection.safeParse(b).success).toBe(false);
  });

  it('edits need a revision, at least one change and exactly one instructions file', () => {
    expect(SkillChatDraftEdit.safeParse({ revision: 1, name: 'Triage' }).success).toBe(true);
    expect(SkillChatDraftEdit.safeParse({ revision: 1 }).success).toBe(false);
    expect(
      SkillChatDraftEdit.safeParse({
        revision: 2,
        files: [
          { path: './SKILL.md', kind: 'instructions', content: 'Do it.' },
          { path: 'data/a.csv', kind: 'data', content: 'a,b' },
        ],
      }).success,
    ).toBe(true);
    for (const path of ['../etc/passwd', '/abs', 'a\\b'])
      expect(
        SkillChatDraftEdit.safeParse({
          revision: 2,
          files: [{ path, kind: 'instructions', content: 'x' }],
        }).success,
      ).toBe(false);
    expect(
      SkillChatDraftEdit.safeParse({
        revision: 2,
        files: [{ path: 'a.md', kind: 'data', content: 'x' }],
      }).success,
    ).toBe(false);
  });

  it('submit binds the reviewed revision and candidate digest', () => {
    expect(SkillChatDraftSubmit.safeParse({ revision: 3, candidateDigest: digest }).success).toBe(
      true,
    );
    expect(SkillChatDraftSubmit.safeParse({ revision: 0, candidateDigest: digest }).success).toBe(
      false,
    );
    expect(SkillChatDraftSubmit.safeParse({ revision: 1, candidateDigest: 'x' }).success).toBe(
      false,
    );
  });
});
