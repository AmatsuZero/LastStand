import { readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { resolveRepoPath } from '../paths.js';
import { CliError } from '../errors.js';

export function resolveShotMedia({ project, episode, scene, repoRoot }) {
  const sources = project.episodes?.find(item => item.id === episode.id)?.sourcePaths ?? [];
  return (scene.visual.shots ?? []).map(({ crop, gif }, index) => {
    const fail = (code, reason) => {
      throw new CliError(`${scene.id}.visual.shots[${index}]: ${reason}`, { code, exitCode: 1 });
    };
    if (crop && (crop[0] + crop[2] > project.defaults.width || crop[1] + crop[3] > project.defaults.height)) {
      fail('INVALID_CROP', 'Crop is outside the exported slide.');
    }
    if (!gif) return null;
    const name = gif.path;
    if (typeof name !== 'string' || !name.endsWith('.gif') || name.includes('\\')
      || path.posix.normalize(name) !== name || path.isAbsolute(name) || name.startsWith('../')
      || !sources.some(source => path.posix.dirname(source) === path.posix.dirname(name))) {
      fail('GIF_PATH_INVALID', 'GIF must be beside an article configured for this episode.');
    }
    const file = resolveRepoPath(repoRoot, `${project.sourceRoot}/${name}`);
    let bytes;
    try {
      if (realpathSync(file) !== file) fail('GIF_PATH_INVALID', 'GIF paths must not use symlinks.');
      bytes = readFileSync(file);
    } catch (error) {
      if (error instanceof CliError) throw error;
      fail('GIF_READ_FAILED', `Cannot read ${name}.`);
    }
    if (bytes.length < 13 || !/^GIF8[79]a/.test(bytes.toString('ascii', 0, 6))) {
      fail('GIF_INVALID', `${name} is not a GIF.`);
    }
    if (createHash('sha256').update(bytes).digest('hex') !== gif.sha256) {
      fail('GIF_HASH_MISMATCH', `Review the changed GIF and refresh its SHA-256: ${name}.`);
    }
    return { file, width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  });
}
