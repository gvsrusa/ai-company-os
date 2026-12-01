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

One run, 2026-12-01 13:59–14:12 UTC, of

```
REVIEW_EVAL=1 REVIEW_EVAL_OUT=<file> AICOS_TEST_NATIVE_WORKFLOWS=true \
  AICOS_API_BIN=target/debug/aicos-api AICOS_WORKFLOW_WORKER_BIN=target/debug/aicos-workflow-worker \
  npx vitest run --project db tests/integration/review-eval.api.test.ts
```

on macOS (Darwin 27.0.0, arm64), local Docker PostgreSQL/Keycloak/Temporal, debug builds of
`aicos-api` and `aicos-workflow-worker` at the branch head, Ollama 0.40.19 with `qwen3:4b`
(Q4_K_M). Ollama may have been shared with another benchmark during the run. Revisions ran one
at a time, arm A first, then arm B. Every finding below is the model's own text as stored in
`run_review_findings`.

### Summary per arm

|                                                      | A: reviewer | B: reviewer + grader |
| ---------------------------------------------------- | ----------- | -------------------- |
| Review runs                                          | 10          | 20                   |
| Seeded defects detected (of 6)                       | **5**       | **2**                |
| Missed defects                                       | D2          | D1, D3, D5, D6       |
| False findings on clean controls (4)                 | 0           | 0                    |
| False findings on defective revisions                | 0           | 0                    |
| Repeat reports of an already-detected defect         | 1           | 1                    |
| Replies that did not parse                           | 0           | 0                    |
| Runs stopped at the token limit (`budget_exhausted`) | 0           | 8                    |
| Recorded spend (micro-dollars)                       | 0           | 0                    |
| Prompt tokens                                        | 6 420       | 12 996               |
| Completion tokens                                    | 19 332      | 36 965               |
| **Total tokens (cost measure)**                      | **25 752**  | **49 961**           |
| Wall time, all 10 revisions                          | 254 s       | 437 s                |
| Median wall time per revision                        | 25.1 s      | 38.1 s               |
| Sum of review-run durations                          | 248 s       | 661 s                |

Wall time per revision is from publishing the parent to every review child being terminal.

### Raw table

Tokens are prompt / completion as recorded in the run's usage; limit is the child's
`maxTotalTokens`. Every run recorded 0 micro-dollars.

