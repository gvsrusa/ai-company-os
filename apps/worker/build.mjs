import { fileURLToPath } from 'node:url';
import { rustApplication } from '../../scripts/rust-app.mjs';

const hosted = 'aicos-workflow-worker';
const replay = 'aicos-workflow-replay';
const privateWorker = 'aicos-private-worker';
rustApplication(
  fileURLToPath(new URL('.', import.meta.url)),
  [
    { name: hosted, env: 'AICOS_WORKFLOW_WORKER_BIN' },
    { name: replay, env: 'AICOS_WORKFLOW_REPLAY_BIN' },
    { name: privateWorker, env: 'AICOS_PRIVATE_WORKER_BIN' },
  ],
  ([mode, ...args]) => {
    if (mode === '--dev' || mode === '--start')
      return { name: hosted, args: ['--hosted'], installed: mode === '--start' };
    if (mode === '--replay')
      return {
        name: replay,
        args: ['--workflow', ...args.filter((a) => a !== '--')],
        installed: false,
      };
    if (mode === '--private') return { name: privateWorker, args, installed: true };
    return null;
  },
);
