import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

/** Supervise the native pollers together with the remaining activity workers during cutover. */
export async function startNativePollers(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  onOutput?: (line: string) => void,
) {
  const child = spawn(binary, args, {
    env,
    stdio: ['ignore', 'pipe', onOutput ? 'pipe' : 'inherit'],
  });
  if (!child.stdout) throw Error('Rust workflow worker did not open its readiness stream');
  const lines = createInterface({ input: child.stdout });
  if (onOutput && child.stderr) createInterface({ input: child.stderr }).on('line', onOutput);
  let markReady: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  lines.on('line', (line) => {
    onOutput?.(line);
    if (line === 'workflow worker ready') markReady?.();
  });
  let stopping = false;
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      lines.close();
      if (stopping && (code === 0 || signal === 'SIGTERM')) resolve();
      else reject(Error(`Rust workflow worker exited (${signal ?? code})`));
    });
  });
  await Promise.race([exited, ready]);
  return {
    exited,
    async stop() {
      stopping = true;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    },
  };
}
