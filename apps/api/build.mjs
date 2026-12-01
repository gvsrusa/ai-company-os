import { fileURLToPath } from 'node:url';
import { rustApplication } from '../../scripts/rust-app.mjs';

const name = 'aicos-api';
rustApplication(
  fileURLToPath(new URL('.', import.meta.url)),
  [{ name, env: 'AICOS_API_BIN' }],
  ([mode]) =>
    mode === '--start' || mode === '--dev'
      ? { name, args: [], installed: mode === '--start' }
      : null,
);
