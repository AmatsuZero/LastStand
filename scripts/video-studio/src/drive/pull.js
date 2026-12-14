import { existsSync } from 'node:fs';
import { readPcmWave } from '../tts/local-provider.js';
import { narrationSpec } from '../workflow.js';
import { atomicJson, safePath } from './asset-ledger.js';
import { renderDigest } from './push.js';
import { pullAsset } from './store.js';

export function selectDownloads(ctx, ledger) {
  const { project, episode, assets } = ctx;
  const audioHashes = {};
  const items = [];
  for (const entry of ledger) {
    if (entry.category === 'narration') {
      const scene = episode.scenes.find(s => s.id === entry.source);
      if (!scene || narrationSpec(project, episode, scene).relativePath !== entry.relativePath) continue;
      audioHashes[scene.id] = entry.sha256;
    } else if (['preview', 'final'].includes(entry.category)) {
      continue;
    } else if (!assets.assets.some(asset => asset.key === entry.source && asset.sha256 === entry.sha256
      && asset.kind === entry.category && asset.relativePath === entry.relativePath
      && (!asset.driveFileId || asset.driveFileId === entry.driveFileId))) continue;
    items.push(entry);
  }
  const digest = renderDigest(ctx, audioHashes);
  for (const item of ledger) {
    if (['preview', 'final'].includes(item.category) && item.source === digest
      && item.relativePath === '.cache/video-studio/' + project.id + '/' + episode.id + '/' + item.category + '.mp4') {
      items.push(item);
    }
  }
  if (items.length < ledger.length) ctx.log('Skipped ' + (ledger.length - items.length) + ' outdated ledger entries.');
  return items;
}

export async function pull(ctx, items) {
  for (const item of items) {
    const status = await pullAsset(ctx, item);
    if (item.category === 'narration') {
      const scene = ctx.episode.scenes.find(s => s.id === item.source);
      const { inputDigest, relativePath, metadataPath } = narrationSpec(ctx.project, ctx.episode, scene);
      const path = safePath(ctx.repoRoot, metadataPath);
      if (!existsSync(path)) {
        const { durationMs, sampleRateHz, channels } = readPcmWave(safePath(ctx.repoRoot, relativePath));
        atomicJson(path, { schemaVersion: 1, inputDigest, relativePath, sha256: item.sha256, durationMs, sampleRateHz, channels });
      }
    }
    ctx.log(status + ' ' + item.relativePath);
  }
}
