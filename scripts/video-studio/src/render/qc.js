import { existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createTimeline } from './timeline.js';

const DEFAULT_MAX_PEAK_DB = -1;
const DEFAULT_BLACK_FRAME_SECONDS = 0.5;
const DEFAULT_DURATION_TOLERANCE_SECONDS = 0.15;

function diagnostic(code, field, message) {
  return { code, field, message };
}

function parseFrameRate(value) {
  if (typeof value !== 'string') return null;
  const [numerator, denominator] = value.split('/').map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return numerator / denominator;
}

function invoke(runProcess, command, args) {
  try {
    return runProcess(command, args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    return { status: 1, stdout: '', stderr: error.message };
  }
}

function expectedSceneRanges(episode, fps) {
  try {
    const timeline = createTimeline(episode, { fps });
    return timeline.scenes.map(({ sceneId, startFrame, endFrame }) => ({
      sceneId,
      startSeconds: startFrame / fps,
      endSeconds: endFrame / fps,
    }));
  } catch {
    let startSeconds = 0;
    return (episode?.scenes ?? []).map((scene) => {
      const range = { sceneId: scene.id ?? 'unknown-scene', startSeconds, endSeconds: startSeconds + (Number(scene.durationMs) || 0) / 1000 };
      startSeconds = range.endSeconds;
      return range;
    });
  }
}

function checkCaptions(episode, diagnostics) {
  for (const scene of episode?.scenes ?? []) {
    for (const [index, caption] of (scene.captions ?? []).entries()) {
      const valid = Number.isFinite(caption?.startMs)
        && Number.isFinite(caption?.endMs)
        && caption.startMs >= 0
        && caption.endMs > caption.startMs
        && caption.endMs <= scene.durationMs;
      if (!valid) {
        diagnostics.push(diagnostic(
          'CAPTION_TIMING_INVALID',
          `episode.${episode.id}.${scene.id}.captions[${index}]`,
          `Caption timing must stay within scene ${scene.id} (0–${scene.durationMs} ms).`,
        ));
      }
    }
  }
}

function checkBlackFrames(stderr, episode, fps, diagnostics) {
  const ranges = expectedSceneRanges(episode, fps);
  const blackPattern = /black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g;
  for (const match of stderr.matchAll(blackPattern)) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    const duration = Number(match[3]);
    const scene = ranges.find(({ startSeconds, endSeconds }) => start >= startSeconds && start < endSeconds)
      ?? ranges.at(-1);
    const sceneId = scene?.sceneId ?? 'unknown-scene';
    diagnostics.push(diagnostic(
      'BLACK_FRAME_DETECTED',
      `episode.${episode.id}.${sceneId}@${start.toFixed(2)}s`,
      `Black frames span ${start.toFixed(2)}–${end.toFixed(2)}s (${duration.toFixed(2)}s) in scene ${sceneId}.`,
    ));
  }
}

