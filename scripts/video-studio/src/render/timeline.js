import { CliError } from '../errors.js';

function fail(code, message) {
  return new CliError(message, { code, exitCode: 1 });
}

function toFrames(milliseconds, fps, field) {
  if (!Number.isInteger(milliseconds) || milliseconds < 0 || (milliseconds * fps) % 1000 !== 0) {
    throw fail('TIMING_NOT_FRAME_ALIGNED', `${field} must align exactly to the ${fps} fps frame grid.`);
  }
  return (milliseconds * fps) / 1000;
}

export function sceneMotion(scene, fps, field, index) {
  const transition = scene.transition ?? 'cut';
  if (!['cut', 'wipe', 'dissolve'].includes(transition)) {
    throw fail('INVALID_TRANSITION', `${field}.transition must be cut, wipe or dissolve.`);
  }
  const transitionFrames = index === 0 || transition === 'cut' ? 0
    : Math.min(Math.round(fps * 0.5), Math.floor(scene.durationMs * fps / 2000));
  const shots = scene.visual?.shots;
  if (shots === undefined) return { transition, transitionFrames, shots: [] };
  if (!Array.isArray(shots) || !shots.length || shots[0]?.startMs !== 0) {
    throw fail('INVALID_SHOTS', `${field}.visual.shots must start at zero.`);
  }
  const timedShots = shots.map((shot, i) => {
    const key = `${field}.visual.shots[${i}]`;
    const startFrame = toFrames(shot?.startMs, fps, key);
    const endFrame = toFrames(i + 1 < shots.length ? shots[i + 1]?.startMs : scene.durationMs, fps, key);
    if (startFrame >= endFrame || typeof shot.title !== 'string' || !shot.title.trim()
      || (shot.note !== undefined && typeof shot.note !== 'string')
      || [shot.crop, shot.gif, shot.steps, shot.court].filter(Boolean).length !== 1) {
      throw fail('INVALID_SHOT', `${key} requires an increasing start, title and one crop, GIF, diagram or court.`);
    }
    if (shot.crop && (!Array.isArray(shot.crop) || shot.crop.length !== 4
      || !shot.crop.every((v, n) => Number.isInteger(v) && v >= (n < 2 ? 0 : 1)))) {
      throw fail('INVALID_CROP', `${key}.crop needs pixel coordinates [left, top, width, height].`);
    }
    if (shot.steps && (!Array.isArray(shot.steps) || shot.steps.length < 2 || shot.steps.length > 4
      || !shot.steps.every(step => typeof step === 'string' && step.trim()))) {
      throw fail('INVALID_STEPS', `${key}.steps needs two to four labels.`);
    }
    const trimBefore = toFrames(shot.gif?.trimMs ?? 0, fps, `${key}.gif.trimMs`);
    const focus = shot.gif?.focus;
    if (focus !== undefined && (!Array.isArray(focus) || focus.length !== 2
      || !focus.every(v => Number.isFinite(v) && v >= 0 && v <= 100))) {
      throw fail('INVALID_FOCUS', `${key}.gif.focus needs two percentages from 0 to 100.`);
    }
    if (shot.gif && ![0, -90, 90].includes(shot.gif.rotate ?? 0)) {
      throw fail('INVALID_ROTATION', `${key}.gif.rotate must be 0, -90 or 90.`);
    }
    return { ...shot, startFrame, durationInFrames: endFrame - startFrame, trimBefore };
  });
  return { transition, transitionFrames, shots: timedShots };
}

export function createTimeline(episode, { fps = 30 } = {}) {
  if (!Number.isInteger(fps) || fps <= 0) throw fail('INVALID_FRAME_RATE', 'Frame rate must be a positive integer.');
  if (!Array.isArray(episode?.scenes) || episode.scenes.length === 0) {
    throw fail('SCENES_REQUIRED', 'Episode timeline requires at least one scene.');
  }

  let nextFrame = 0;
  const seenSceneIds = new Set();
  const scenes = episode.scenes.map((scene, index) => {
    const field = `scenes[${index}]`;
    if (!scene || typeof scene !== 'object' || Array.isArray(scene) || typeof scene.id !== 'string' || scene.id.trim() === '') {
      throw fail('TIMELINE_SCENE_ID_INVALID', `${field}.id must be a non-empty scene identifier.`);
    }
    if (seenSceneIds.has(scene.id)) throw fail('DUPLICATE_SCENE_ID', `${field}.id duplicates scene "${scene.id}".`);
    seenSceneIds.add(scene.id);

    const durationInFrames = toFrames(scene.durationMs, fps, `${field}.durationMs`);
    if (durationInFrames <= 0) throw fail('INVALID_DURATION', `${field}.durationMs must be positive.`);
    if (!Array.isArray(scene.captions) || scene.captions.length === 0) {
      throw fail('CAPTIONS_REQUIRED', `${field}.captions must contain at least one caption.`);
    }
    if (typeof scene.narrationText !== 'string' || scene.narrationText.trim() === '') {
      throw fail('NARRATION_REQUIRED', `${field}.narrationText must be non-empty text.`);
    }

    const startFrame = nextFrame;
    const endFrame = startFrame + durationInFrames;
    const captions = scene.captions.map((caption, captionIndex) => {
      const captionField = `${field}.captions[${captionIndex}]`;
      if (!caption || typeof caption.text !== 'string' || caption.text.trim() === '') {
        throw fail('CAPTION_TEXT_REQUIRED', `${captionField}.text must be non-empty text.`);
      }
      if (!Number.isInteger(caption.startMs) || !Number.isInteger(caption.endMs)
        || caption.startMs < 0 || caption.endMs <= caption.startMs || caption.endMs > scene.durationMs) {
        throw fail('CAPTION_TIMING_INVALID', `${captionField} must have a positive interval within scene "${scene.id}".`);
      }
      const captionStartFrame = toFrames(caption.startMs, fps, `${captionField}.startMs`);
      const captionEndFrame = toFrames(caption.endMs, fps, `${captionField}.endMs`);
      return {
        sceneId: scene.id,
        text: caption.text,
        startMs: caption.startMs,
        endMs: caption.endMs,
        startFrame: captionStartFrame,
        endFrame: captionEndFrame,
        durationInFrames: captionEndFrame - captionStartFrame,
      };
    });

    nextFrame = endFrame;
    return {
      index,
      sceneId: scene.id,
      narrationSceneId: scene.id,
      startFrame,
      endFrame,
      durationInFrames,
      durationMs: scene.durationMs,
      ...sceneMotion(scene, fps, field, index),
      scene,
      captions,
    };
  });

  // Hold only the outgoing picture under the next scene's entrance.
  for (const [i, scene] of scenes.entries()) {
    scene.visualDurationInFrames = scene.durationInFrames + (scenes[i + 1]?.transitionFrames ?? 0);
  }
  return { fps, totalFrames: nextFrame, durationMs: (nextFrame * 1000) / fps, scenes };
}
