import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = fileURLToPath(new URL('./dist/', import.meta.url));
function serve(executable) {
  process.chdir(root);
  process.execve(executable, [executable], process.env);
}
if (process.argv.includes('--start')) serve(resolve(dir, 'aicos-api'));

const development = process.argv.includes('--dev');
const args = [
  'build',
  '--locked',
  '--bin',
  'aicos-api',
  '--message-format=json-render-diagnostics',
];
if (!development) args.push('--release');
let binary = process.env.AICOS_API_BIN;
if (binary) {
  binary = resolve(binary);
} else {
  const output = execFileSync('cargo', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 32 * 1024 * 1024,
  });
  for (const line of output.trim().split('\n')) {
    const record = JSON.parse(line);
    if (
      record.reason === 'compiler-artifact' &&
      record.target.name === 'aicos-api' &&
      record.executable
    ) {
      binary = record.executable;
    }
  }
}
if (!binary) throw new Error('Cargo did not report the aicos-api executable.');
if (development) {
  serve(binary);
} else {
  mkdirSync(dir, { recursive: true });
  const staged = resolve(dir, 'aicos-api-' + process.pid);
  copyFileSync(binary, staged);
  renameSync(staged, resolve(dir, 'aicos-api'));
}
