#!/bin/zsh
cd /Users/gvsrusa/PWA/ai-company-os
set -a; . ./.env; set +a
for f in pool-lease-version pool-worker-version workspace-children hosted-window-and-edit workspace-search-and-page-revision bounded-read-publication-limit bounded-window-refusal working-copy-recovery test-repair-publication tested-baseline-start deferred-test-repair test-profiles-continuation pool-lease-deadline first-deliverable; do
  timeout 1500 npx vitest run --config test-results-r24/A/vitest.nodrop.config.ts tests/integration/$f.api.test.ts > test-results-r24/A/run-$f.log 2>&1
  echo "$f: $(grep -E '^ +Tests ' test-results-r24/A/run-$f.log | tail -1)" >> test-results-r24/A/chain-summary.txt
done
for f in private-pool; do
  timeout 1500 npx vitest run --config test-results-r24/A/vitest.nodrop.config.ts tests/integration/$f.test.ts > test-results-r24/A/run-$f.log 2>&1
  echo "$f: $(grep -E '^ +Tests ' test-results-r24/A/run-$f.log | tail -1)" >> test-results-r24/A/chain-summary.txt
done
timeout 900 npx vitest run --config test-results-r24/A/vitest.nodrop.config.ts tests/migrations/pool-jobs.test.ts > test-results-r24/A/run-mig-pool-jobs.log 2>&1
echo "mig pool-jobs: $(grep -E '^ +Tests ' test-results-r24/A/run-mig-pool-jobs.log | tail -1)" >> test-results-r24/A/chain-summary.txt
