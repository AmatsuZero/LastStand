import { existsSync, readFileSync } from 'node:fs';
import { CliError } from '../errors.js';
import { currentDigest, currentSourceHashes, narrationSpec } from '../workflow.js';
import { safePath, validateEntries, writeLedger } from './asset-ledger.js';
import { describeAsset, pushAsset } from './store.js';

function readSidecar(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw new CliError('Invalid local media metadata: ' + path); }
}

export function renderDigest(ctx, audioHashes) {
  if (Object.keys(audioHashes).length !== ctx.episode.scenes.length) return null;
  return currentDigest({ ...ctx, sourceHashes: currentSourceHashes(ctx), audioHashes });
}

export async function selectUploads(ctx) {
  const { repoRoot, project, episode, assets, log } = ctx;
  const items = [];
  for (const asset of assets.assets) {
    if (asset.status === 'planned') continue;
    items.push(await describeAsset(ctx, { ...asset, category: asset.kind, source: asset.key }));
  }

  const audioHashes = {};
  for (const scene of episode.scenes) {
    const spec = narrationSpec(project, episode, scene);
    const meta = readSidecar(safePath(repoRoot, spec.metadataPath));
    if (!meta && !existsSync(safePath(repoRoot, spec.relativePath))) continue;
    if (meta?.schemaVersion !== 1 || meta.inputDigest !== spec.inputDigest || meta.relativePath !== spec.relativePath
        || !/^[a-f0-9]{64}$/.test(meta.sha256)) {
      throw new CliError('Invalid or missing narration metadata for ' + scene.id + '.');
    }
    const item = await describeAsset(ctx, { ...spec, category: 'narration', mimeType: 'audio/wav',
      source: scene.id, sha256: meta.sha256 });
    audioHashes[scene.id] = item.sha256;
    items.push(item);
  }

  const digest = renderDigest(ctx, audioHashes);
  for (const kind of ['preview', 'final']) {
    const base = '.cache/video-studio/' + project.id + '/' + episode.id + '/' + kind;
    const meta = readSidecar(safePath(repoRoot, base + '.json'));
    if (!meta) continue;
    if (!digest || meta.digest !== digest) {
      log('Skipping stale ' + kind + '.');
      continue;
    }
    if (meta.schemaVersion !== 1 || meta.kind !== kind || meta.relativePath !== base + '.mp4'
        || !Array.isArray(meta.qc) || meta.qc.length || !/^[a-f0-9]{64}$/.test(meta.sha256)) {
      throw new CliError('Invalid QC metadata for ' + kind + '.');
    }
    items.push(await describeAsset(ctx, { category: kind, source: digest, relativePath: meta.relativePath,
      mimeType: 'video/mp4', sha256: meta.sha256 }));
  }
  return validateEntries(ctx, items, { local: true });
}

export async function push(ctx, items, ledger) {
  for (const item of items) {
    const previous = ledger.find(entry => entry.assetKey === item.assetKey);
    const registeredId = ctx.assets.assets.find(asset => asset.key === item.source && asset.relativePath === item.relativePath)?.driveFileId;
    const { entry, status } = await pushAsset(ctx, item, registeredId ?? previous?.driveFileId);
    const index = ledger.findIndex(old => old.relativePath === item.relativePath
      || (old.category === 'narration' && item.category === 'narration' && old.source === item.source));
    if (index === -1) ledger.push(entry);
    else ledger[index] = entry;
    writeLedger(ctx, ledger);
    ctx.log(status + ' ' + entry.relativePath);
  }
}
