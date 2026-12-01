import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

/** Use Cargo's artifact paths so custom targets and target directories work for every app. */
export function rustApplication(directory, targets, select) {
  const dist = resolve(directory, 'dist');
  const args = process.argv.slice(2);
  const command = select(args);
  const resolveOverride = (entry) => process.env[entry.env] && resolve(process.env[entry.env]);
  const serve = (executable) => {
    process.chdir(root);
    process.execve(executable, [executable, ...command.args], process.env);
  };
  const chosen = targets.find((entry) => entry.name === command?.name);
  if (command?.installed) serve(resolveOverride(chosen) || resolve(dist, chosen.name));

  const requested = chosen ? [chosen] : targets;
  const binaries = new Map();
  const build = [];
  for (const entry of requested) {
    const existing = resolveOverride(entry);
    if (existing) binaries.set(entry.name, existing);
    else build.push('--bin', entry.name);
  }
  if (build.length) {
    const cargo = ['build', '--locked', ...build, '--message-format=json-render-diagnostics'];
    if (!command) cargo.push('--release');
    const output = execFileSync('cargo', cargo, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      maxBuffer: 32 * 1024 * 1024,
    });
    for (const line of output.trim().split('\n')) {
      const record = JSON.parse(line);
      if (record.reason === 'compiler-artifact' && record.executable) {
        binaries.set(record.target.name, record.executable);
      }
    }
  }
  for (const entry of requested) {
    const executable = binaries.get(entry.name);
    if (!executable) throw Error(`Cargo did not report the ${entry.name} executable.`);
    if (chosen) serve(executable);
    mkdirSync(dist, { recursive: true });
    const staged = resolve(dist, entry.name + '-' + process.pid);
    copyFileSync(executable, staged);
    renameSync(staged, resolve(dist, entry.name));
  }
}
