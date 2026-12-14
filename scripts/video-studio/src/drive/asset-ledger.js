import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, posix } from 'node:path';
import { resolveRepoPath } from '../paths.js';
import { CliError } from '../errors.js';

const id = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const sha = /^[a-f0-9]{64}$/;
const formats = {
  pptx: ['.pptx'], png: ['.png'], image: ['.png', '.jpg', '.jpeg', '.gif', '.webp'],
  audio: ['.wav', '.mp3', '.m4a', '.flac', '.aac', '.ogg'], video: ['.mp4', '.mov', '.webm', '.m4v'],
  narration: ['.wav'], preview: ['.mp4'], final: ['.mp4'],
};
const fields = ['assetKey', 'driveFileId', 'projectId', 'episodeId', 'category', 'relativePath',
  'mimeType', 'sizeBytes', 'sha256', 'md5', 'source', 'createdAt'];

export function assertIds(projectId, episodeId) {
  if (![projectId, episodeId].every(value => typeof value === 'string' && id.test(value))) {
    throw new CliError('Invalid Drive project or episode ID.');
  }
}

export function safePath(repoRoot, relativePath) {
  const path = resolveRepoPath(repoRoot, relativePath);
  let parent = path;
  while (parent !== dirname(parent)) {
    if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new CliError('Drive paths cannot contain symlinks.');
    }
    parent = dirname(parent);
  }
  return path;
}

export function assetKey({ projectId, episodeId, category, relativePath, sha256 }) {
  return createHash('sha256').update(JSON.stringify([projectId, episodeId, category, relativePath, sha256])).digest('hex');
}

export function checkPath({ projectId, episodeId, category, relativePath }) {
  assertIds(projectId, episodeId);
  const prefix = '.cache/video-studio/' + projectId + '/' + episodeId + '/';
  if (typeof relativePath !== 'string' || !relativePath.startsWith(prefix)
      || posix.normalize(relativePath) !== relativePath || /[\\\x00-\x1f]/.test(relativePath)
      || !Object.hasOwn(formats, category) || !formats[category].includes(extname(relativePath).toLowerCase())) {
    throw new CliError('Invalid Drive media path or category.');
  }
}

export function validateEntries(ctx, entries, { local = false } = {}) {
  if (!Array.isArray(entries)) throw new CliError('Invalid Drive ledger.');
  const seen = new Set();
  for (const item of entries) {
    checkPath(item);
    if (item.projectId !== ctx.projectId || item.episodeId !== ctx.episodeId
        || Object.keys(item).some(key => !fields.includes(key))
        || item.assetKey !== assetKey(item) || !sha.test(item.sha256) || !/^[a-f0-9]{32}$/.test(item.md5)
        || !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes <= 0
        || !/^[a-z]+\/[a-zA-Z0-9.+-]+$/.test(item.mimeType) || !id.test(item.source)
        || (!local && (typeof item.driveFileId !== 'string' || !/^[\w-]+$/.test(item.driveFileId)
          || !Number.isFinite(Date.parse(item.createdAt))))) {
      throw new CliError('Invalid Drive asset metadata.');
    }
    for (const field of local ? ['assetKey', 'relativePath'] : ['assetKey', 'relativePath', 'driveFileId']) {
      const key = field + ':' + item[field].toLowerCase();
      if (seen.has(key)) throw new CliError('Duplicate Drive ' + field + '.');
      seen.add(key);
    }
  }
  return entries;
}

function ledgerPath({ repoRoot, projectId, episodeId }) {
  assertIds(projectId, episodeId);
  return safePath(repoRoot, join('video-projects', projectId, 'drive', episodeId + '.json'));
}

export function readLedger(ctx) {
  const path = ledgerPath(ctx);
  if (!lstatSync(path, { throwIfNoEntry: false })) return [];
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (data.schemaVersion !== 1) throw new CliError('Unsupported Drive ledger version.');
  return validateEntries(ctx, data.assets);
}

export function atomicJson(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + '.' + randomUUID() + '.partial';
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function writeLedger(ctx, entries) {
  atomicJson(ledgerPath(ctx), { schemaVersion: 1, assets: validateEntries(ctx, entries) });
}
