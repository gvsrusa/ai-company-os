import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Images carry an addon built for their own architecture by the Rust build stage.
function compile() {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const lines = execFileSync(
    'cargo',
    [
      'build',
      '--locked',
      '--release',
      '--package',
      'aicos-node',
      '--message-format=json-render-diagnostics',
    ],
    {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  for (const line of lines.trim().split('\n')) {
    const record = JSON.parse(line);
    if (record.reason === 'compiler-artifact' && record.target.name === 'aicos_node') {
      const library = record.filenames.find((f) => /\.(dylib|so|dll)$/.test(f));
      if (library) return library;
    }
  }
  throw new Error('Cargo did not report the backend library.');
}
const library = process.env.AICOS_NODE_BINDING || compile();
const dist = new URL('./dist/', import.meta.url);
mkdirSync(dist, { recursive: true });
const staging = new URL(`./backend-${process.pid}.node`, dist);
copyFileSync(library, staging);
renameSync(staging, new URL('./backend.node', dist));
