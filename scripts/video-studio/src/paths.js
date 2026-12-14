import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { CliError } from './errors.js';

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function outsideRepo(value) {
  return new CliError(`Path must stay inside the repository: ${value}`, {
    code: 'PATH_OUTSIDE_REPO',
    exitCode: 2,
  });
}

export function resolveRepoPath(repoRoot, relativePath) {
  if (
    typeof relativePath !== 'string'
    || relativePath.length === 0
    || path.isAbsolute(relativePath)
    || path.win32.isAbsolute(relativePath)
    || /(^|[\\/])\.\.([\\/]|$)/.test(relativePath)
  ) {
    throw outsideRepo(relativePath);
  }

  let root;
  try {
    root = realpathSync(repoRoot);
  } catch (cause) {
    throw new CliError(`Repository root is not accessible: ${repoRoot}`, {
      code: 'REPO_ROOT_UNAVAILABLE',
      exitCode: 2,
      cause,
    });
  }

  const candidate = path.resolve(root, relativePath);
  if (!isWithin(root, candidate)) throw outsideRepo(relativePath);

  let existingPath = candidate;
  while (true) {
    try {
      lstatSync(existingPath);
      const actualPath = realpathSync(existingPath);
      if (!isWithin(root, actualPath)) throw outsideRepo(relativePath);
      return candidate;
    } catch (error) {
      if (error instanceof CliError) throw error;
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        throw new CliError(`Cannot resolve repository path: ${relativePath}`, {
          code: 'PATH_RESOLUTION_FAILED',
          exitCode: 2,
          cause: error,
        });
      }
      const parent = path.dirname(existingPath);
      if (parent === existingPath) throw outsideRepo(relativePath);
      existingPath = parent;
    }
  }
}
