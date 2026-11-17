import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Real git repositories on disk for the local git adapter (ADR-0037): a root directory laid out
 * as <root>/<owner>/<name>, commits made with the git CLI under the project identity.
 */
const IDENTITY = [
  '-c',
  'user.name=Venkata Subbarao Gorantla',
  '-c',
  'user.email=gvsrusa@gmail.com',
  '-c',
  'commit.gpgsign=false',
];

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', [...IDENTITY, '-C', cwd, ...args], { encoding: 'utf8' }).trim();

export interface GitRoot {
  root: string;
  /** Creates <root>/<owner>/<name> with an initial commit of `files` on `main`. */
  create(owner: string, name: string, files: Record<string, string>): string;
  /** Commits `files` (path → content) on the repository's current branch; returns the sha. */
  commit(owner: string, name: string, files: Record<string, string>, message?: string): string;
  /** `file://` URL of a repository under the root. */
  url(owner: string, name: string): string;
  remove(): void;
}

export function gitRoot(): GitRoot {
  const root = mkdtempSync(join(tmpdir(), 'aicos-git-'));
  const dir = (owner: string, name: string) => join(root, owner, name);
  const write = (base: string, files: Record<string, string>) => {
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(base, p)), { recursive: true });
      writeFileSync(join(base, p), c);
    }
  };
  return {
    root,
    create(owner, name, files) {
      const d = dir(owner, name);
      mkdirSync(d, { recursive: true });
      git(d, 'init', '-q', '-b', 'main');
      write(d, files);
      git(d, 'add', '-A');
      git(d, 'commit', '-q', '-m', 'initial');
      return git(d, 'rev-parse', 'HEAD');
    },
    commit(owner, name, files, message = 'update') {
      const d = dir(owner, name);
      write(d, files);
      git(d, 'add', '-A');
      git(d, 'commit', '-q', '-m', message);
      return git(d, 'rev-parse', 'HEAD');
    },
    url: (owner, name) => `file://${root}/${owner}/${name}`,
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}
