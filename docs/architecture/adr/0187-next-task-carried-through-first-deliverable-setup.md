# ADR-0187: The chosen Next task carried through first-deliverable setup

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (work, projects), contracts, web
- **Amends:** ADR-0098 (bounded pair search), ADR-0106 (scan continuation), ADR-0114
  (repository basis), ADR-0138 (Home continue), ADR-0182 (Next task, revalidated skips)
- **Requirements:** WORK-002, RUN-013
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **Home and the checklist ignored the choice.** A founder could choose the project's Next task
   (ADR-0182) and then return to Home and see a first-run recommendation for a different task.
   The checklist ranked ready tasks by repository readiness and creation order, so an older
   runnable task won over the chosen one.
2. **The Next task panel judged only one page of employees.** Its pair scan stops at eight
   previews. With more employees, it could report a blocker without offering to check the rest.

## Decision

### 1. The checklist follows the Next task before a delivery attempt

- `GET /v1/projects/:projectId/coding-setup` reads the project's choice (`project_next_tasks`)
  in the same transaction as the rest of the checklist.
- Precedence, from first to last:
  1. A delivery attempt is underway (`started`, ADR-0094/0108). Steps 7–8 and delivery keep
     following that run's evidence and review (`notFollowed: delivery`).
  2. An explicit `?task=` (`notFollowed: requested`).
  3. `?scan=all`, a new `CodingSetupQuery` member. The caller looks for other work, and the scan
     runs over every ready task (`notFollowed: other_work`).
  4. The chosen task, when it is an open task naming a repository of an application the project
     owns. The pair scan runs over that task alone. `repositoryBasis.source` is `next_task`.
  5. Otherwise the scan runs as before. A chosen task without such a repository is
     `notFollowed: not_coding`.
- `CodingSetup.nextTask` (`CodingSetupNextTask`, optional) names the choice, its version,
  `followed` and `notFollowed`. It is null when no task is chosen.
- A blocked choice is shown as a requested task is shown: its blockers, the remedy and the
  ready-task step for it. The run preview evidence adds that this is the Next task and that the
  caller can look for other work. The web checklist offers **Look for other work**
  (`setupScan=all`) and, while looking, **Back to the Next task**.
- Home (`FirstDeliverableResume.selected`) reads the project checklist itself, so it follows the
  same choice. It adds `nextTask`, and Home names the task followed.

### 2. "Check more employees" on the Next task

- `GET /v1/projects/:projectId/next-task?cursor=` (`ProjectNextTaskQuery`, strict) continues the
  chosen task's employee check. `readiness` gains `cursor`, `continued`, `restarted` and
  `recovered`.
- The check reuses the round-28 scan (`findPair`). Carried employee skips are revalidated before
  they are relied on, rechecks count toward the preview bound, and the fingerprint covers the
  execution policy version.
- Binding:
  - The cursor is sealed in a scope naming the tenant, the project and the reader
    (`scope.userId`). Another reader, project or tenant, or an altered cursor, is
    `invalid_cursor` (400). Another tenant's project is 404 before the cursor is read.
  - The signed position carries the chosen task (`nt`) and the choice's version (`nv`). A
    continuation for an earlier choice or version restarts the check on the current choice
    (`restarted`) instead of refusing it. This covers a teammate's change, including choosing the
    same task again.
  - Once the choice has been cleared (acceptance, cancellation, Clear), there is nothing to
    continue. The cursor is still verified, and the answer has no readiness.
- The checklist's following scan seals its cursor the same way (scope `coding-setup-next-task`
  with the reader, plus `nt`/`nv` in the position). A cursor of the other kind (signed while
  following, read while not, or the reverse) restarts the scan. A cursor that is neither is 400.
  Cursors for an explicit `?task=` keep their ADR-0106 scope.
- Web: a partial result shows **Check more employees** (`nextCursor`) and **Look for other work**.
  Before a delivery attempt, Look for other work opens the checklist's scan over every ready task.
  After one, it opens Find runnable work. A restart or a recovered employee is named.

### 3. Read-only

Reading, following and continuing preview only. They create no run, run authorization, spend
reservation or pool job, and they change no task version.

## Consequences

- The chosen task's setup can need more than one page when many of the company's employees are
  blocked by their own setup, as in ADR-0182.
- No migration: the choice table and its close trigger (0165) are unchanged.

## Tests

`integration/next-task-first-deliverable.api.test.ts`:

- A later-created choice is followed by the checklist and Home while an older task is runnable.
  `?task=` and `?scan=all` take precedence. A non-coding choice falls back to the scan.
- A blocked choice shows `task_not_ready`, its prepare action, and the look-for-other-work text.
  Home names the same task.
- A delivery already in review keeps its run and its review action, and the choice is not
  followed.
- The only eligible employee (ninth, after eight on offline pools) is found by **Check more
  employees** and by the checklist continuation. Another reader, another project, another
  tenant (404) and an altered cursor are refused.
- Races:
  - A teammate's change of choice between pages restarts the check on the new choice.
  - An acceptance clearing the choice leaves nothing to continue, and the checklist restarts.
  - A pool coming online between pages is recovered and found.
- No run, authorization, reservation, pool job or task version changes.
