# Reviewer equal-budget pilot — 2026-12-01 (laptop)

tasks/todo.md 3d; ADR-0197 (read-only review runs), ADR-0201 (mandate and reviewer handoff),
ADR-0206 (graders sharing one review pool).

## Question

At an equal total review budget, does a reviewer plus one grader (arm **B**, fan-out) find more
real defects than a single reviewer (arm **A**) without more false findings or more cost?

## Quality threshold (written and committed before the pilot ran)

Arm B is adopted only if **all** of the following hold across the whole fixture set:

1. B detects **at least one more** seeded defect than A (a defect counts once per arm, whichever
   of B's readers reports it).
2. B's false findings on the **clean controls** are **not more** than A's.
3. B's model cost is **not more** than A's. Cost is the platform-recorded model usage of every
   review run in the arm: recorded spend in micro-dollars, and — because a local model is priced
   at zero — total tokens (prompt + completion) as the deciding measure.

If any condition fails, B is not adopted. Whatever the result, the second reader stays opt-in
(graders are named per mandate by the sponsor; nothing adds one by default).

Not measured: **human review time.** No person reviewed the findings during the pilot, so the
pilot says nothing about the time a person spends reading or triaging them.

## Method

- Fixtures: `tests/fixtures/review-eval/revisions.ts` — **synthetic** revisions, not historical
  ones. 6 defective revisions, each with exactly one defect seeded on purpose (off-by-one loop
  bound, missing null check, SQL injection via string concatenation, wrong comparison at a
  boundary, unchecked callback error, missing `await`), and 4 clean controls. Labels (defect line
  range, keyword pattern) and the matching rule were committed with this threshold, before any
  model saw the files.
- Matching rule: a finding detects a revision's seeded defect when its line is within two lines
  of the labelled range or its message matches the label's keyword pattern. Every other finding
  is false.
- Path: the real review path. Per revision and arm, a sponsor approves a mandate, the implementing
  run is published (its written file and pull request arranged, as in
  `tests/integration/run-mandate.api.test.ts`), the real `settle-mandate-handoffs` job starts the
  read-only review child(ren), the real Rust workflow worker runs them against the model, and
  findings are parsed by `crates/workflows/src/activities/finish.rs` `findings()` into
  `run_review_findings`. A reply that does not parse fails the review run with no findings.
- Model: local Ollama `qwen3:4b` (`ollama:qwen3:4b`, native API: thinking off, temperature 0,
  seed 7).
- Equal budget: both arms get the same mandate review pool (300 000 micro-dollars). B splits it:
  grader 150 000, reviewer the rest. Because the local model is priced at zero the money pool
  never binds, so the binding equal budget is tokens: A's reviewer runs with a 6 000-token run
  limit, B's reviewer and grader with 3 000 each (execution-policy `maxTotalTokens`, snapshotted
  into each child's limits).
- Readers: the reviewer has the same instructions in both arms. The grader is a separate AI
  employee instructed to read as an independent second reader.

## Results

_Filled in from the run below._

## Verdict against the threshold

_Filled in after the run._

## Limitations

_Filled in after the run._
