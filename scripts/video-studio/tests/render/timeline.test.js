import assert from 'node:assert/strict';
import test from 'node:test';
import { createTimeline } from '../../src/render/timeline.js';

function episode() {
  return {
    id: 'episode-01',
    title: 'Episode',
    scenes: [
      { id: 'scene-b', durationMs: 2000, narrationText: 'B', captions: [{ text: 'B caption', startMs: 500, endMs: 1500 }] },
      { id: 'scene-a', durationMs: 3000, narrationText: 'A', captions: [{ text: 'A caption', startMs: 0, endMs: 3000 }] },
      { id: 'scene-c', durationMs: 1000, narrationText: 'C', captions: [{ text: 'C caption', startMs: 0, endMs: 1000 }] },
    ],
  };
}

test('timeline preserves manifest order and calculates deterministic exclusive cut frames', () => {
  const result = createTimeline(episode());

  assert.deepEqual(result.scenes.map(({ sceneId }) => sceneId), ['scene-b', 'scene-a', 'scene-c']);
  assert.deepEqual(result.scenes.map(({ startFrame, endFrame }) => [startFrame, endFrame]), [[0, 60], [60, 150], [150, 180]]);
  assert.equal(result.totalFrames, 180);
  assert.equal(result.durationMs, 6000);
});

test('captions and narration remain bound to their manifest scene IDs', () => {
  const result = createTimeline(episode());

  assert.deepEqual(result.scenes.map(({ narrationSceneId }) => narrationSceneId), ['scene-b', 'scene-a', 'scene-c']);
  assert.deepEqual(result.scenes[0].captions.map(({ sceneId, startFrame, endFrame }) => [sceneId, startFrame, endFrame]), [['scene-b', 15, 45]]);
  assert.deepEqual(result.scenes[1].captions.map(({ sceneId, startFrame, endFrame }) => [sceneId, startFrame, endFrame]), [['scene-a', 0, 90]]);
});

test('rejects durations and caption cut points that cannot map exactly to frames', () => {
  const invalidDuration = episode();
  invalidDuration.scenes[0].durationMs = 201;
  assert.throws(() => createTimeline(invalidDuration), (error) => error.code === 'TIMING_NOT_FRAME_ALIGNED');

  const invalidCaption = episode();
  invalidCaption.scenes[0].captions[0].startMs = 501;
  assert.throws(() => createTimeline(invalidCaption), (error) => error.code === 'TIMING_NOT_FRAME_ALIGNED');
});

test('does not mutate the source episode manifest', () => {
  const source = episode();
  const before = structuredClone(source);

  createTimeline(source);

  assert.deepEqual(source, before);
});

test('a visual overlap and shots do not move the narration, captions or end of the video', () => {
  const source = episode();
  const original = createTimeline(source);
  source.scenes[1].transition = 'wipe';
  source.scenes[1].visual = { shots: [
    { startMs: 0, title: 'First', steps: ['A', 'B'] },
    { startMs: 1200, title: 'Second', crop: [0, 0, 50, 80] },
  ] };
  source.scenes[2].transition = 'dissolve';
  const animated = createTimeline(source);
  const timing = ({ scenes }) => scenes.map(({ startFrame, endFrame, captions, narrationSceneId }) =>
    ({ startFrame, endFrame, captions, narrationSceneId }));
  assert.deepEqual(timing(animated), timing(original));
  assert.equal(animated.totalFrames, original.totalFrames);
  assert.deepEqual(animated.scenes[1].shots.map(s => [s.startFrame, s.durationInFrames]), [[0, 36], [36, 54]]);
  assert.equal(animated.scenes[0].visualDurationInFrames, 60 + animated.scenes[1].transitionFrames);
  assert.ok(animated.scenes[0].visualDurationInFrames > 60);
  assert.equal(animated.scenes[2].visualDurationInFrames, 30);
});

test('rejects unsupported transitions and ambiguous or unaligned shot boundaries', () => {
  const source = episode();
  source.scenes[1].transition = 'typo';
  assert.throws(() => createTimeline(source), { code: 'INVALID_TRANSITION' });
  source.scenes[1].transition = 'cut';
  const shot = { startMs: 0, title: 'Demo', steps: ['A', 'B'] };
  for (const startMs of [0, 25, 3000, 3100]) {
    source.scenes[1].visual = { shots: [shot, { ...shot, startMs }] };
    assert.throws(() => createTimeline(source), /shots/);
  }
});
