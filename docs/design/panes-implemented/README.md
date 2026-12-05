# Panes: implementation evidence

Visual tour of the built app (ADR-0213): 30 screens, each in light and dark at 375, 768 and
1440 px, 180 renders. `tour-report.json` holds axe and horizontal-overflow results per render
(0 violations, 0 overflow on 2026-12-05). Screenshots are gitignored; regenerate them with:

    pnpm --filter @aicos/web build
    VISUAL_TOUR=1 TOUR_TENANT=<tenant id> AICOS_API_BIN=$PWD/target/debug/aicos-api \
      AICOS_WORKFLOW_WORKER_BIN=$PWD/target/debug/aicos-workflow-worker pnpm test:e2e visual-tour

Output lands in `test-results/screens/tour/`. Independent UX audits ran three times; their
Important findings were fixed (facts column, primary action placement, list pane reading order,
J/K scoped to list focus, home list beside the open item).