export function inspectRender({
  outputPath,
  project,
  episode,
  assets,
  runProcess = (command, args, options) => spawnSync(command, args, options),
  ffprobePath = 'ffprobe',
  ffmpegPath = 'ffmpeg',
  maxPeakDb = DEFAULT_MAX_PEAK_DB,
  blackFrameSeconds = DEFAULT_BLACK_FRAME_SECONDS,
  durationToleranceSeconds = DEFAULT_DURATION_TOLERANCE_SECONDS,
} = {}) {
  const diagnostics = [];
  const fps = project?.defaults?.fps ?? 30;
  const width = project?.defaults?.width;
  const height = project?.defaults?.height;
  void assets;

  if (!Number.isInteger(width) || !Number.isInteger(height) || !Number.isFinite(fps) || fps <= 0) {
    return [diagnostic('VIDEO_PROFILE_INVALID', 'project.defaults', 'Project must define positive video dimensions and frame rate before quality checks.')];
  }
  if (typeof outputPath !== 'string' || !existsSync(outputPath)) {
    return [diagnostic('RENDER_FILE_MISSING', 'render.outputPath', `Rendered video does not exist: ${outputPath ?? '(unset)'}.`)];
  }
  try {
    if (!statSync(outputPath).isFile() || statSync(outputPath).size === 0) {
      return [diagnostic('RENDER_FILE_EMPTY', 'render.outputPath', 'Rendered video must be a non-empty file.')];
    }
  } catch (error) {
    return [diagnostic('RENDER_FILE_UNREADABLE', 'render.outputPath', `Rendered video cannot be inspected: ${error.message}`)];
  }

  const probe = invoke(runProcess, ffprobePath, [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', outputPath,
  ]);
  if (probe?.status !== 0) {
    return [diagnostic('MEDIA_PROBE_FAILED', 'render.ffprobe', `ffprobe failed: ${(probe?.stderr ?? '').trim() || 'no error details returned'}`)];
  }

  let metadata;
  try {
    metadata = JSON.parse(probe.stdout);
  } catch (error) {
    return [diagnostic('MEDIA_PROBE_INVALID', 'render.ffprobe', `ffprobe returned invalid JSON: ${error.message}`)];
  }

  const streams = Array.isArray(metadata.streams) ? metadata.streams : [];
  const video = streams.find(({ codec_type: type }) => type === 'video');
  const audio = streams.find(({ codec_type: type }) => type === 'audio');
  if (!video) {
    diagnostics.push(diagnostic('VIDEO_STREAM_MISSING', 'render.video', 'Rendered file has no video stream.'));
  } else {
    if (video.codec_name !== 'h264') {
      diagnostics.push(diagnostic('VIDEO_CODEC_INVALID', 'render.video.codec', `Expected H.264 video, received ${video.codec_name ?? 'unknown'}.`));
    }
    if (video.width !== width || video.height !== height) {
      diagnostics.push(diagnostic('VIDEO_DIMENSIONS_MISMATCH', 'render.video.dimensions', `Rendered video is ${video.width}x${video.height}; expected ${width}x${height}.`));
    }
    if (video.pix_fmt && video.pix_fmt !== 'yuv420p') {
      diagnostics.push(diagnostic('VIDEO_PIXEL_FORMAT_INVALID', 'render.video.pixelFormat', `Expected yuv420p, received ${video.pix_fmt}.`));
    }
    const actualFps = parseFrameRate(video.avg_frame_rate ?? video.r_frame_rate);
    if (actualFps !== null && Math.abs(actualFps - fps) > 0.01) {
      diagnostics.push(diagnostic('VIDEO_FRAME_RATE_MISMATCH', 'render.video.frameRate', `Rendered video is ${actualFps} fps; expected ${fps} fps.`));
    }
  }
  if (!audio) {
    diagnostics.push(diagnostic('AUDIO_STREAM_MISSING', 'render.audio', 'Rendered file has no narration audio stream.'));
  } else if (audio.codec_name !== 'aac') {
    diagnostics.push(diagnostic('AUDIO_CODEC_INVALID', 'render.audio.codec', `Expected AAC audio, received ${audio.codec_name ?? 'unknown'}.`));
  }

  const expectedDuration = (episode?.scenes ?? []).reduce((total, scene) => total + (Number(scene.durationMs) || 0), 0) / 1000;
  const actualDuration = Number(metadata.format?.duration);
  if (!Number.isFinite(actualDuration)) {
    diagnostics.push(diagnostic('DURATION_UNAVAILABLE', `episode.${episode?.id ?? 'unknown'}.scenes`, 'ffprobe did not report a valid container duration.'));
  } else if (Math.abs(actualDuration - expectedDuration) > Math.max(durationToleranceSeconds, 2 / fps)) {
    const sceneIds = (episode?.scenes ?? []).map(({ id }) => id).filter(Boolean);
    diagnostics.push(diagnostic(
      'DURATION_MISMATCH',
      `episode.${episode?.id ?? 'unknown'}.${sceneIds.join(',') || 'scenes'}`,
      `Rendered duration is ${actualDuration.toFixed(3)}s; manifest scenes total ${expectedDuration.toFixed(3)}s.`,
    ));
  }
  checkCaptions(episode, diagnostics);

  if (audio) {
    const analysis = invoke(runProcess, ffmpegPath, [
      '-hide_banner', '-nostats', '-i', outputPath,
      '-vf', `blackdetect=d=${blackFrameSeconds}:pix_th=0.10`,
      '-af', 'volumedetect', '-f', 'null', '-',
    ]);
    if (analysis?.status !== 0) {
      diagnostics.push(diagnostic('MEDIA_ANALYSIS_FAILED', 'render.ffmpeg', `FFmpeg media analysis failed: ${(analysis?.stderr ?? '').trim() || 'no error details returned'}`));
    } else {
      const stderr = analysis.stderr ?? '';
      const peak = stderr.match(/max_volume:\s*(-?inf|-?[\d.]+)\s*dB/i);
      if (!peak) {
        diagnostics.push(diagnostic('AUDIO_PEAK_UNAVAILABLE', 'render.audio.peak', 'FFmpeg did not report an audio peak level.'));
      } else if (peak[1].toLowerCase() === '-inf' || Number(peak[1]) > maxPeakDb) {
        diagnostics.push(diagnostic('AUDIO_PEAK_TOO_HIGH', 'render.audio.peak', `Audio peak is ${peak[1]} dB; maximum allowed is ${maxPeakDb} dBFS.`));
      }
      checkBlackFrames(stderr, episode, fps, diagnostics);
    }
  }

  return diagnostics;
}
