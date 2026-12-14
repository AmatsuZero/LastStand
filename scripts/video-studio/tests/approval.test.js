import assert from 'node:assert/strict';
import test from 'node:test';
import { approvalDigest, assertApprovalCurrent, createApprovalRecord } from '../src/approval.js';

const project = { id: 'cocostennis', title: 'CocosTennis', defaults: { width: 1080, height: 1920, fps: 30 } };
const episode = {
  id: 'episode-01', title: 'Episode', scenes: [{
    id: 'scene-one', purpose: 'Explain geometry', screenText: 'Court', narrationText: 'Build the court.', durationMs: 30000,
    transition: 'cut', captions: [{ text: 'Court', startMs: 0, endMs: 30000 }],
    visual: { type: 'slide', assetKey: 'episode-01-scene-01', slideIndex: 1, status: 'ready', pptxSha256: 'a'.repeat(64), exportSha256: 'b'.repeat(64) },
    sourceRefs: [{ path: 'part-one/index.md', heading: 'Court', claimText: 'A source claim', sourceSha256: 'c'.repeat(64) }],
  }],
};
const assets = { assets: [
  { key: 'episode-01-pptx', kind: 'pptx', episodeId: 'episode-01', status: 'ready', sha256: 'd'.repeat(64), pptxSha256: 'd'.repeat(64) },
  { key: 'episode-01-scene-01', kind: 'png', episodeId: 'episode-01', status: 'ready', sha256: 'b'.repeat(64), pptxSha256: 'a'.repeat(64) },
] };
const sourceHashes = { 'part-one/index.md': 'e'.repeat(64) };
const audioHashes = { 'scene-one': 'f'.repeat(64) };

function digest(next = {}) {
  return approvalDigest(project, episode, assets, sourceHashes, audioHashes, next);
}

test('approval digest is stable and content-bound across source, scene, narration, captions, PPTX, PNG, and audio', () => {
  const base = digest();
  assert.equal(base, digest());

  const changedEpisode = structuredClone(episode);
  changedEpisode.scenes[0].narrationText += ' Updated';
  assert.notEqual(approvalDigest(project, changedEpisode, assets, sourceHashes, audioHashes), base);

  const changedCaption = structuredClone(episode);
  changedCaption.scenes[0].captions[0].endMs -= 1000;
  assert.notEqual(approvalDigest(project, changedCaption, assets, sourceHashes, audioHashes), base);

  assert.notEqual(approvalDigest(project, episode, assets, { ...sourceHashes, 'part-one/index.md': '1'.repeat(64) }, audioHashes), base);
  assert.notEqual(approvalDigest(project, episode, assets, sourceHashes, { ...audioHashes, 'scene-one': '2'.repeat(64) }), base);

  const changedAsset = structuredClone(assets);
  changedAsset.assets[1].sha256 = '3'.repeat(64);
  assert.notEqual(approvalDigest(project, episode, changedAsset, sourceHashes, audioHashes), base);
});

test('approval record binds reviewer and timestamp to the current digest and rejects stale approval', () => {
  const currentDigest = digest();
  const record = createApprovalRecord({ digest: currentDigest, reviewer: 'producer', approvedAt: '2026-12-13T10:00:00+08:00' });

  assert.deepEqual(record, {
    schemaVersion: 1,
    digest: currentDigest,
    reviewer: 'producer',
    approvedAt: '2026-12-13T10:00:00+08:00',
  });
  assert.doesNotThrow(() => assertApprovalCurrent(record, currentDigest));
  assert.throws(() => assertApprovalCurrent(record, '0'.repeat(64)), (error) => error.code === 'APPROVAL_STALE');
  assert.throws(() => assertApprovalCurrent(null, currentDigest), (error) => error.code === 'APPROVAL_REQUIRED');
});
