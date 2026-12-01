import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const envFile = process.env.AICOS_E2E_ENV_FILE ?? '.env';
const dotenv = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {};
// Explicit process overrides take precedence over file settings, including for the Rust binary.
export const serverEnv = Object.fromEntries(
  Object.entries({ ...dotenv, ...process.env }).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  ),
);

export const appOrigin = new URL(serverEnv.APP_BASE_URL ?? 'http://localhost:3000').origin;
export const apiOrigin = new URL(serverEnv.API_BASE_URL ?? 'http://127.0.0.1:4000').origin;
export const atApp = (url: URL) => url.origin === appOrigin;
