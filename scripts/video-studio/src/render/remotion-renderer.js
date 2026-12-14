import { bundle } from '@remotion/bundler';
import { renderMedia, selectComposition } from '@remotion/renderer';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { makeMusicBed } from './music.js';
import { execFileSync } from 'node:child_process';
import { loudnessFilter, measure } from './loudness.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const entryPoint = fileURLToPath(new URL('./video-entry.js', import.meta.url));

export async function renderWithRemotion({ project, episode, timeline, sceneMedia, outputLocation, mode, outputProps }) {
  const workingDir = mkdtempSync(path.join(path.dirname(outputLocation), '.remotion-render-'));
  const publicDir = path.join(workingDir, 'public');
  const inputProps = {
    ...outputProps,
    title: project.title,
    musicFile: episode.music === 'soft-pulse' ? 'audio/music.wav' : null,
    scenes: timeline.scenes.map((scene, index) => ({
      sceneId: scene.sceneId,
      startFrame: scene.startFrame,
      durationInFrames: scene.durationInFrames,
      visualDurationInFrames: scene.visualDurationInFrames,
      transition: scene.transition,
      transitionFrames: scene.transitionFrames,
      shots: scene.shots.map((shot, i) => {
        const media = sceneMedia[index].shotMedia[i];
        if (!media) return shot;
        return { ...shot, gif: {
          file: `images/${index}-shot-${i}.gif`,
          width: media.width, height: media.height, rotate: shot.gif.rotate ?? 0,
          focus: shot.gif.focus,
        } };
      }),
      screenText: scene.scene.screenText,
      captions: scene.captions,
      imageFile: `images/${String(index + 1).padStart(3, '0')}.png`,
      audioFile: `audio/${String(index + 1).padStart(3, '0')}.wav`,
    })),
  };

  try {
    mkdirSync(path.join(publicDir, 'images'), { recursive: true });
    mkdirSync(path.join(publicDir, 'audio'));
    if (inputProps.musicFile) {
      writeFileSync(path.join(publicDir, inputProps.musicFile), makeMusicBed(timeline.durationMs));
    }
    for (let index = 0; index < sceneMedia.length; index += 1) {
      const scene = sceneMedia[index];
      const props = inputProps.scenes[index];
      copyFileSync(scene.imagePath, path.join(publicDir, props.imageFile));
      copyFileSync(scene.audioPath, path.join(publicDir, props.audioFile));
      props.shots.forEach(({ gif }, i) => {
        if (gif) copyFileSync(scene.shotMedia[i].file, path.join(publicDir, gif.file));
      });
    }

    const serveUrl = await bundle({ entryPoint, publicDir });
    const composition = await selectComposition({
      serveUrl,
      id: 'CocosTennisEpisode',
      inputProps,
      licenseKey: 'free-license',
      logLevel: 'error',
    });
    const video = path.join(workingDir, 'picture.mp4');
    const audio = path.join(workingDir, 'mix.wav');
    await renderMedia({
      composition,
      serveUrl,
      inputProps,
      outputLocation: video,
      separateAudioTo: audio,
      codec: 'h264',
      audioCodec: 'pcm-16',
      pixelFormat: 'yuv420p',
      crf: mode === 'final' ? 18 : 22,
      licenseKey: 'free-license',
      overwrite: true,
      logLevel: 'error',
    });
    // Master the mixed PCM once, keeping the picture and the scene cuts intact.
    execFileSync('ffmpeg', [
      '-nostdin', '-loglevel', 'error', '-i', video, '-i', audio, '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'copy', '-af', loudnessFilter(measure(audio)), '-ar', '48000', '-ac', '2',
      '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outputLocation,
    ], { timeout: 120000 });
  } finally {
    rmSync(workingDir, { recursive: true, force: true });
  }
}
