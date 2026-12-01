import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

type Pass = {
  claimed: number;
  delivered: number;
  failed: number;
  deadLettered: number;
  published: number;
  pushesPlanned: number;
};

export function nativeRelay(
  runtimeUrl: string,
  env: Record<string, string> = {},
  onOutput?: (text: string) => void,
) {
  return {
    async runOnce(): Promise<Pass> {
      const binary = process.env.AICOS_RELAY_BIN;
      const args = binary
        ? ['--once']
        : ['run', '--quiet', '--locked', '--bin', 'aicos-outbox-relay', '--', '--once'];
      const { stdout, stderr } = await exec(binary || 'cargo', args, {
        env: {
          ...process.env,
          NODE_ENV: 'test',
          ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
          RELAY_DATABASE_URL: runtimeUrl,
          ...env,
        },
      });
      if (stderr) {
        if (onOutput) onOutput(stderr);
        else process.stderr.write(stderr);
      }
      return JSON.parse(stdout);
    },
  };
}
