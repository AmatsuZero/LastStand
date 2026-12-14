import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, linkSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, parse } from 'node:path';
import { CliError } from '../errors.js';
import { assetKey, checkPath, safePath, validateEntries } from './asset-ledger.js';

export async function hashMedia(path) {
  if (!statSync(path).isFile()) throw new CliError('Expected a regular media file.');
  const sha = createHash('sha256');
  const md5 = createHash('md5');
  let sizeBytes = 0;
  for await (const chunk of createReadStream(path)) {
    sha.update(chunk);
    md5.update(chunk);
    sizeBytes += chunk.length;
  }
  return { sha256: sha.digest('hex'), md5: md5.digest('hex'), sizeBytes };
}

export async function describeAsset({ repoRoot, projectId, episodeId }, spec) {
  const { category, relativePath, source, mimeType } = spec;
  const item = { projectId, episodeId, category, relativePath, source, mimeType };
  checkPath(item);
  const info = await hashMedia(safePath(repoRoot, relativePath));
  if ((spec.sha256 !== undefined && info.sha256 !== spec.sha256)
      || (spec.sizeBytes !== undefined && info.sizeBytes !== spec.sizeBytes)) {
    throw new CliError('Local media checksum or size mismatch: ' + relativePath);
  }
  return { ...item, ...info, assetKey: assetKey({ ...item, ...info }) };
}

export function remoteName(item) {
  const { name, ext } = parse(item.relativePath);
  return name + '-' + item.assetKey.slice(0, 16) + ext;
}

function verifyRemote(remote, parentId, item, expectedId) {
  if (!remote?.id || (expectedId && remote.id !== expectedId) || remote.trashed
      || !remote.parents?.includes(parentId) || remote.name !== remoteName(item)
      || remote.mimeType !== item.mimeType || remote.appProperties?.assetKey !== item.assetKey) {
    throw new CliError('Remote Drive identity conflict: ' + item.relativePath);
  }
  const matches = remote.sha256Checksum != null
    ? remote.sha256Checksum === item.sha256 : remote.md5Checksum === item.md5;
  if (!matches || remote.appProperties.sha256 !== item.sha256 || Number(remote.size) !== item.sizeBytes) {
    throw new CliError('Drive checksum or size mismatch: ' + item.relativePath);
  }
}

export async function pushAsset(ctx, item, previousId) {
  validateEntries(ctx, [item], { local: true });
  const { store, repoRoot } = ctx;
  const parentId = await store.ensureProjectFolders(item.projectId, item.episodeId, item.category, true);
  const name = remoteName(item);
  const found = await store.findByAssetKey(parentId, item.assetKey, name);
  if (!found && previousId) throw new CliError('Registered Drive object missing or moved: ' + item.relativePath);
  const remote = found ?? await store.upload({
    parentId, assetKey: item.assetKey, path: safePath(repoRoot, item.relativePath), metadata: item,
  });
  verifyRemote(remote, parentId, item, previousId);
  await store.clearSession?.(item.assetKey);
  const entry = { ...item, driveFileId: remote.id, createdAt: remote.createdTime };
  validateEntries(ctx, [entry]);
  return { entry, status: found ? 'reused' : 'uploaded' };
}

export async function pullAsset(ctx, item) {
  validateEntries(ctx, [item]);
  const path = safePath(ctx.repoRoot, item.relativePath);
  if (existsSync(path)) {
    if ((await hashMedia(path)).sha256 === item.sha256) return 'local';
    throw new CliError('Local file conflict: ' + item.relativePath);
  }
  const parentId = await ctx.store.ensureProjectFolders(item.projectId, item.episodeId, item.category, false);
  const remote = await ctx.store.getMetadata(item.driveFileId);
  verifyRemote(remote, parentId, item, item.driveFileId);
  if (!remote.capabilities?.canDownload) throw new CliError('Drive download not permitted.');
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.' + randomUUID() + '.partial';
  try {
    await ctx.store.download({ fileId: item.driveFileId, outputPath: tmp });
    const actual = await hashMedia(tmp);
    if (actual.sha256 !== item.sha256 || actual.sizeBytes !== item.sizeBytes || actual.md5 !== item.md5) {
      throw new CliError('Downloaded media checksum mismatch: ' + item.relativePath);
    }
    linkSync(tmp, path); // Atomic create, never clobber a file that appeared during transfer.
    return 'downloaded';
  } finally {
    rmSync(tmp, { force: true });
  }
}