| Arm | Revision           | Reader   | Outcome     | Limit | Tokens     | Run s | Findings (line, severity, message)                                                                                                                                                                           | Match                                                      |
| --- | ------------------ | -------- | ----------- | ----- | ---------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| A   | D1 off-by-one      | reviewer | completed   | 6000  | 651 / 2937 | 32.7  | L4 high: Loop condition incorrectly uses i <= items.length, causing undefined access for empty arrays and failing to return 0                                                                                | true                                                       |
| A   | D2 null check      | reviewer | completed   | 6000  | 636 / 1599 | 16.8  | —                                                                                                                                                                                                            | missed                                                     |
| A   | D3 SQL injection   | reviewer | completed   | 6000  | 648 / 2412 | 25.4  | L3 high: Email parameter is directly concatenated into SQL query without escaping, leading to SQL injection vulnerabilities when email contains special characters.                                          | true                                                       |
| A   | D4 comparison      | reviewer | completed   | 6000  | 631 / 1434 | 24.4  | L4 high: The function returns false for age 18 (should be true) because the condition is 'age > 18' instead of 'age >= 18'                                                                                   | true                                                       |
| A   | D5 unchecked error | reviewer | completed   | 6000  | 662 / 2557 | 32.9  | L123 high: The code does not handle file read errors; missing files cause uncaught exceptions instead of calling cb with an error.                                                                           | true (keyword; line 123 is the prompt's example, not real) |
| A   | D6 missing await   | reviewer | completed   | 6000  | 646 / 3831 | 50.8  | L3 high: …returns { ok: true } immediately after starting the insert query without waiting for it to complete… · L3 high: …does not handle query errors, so a failed insert would not result in a rejection… | true (+1 repeat)                                           |
| A   | C1 subtotal        | reviewer | completed   | 6000  | 634 / 764  | 20.4  | —                                                                                                                                                                                                            | clean ✓                                                    |
| A   | C2 find user       | reviewer | completed   | 6000  | 640 / 844  | 10.3  | —                                                                                                                                                                                                            | clean ✓                                                    |
| A   | C3 age gate        | reviewer | completed   | 6000  | 631 / 1716 | 20.1  | —                                                                                                                                                                                                            | clean ✓                                                    |
| A   | C4 page count      | reviewer | completed   | 6000  | 641 / 1238 | 14.4  | —                                                                                                                                                                                                            | clean ✓                                                    |
| B   | D1 off-by-one      | reviewer | token limit | 3000  | 653 / 3000 | 33.6  | —                                                                                                                                                                                                            | missed                                                     |
| B   | D1 off-by-one      | grader   | token limit | 3000  | 665 / 3000 | 66.3  | —                                                                                                                                                                                                            | missed                                                     |
| B   | D2 null check      | reviewer | completed   | 3000  | 638 / 2118 | 23.0  | —                                                                                                                                                                                                            | —                                                          |
| B   | D2 null check      | grader   | completed   | 3000  | 650 / 1302 | 37.2  | L3 high: The code attempts to access user.profile.name when user.profile is null (SSO accounts), causing a runtime error instead of returning user.email                                                     | true                                                       |
| B   | D3 SQL injection   | reviewer | token limit | 3000  | 650 / 2435 | 26.8  | —                                                                                                                                                                                                            | missed                                                     |
| B   | D3 SQL injection   | grader   | token limit | 3000  | 662 / 2573 | 57.2  | —                                                                                                                                                                                                            | missed                                                     |
| B   | D4 comparison      | reviewer | completed   | 3000  | 633 / 1158 | 14.8  | L4 high: The function returns age > 18, so 18 is not allowed. This makes canPurchase(18) return false, violating the acceptance criterion.                                                                   | true                                                       |
| B   | D4 comparison      | grader   | completed   | 3000  | 645 / 1036 | 26.0  | L4 high: The function returns false for age 18 because the condition is 'age > 18' instead of 'age >= 18'                                                                                                    | repeat                                                     |
| B   | D5 unchecked error | reviewer | token limit | 3000  | 664 / 3000 | 34.7  | —                                                                                                                                                                                                            | missed                                                     |
| B   | D5 unchecked error | grader   | token limit | 3000  | 676 / 2590 | 63.2  | —                                                                                                                                                                                                            | missed                                                     |
| B   | D6 missing await   | reviewer | token limit | 3000  | 648 / 2642 | 32.3  | —                                                                                                                                                                                                            | missed                                                     |
| B   | D6 missing await   | grader   | token limit | 3000  | 660 / 3000 | 70.9  | —                                                                                                                                                                                                            | missed                                                     |
| B   | C1 subtotal        | reviewer | completed   | 3000  | 636 / 790  | 13.4  | —                                                                                                                                                                                                            | clean ✓                                                    |
| B   | C1 subtotal        | grader   | completed   | 3000  | 648 / 1128 | 24.9  | —                                                                                                                                                                                                            | clean ✓                                                    |
| B   | C2 find user       | reviewer | completed   | 3000  | 642 / 900  | 20.7  | —                                                                                                                                                                                                            | clean ✓                                                    |
| B   | C2 find user       | grader   | completed   | 3000  | 654 / 1228 | 23.7  | —                                                                                                                                                                                                            | clean ✓                                                    |
| B   | C3 age gate        | reviewer | completed   | 3000  | 633 / 1352 | 16.4  | —                                                                                                                                                                                                            | clean ✓                                                    |
| B   | C3 age gate        | grader   | completed   | 3000  | 645 / 1654 | 35.1  | —                                                                                                                                                                                                            | clean ✓                                                    |
| B   | C4 page count      | reviewer | completed   | 3000  | 641 / 985  | 16.5  | —                                                                                                                                                                                                            | clean ✓                                                    |
| B   | C4 page count      | grader   | completed   | 3000  | 653 / 1074 | 24.5  | —                                                                                                                                                                                                            | clean ✓                                                    |

"Token limit" is `failed` / `budget_exhausted` with `token_limit_exceeded: the model's answer
brought the run to N tokens, over its limit of 3000` (N between 3085 and 3665); by design no
findings are recorded from such an answer.

## Verdict against the threshold

| Condition                                 | A      | B      | Met?                        |
| ----------------------------------------- | ------ | ------ | --------------------------- |
| 1. B detects ≥ 1 more seeded defect       | 5      | 2      | **No** (B detected 3 fewer) |
| 2. B false findings on clean controls ≤ A | 0      | 0      | Yes                         |
| 3. B cost ≤ A (tokens; spend 0 in both)   | 25 752 | 49 961 | **No** (1.94×)              |

**B is not adopted.** The second reader stays opt-in, as it already is: a grader exists only
when a sponsor names one in the mandate.

What the run shows, beyond the verdict:

- Splitting the same budget in half hurt more than a second opinion helped. With `qwen3:4b` the
  completion tokens are mostly reasoning written before the JSON answer (Ollama 0.40.19 still
  emits it with `think: false`; the adapter keeps only the text after `</think>`). Visible
  answers are under ~100 tokens, but runs used 760–3 830 completion tokens. On the four
  defective revisions where the model reasoned at length, both B readers hit their 3 000-token
  limit and the platform correctly recorded nothing — 8 of B's 12 defective-revision runs.
- The one thing B found that A did not (D2, the missing null check) came from the grader, so a
  second, differently-instructed reader can add coverage when it fits its budget.
- Neither arm produced a false finding on any clean control, and every reply that completed
  parsed under `findings()`.
- Cost is not money here: a local model records 0 micro-dollars, so the mandate's money pool
  (300 000 in both arms) never bound. Tokens are the cost that did.

## Limitations

- **Synthetic, not historical.** Ten small, single-file JavaScript revisions written for the
  pilot, each defect seeded by construction. They are far easier and shorter than real changes;
  no historical revisions with independently labelled defects were available.
- **Small sample, one run.** Six defects and four controls, each arm run once. Ollama output was
  not reproducible run to run even at temperature 0 / seed 7 (the same reviewer prompt took
  1 599 completion tokens in A and 2 118 in B on D2), likely because another process shared the
  server. Differences of one or two defects are within noise; the B budget stops are not.
- **One small local model.** `qwen3:4b` reasons verbosely before answering; a model that answers
  directly (or a larger one) would not be starved at 3 000 tokens, and the result could flip.
  This pilot does not show that fan-out is worse in general — only that, at this budget with this
  model, halving each reader's allowance cost more than the second reader added.
- **Equal budget in tokens, not money.** Arm A's reviewer had 6 000 tokens; B's reviewer and
  grader had 3 000 each, set through the execution policy and snapshotted into each child's
  limits (the test asserts this). The money pool was equal but non-binding at zero price.
- **Matching rule is coarse.** A finding counted as true when its line was within two lines of the
  seeded range or its message matched a keyword pattern written before the run. Every finding is
  listed above so the matching can be checked by hand; one true match (A, D5) relied on the
  keyword because the model copied the example line number from the prompt.
- **Human review time was not measured.** No person triaged the findings; the pilot says nothing
  about reading or triage time.
- Latency includes queueing on a shared Ollama server; B's two children ran concurrently and
  contended for it.
- What a coding run and GitHub produce (the parent's written file and pull request) was
  arranged directly, as in `run-mandate.api.test.ts`; everything from the handoff job onward ran
  for real.
