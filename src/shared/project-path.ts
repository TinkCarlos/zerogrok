import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

export function normalizeWorkspacePath(workspacePath: string): string {
  const trimmed = workspacePath.trim();
  if (!trimmed) return '';
  try {
    return realpathSync(trimmed);
  } catch {
    return path.resolve(trimmed);
  }
}

export function getDirectoryIdentity(directory: string): string | undefined {
  try {
    const info = statSync(directory, { bigint: true });
    if (info.isDirectory()) return `${info.dev}:${info.ino}`;
  } catch {}
  return undefined;
}

export function resolveProjectPath(cwd: string): string {
  let directory: string;
  try {
    directory = realpathSync(cwd);
  } catch {
    return cwd;
  }
  for (let candidate = directory; ; candidate = path.dirname(candidate)) {
    try {
      const git = statSync(path.join(candidate, '.git'), { throwIfNoEntry: false });
      if (git?.isDirectory() || git?.isFile()) return candidate;
    } catch {}
    if (path.dirname(candidate) === candidate) return directory;
  }
}
