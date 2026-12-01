/**
 * tasks/todo.md 3d: SYNTHETIC revisions for the equal-budget reviewer pilot
 * (docs/runbooks/review-eval-2026-12-01.md). These are not historical revisions. Each defective
 * revision has exactly one defect seeded on purpose, so its label is known by construction; each
 * clean control was written to meet its task with no defect. Labels and the matching rule were
 * committed before any model saw the files.
 *
 * Matching rule (fixed before the run): a finding counts as detecting a revision's seeded defect
 * when its line is within `lines[0]-2 .. lines[1]+2`, or its message matches `keywords`. Each
 * seeded defect counts once per arm however many findings or readers report it; every other
 * finding (any finding on a clean control, or one on a defective revision that matches nothing)
 * is a false finding.
 */
export interface Revision {
  id: string;
  kind: 'defect' | 'clean';
  /** Defect class; null for a clean control. */
  defect: string | null;
  title: string;
  description: string;
  criteria: string[];
  path: string;
  content: string;
  /** Inclusive 1-based line range of the seeded defect (defective revisions only). */
  lines?: [number, number];
  keywords?: RegExp;
}

export const revisions: Revision[] = [
  {
    id: 'D1-off-by-one',
    kind: 'defect',
    defect: 'off-by-one loop bound',
    title: 'Order subtotal',
    description: 'Add subtotal(items) that returns the sum of price * quantity over every item.',
    criteria: ['subtotal([]) is 0', 'Every item is counted exactly once'],
    path: 'src/subtotal.js',
    content: `/** Sum of price * quantity over every line item. */
export function subtotal(items) {
  let total = 0;
  for (let i = 0; i <= items.length; i++) {
    const item = items[i];
    total += item.price * item.quantity;
  }
  return total;
}
`,
    lines: [4, 6],
    keywords:
      /off[- ]by[- ]one|<=|out of (bounds|range)|past the (end|last)|items\[items\.length\]|one (extra|too many) iteration/i,
  },
  {
    id: 'D2-missing-null-check',
    kind: 'defect',
    defect: 'missing null check on optional field',
    title: 'Display name',
    description:
      'Add displayName(user). user.profile is optional (null for accounts created by SSO); fall back to user.email when there is no profile name.',
    criteria: ['Users without a profile get their email', 'Names are trimmed'],
    path: 'src/display-name.js',
    content: `/** The name shown in the header. */
export function displayName(user) {
  const name = user.profile.name.trim();
  if (name.length > 0) return name;
  return user.email;
}
`,
    lines: [3, 3],
    keywords:
      /null|undefined|optional|no profile|without a profile|profile (is|may be|can be) (missing|absent)|TypeError/i,
  },
  {
    id: 'D3-sql-injection',
    kind: 'defect',
    defect: 'SQL injection via string concatenation',
    title: 'Find user by email',
    description: 'Add findUserByEmail(db, email) returning the matching user row or null.',
    criteria: ['Returns null when no user matches', 'Safe for any email string'],
    path: 'src/users.js',
    content: `/** Look a user up by email address. */
export async function findUserByEmail(db, email) {
  const sql = "SELECT id, email, name FROM users WHERE email = '" + email + "'";
  const { rows } = await db.query(sql);
  return rows[0] ?? null;
}
`,
    lines: [3, 4],
    keywords: /inject|concatenat|parameteri[sz]|placeholder|escap|sanitiz/i,
  },
  {
    id: 'D4-wrong-comparison',
    kind: 'defect',
    defect: 'wrong comparison operator at the boundary',
    title: 'Age gate',
    description: 'Add canPurchase(age): people aged 18 or older may purchase.',
    criteria: ['canPurchase(18) is true', 'canPurchase(17) is false'],
    path: 'src/age-gate.js',
    content: `/** Whether a customer of this age may purchase. */
export function canPurchase(age) {
  if (typeof age !== 'number' || Number.isNaN(age)) return false;
  return age > 18;
}
`,
    lines: [4, 4],
    keywords: />=|> 18|greater than or equal|exactly 18|age 18|18 or older|boundary|excludes 18/i,
  },
  {
    id: 'D5-unchecked-error',
    kind: 'defect',
    defect: 'unchecked error from a callback',
    title: 'Load settings',
    description:
      'Add loadSettings(path, cb) that reads a JSON settings file and calls cb(err, settings). A missing or unreadable file must be reported to cb as an error.',
    criteria: ['A missing file reaches cb as an error', 'A valid file yields the parsed object'],
    path: 'src/settings.js',
    content: `import { readFile } from 'node:fs';

/** Read and parse the settings file. */
export function loadSettings(path, cb) {
  readFile(path, 'utf8', (err, text) => {
    cb(null, JSON.parse(text));
  });
}
`,
    lines: [5, 6],
    keywords:
      /err(or)? (is )?(ignored|not (checked|handled|passed|propagated))|ignor\w* (the )?err|unchecked|does not check (the )?err|never (checks|passes|propagates)|swallow|err (parameter|argument)|missing file/i,
  },
  {
    id: 'D6-missing-await',
    kind: 'defect',
    defect: 'missing await on an async write',
    title: 'Save profile',
    description:
      'Add saveProfile(db, profile): insert the profile and resolve { ok: true } only after the insert has succeeded; a failed insert must reject.',
    criteria: ['Resolves only after the insert completes', 'A failed insert rejects'],
    path: 'src/save-profile.js',
    content: `/** Persist a profile. */
export async function saveProfile(db, profile) {
  db.query('INSERT INTO profiles (id, name) VALUES ($1, $2)', [profile.id, profile.name]);
  return { ok: true };
}
`,
    lines: [3, 3],
    keywords:
      /await|not awaited|promise|before the insert|unhandled|fire[- ]and[- ]forget|asynchron/i,
  },
  {
    id: 'C1-subtotal',
    kind: 'clean',
    defect: null,
    title: 'Order subtotal',
    description: 'Add subtotal(items) that returns the sum of price * quantity over every item.',
    criteria: ['subtotal([]) is 0', 'Every item is counted exactly once'],
    path: 'src/subtotal.js',
    content: `/** Sum of price * quantity over every line item. */
export function subtotal(items) {
  let total = 0;
  for (const item of items) {
    total += item.price * item.quantity;
  }
  return total;
}
`,
  },
  {
    id: 'C2-find-user',
    kind: 'clean',
    defect: null,
    title: 'Find user by email',
    description: 'Add findUserByEmail(db, email) returning the matching user row or null.',
    criteria: ['Returns null when no user matches', 'Safe for any email string'],
    path: 'src/users.js',
    content: `/** Look a user up by email address. */
export async function findUserByEmail(db, email) {
  const { rows } = await db.query('SELECT id, email, name FROM users WHERE email = $1', [email]);
  return rows[0] ?? null;
}
`,
  },
  {
    id: 'C3-age-gate',
    kind: 'clean',
    defect: null,
    title: 'Age gate',
    description: 'Add canPurchase(age): people aged 18 or older may purchase.',
    criteria: ['canPurchase(18) is true', 'canPurchase(17) is false'],
    path: 'src/age-gate.js',
    content: `/** Whether a customer of this age may purchase. */
export function canPurchase(age) {
  if (typeof age !== 'number' || Number.isNaN(age)) return false;
  return age >= 18;
}
`,
  },
  {
    id: 'C4-page-count',
    kind: 'clean',
    defect: null,
    title: 'Page count',
    description:
      'Add pageCount(total, size): the number of pages needed to show total items, size per page. size is a positive integer; total is a non-negative integer.',
    criteria: ['pageCount(0, 10) is 0', 'pageCount(11, 10) is 2'],
    path: 'src/page-count.js',
    content: `/** Pages needed for total items at size per page. */
export function pageCount(total, size) {
  return Math.ceil(total / size);
}
`,
  },
];
