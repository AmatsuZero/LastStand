import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { CliError } from '../errors.js';
import { resolveRepoPath } from '../paths.js';
import { createTimeline } from './timeline.js';
import { resolveShotMedia } from './shot-media.js';
import { renderWithRemotion } from './remotion-renderer.js';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const SHA256_PATTERN = /^[a-f\d]{64}$/i;

function fail(code, message, cause) {
  return new CliError(message, { code, exitCode: 1, cause });
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function hashBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function cacheEpisodePath(repoRoot, projectId, episodeId) {
  return resolveRepoPath(repoRoot, `.cache/video-studio/${projectId}/${episodeId}`);
}

function resolveCacheFile(repoRoot, relativePath, projectId, episodeId, field) {
  const prefix = `.cache/video-studio/${projectId}/${episodeId}/`;
  if (typeof relativePath !== 'string' || !relativePath.startsWith(prefix) || path.posix.normalize(relativePath) !== relativePath || relativePath.includes('\\')) {
    throw fail('MEDIA_PATH_INVALID', `${field} must stay under ${prefix}.`);
  }
  let absolutePath;
  try {
    absolutePath = resolveRepoPath(repoRoot, relativePath);
    const details = lstatSync(absolutePath);
    if (details.isSymbolicLink() || !details.isFile()) throw fail('MEDIA_FILE_INVALID', `${field} must point to a regular file.`);
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw fail('MEDIA_FILE_NOT_FOUND', `${field} is missing: ${relativePath}`, error);
    throw fail('MEDIA_FILE_READ_FAILED', `${field} could not be inspected: ${relativePath}`, error);
  }
  return absolutePath;
}

function readPngInfo(filePath, field, expectedWidth, expectedHeight) {
  let bytes;
  try {
    bytes = readFileSync(filePath);
  } catch (cause) {
    throw fail('PNG_READ_FAILED', `${field} could not be read.`, cause);
  }
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE) || bytes.toString('ascii', 12, 16) !== 'IHDR') {
    throw fail('PNG_INVALID', `${field} is not a valid PNG with an IHDR header.`);
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width !== expectedWidth || height !== expectedHeight) {
    throw fail('PNG_DIMENSIONS_MISMATCH', `${field} is ${width}x${height}; expected ${expectedWidth}x${expectedHeight}.`);
  }
  return { width, height, sha256: hashBytes(bytes) };
}

function readWaveInfo(filePath, field) {
  let bytes;
  try {
    bytes = readFileSync(filePath);
  } catch (cause) {
    throw fail('AUDIO_READ_FAILED', `${field} could not be read.`, cause);
  }
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    throw fail('AUDIO_WAV_INVALID', `${field} is not a PCM WAV file.`);
  }

  let format;
  let dataLength;
  let cursor = 12;
  const end = Math.min(bytes.length, bytes.readUInt32LE(4) + 8);
  while (cursor + 8 <= end) {
    const name = bytes.toString('ascii', cursor, cursor + 4);
    const length = bytes.readUInt32LE(cursor + 4);
    const start = cursor + 8;
    if (start + length > end) throw fail('AUDIO_WAV_INVALID', `${field} contains a truncated WAV chunk.`);
    if (name === 'fmt ') {
      if (length < 16) throw fail('AUDIO_WAV_INVALID', `${field} contains an invalid PCM format chunk.`);
      format = {
        encoding: bytes.readUInt16LE(start), channels: bytes.readUInt16LE(start + 2),
        sampleRateHz: bytes.readUInt32LE(start + 4), blockAlign: bytes.readUInt16LE(start + 12), bitsPerSample: bytes.readUInt16LE(start + 14),
      };
    }
    if (name === 'data') dataLength = length;
    cursor = start + length + (length % 2);
  }
  if (!format || !dataLength || format.encoding !== 1 || format.channels < 1 || format.sampleRateHz < 1
    || format.bitsPerSample < 8 || format.blockAlign < 1 || dataLength % format.blockAlign !== 0) {
    throw fail('AUDIO_WAV_INVALID', `${field} is not a complete PCM WAV file.`);
  }
  return { ...format, durationMs: Math.round((dataLength / format.blockAlign / format.sampleRateHz) * 1000), sha256: hashBytes(bytes) };
}

export function resolveEpisodeVisuals({ project, episode, assets, repoRoot }) {
  const assetsByKey = new Map((assets?.assets ?? []).map((asset) => [asset.key, asset]));
  const { width, height } = project?.defaults ?? {};
  if (!Number.isInteger(width) || !Number.isInteger(height)) throw fail('VIDEO_DIMENSIONS_REQUIRED', 'Project must define positive video width and height.');

  return episode.scenes.map((scene) => {
    const field = `scenes.${scene.id}.visual`;
    const visual = scene.visual;
    const asset = assetsByKey.get(visual?.assetKey);
    if (!asset || !['ready', 'local'].includes(visual?.status) || asset.status !== visual.status) {
      throw fail('MEDIA_NOT_READY', `${field} for ${scene.id} is not ready; export its PPTX page to PNG and verify its manifest hashes first.`);
    }
    if (asset.kind !== 'png' || asset.episodeId !== episode.id || asset.slideIndex !== visual.slideIndex) {
      throw fail('MEDIA_MANIFEST_MISMATCH', `${field} does not match a PNG asset for the same episode and slide.`);
    }
    if (!SHA256_PATTERN.test(asset.sha256 ?? '') || !SHA256_PATTERN.test(asset.pptxSha256 ?? '')
      || asset.sha256.toLowerCase() !== visual.exportSha256?.toLowerCase()
      || asset.pptxSha256.toLowerCase() !== visual.pptxSha256?.toLowerCase()) {
      throw fail('STALE_PNG_EXPORT', `${field} does not match the PNG and PPTX hashes recorded in assets.json.`);
    }
    const absolutePath = resolveCacheFile(repoRoot, asset.relativePath, project.id, episode.id, `${field}.png`);
    const pngInfo = readPngInfo(absolutePath, `${field}.png`, width, height);
    if (pngInfo.sha256 !== asset.sha256.toLowerCase()) throw fail('ASSET_HASH_MISMATCH', `${field}.png SHA-256 does not match assets.json.`);
    if (Number.isInteger(asset.sizeBytes) && statSync(absolutePath).size !== asset.sizeBytes) {
      throw fail('ASSET_SIZE_MISMATCH', `${field}.png size does not match assets.json.`);
    }
    const shotMedia = resolveShotMedia({ project, episode, scene, repoRoot });
    return { sceneId: scene.id, assetKey: asset.key, absolutePath, ...pngInfo, shotMedia, pptxSha256: asset.pptxSha256.toLowerCase() };
  });
}

function resolveEpisodeAudio({ project, episode, audioBySceneId, repoRoot }) {
  return episode.scenes.map((scene) => {
    const field = `scenes.${scene.id}.audio`;
    const audio = audioBySceneId?.[scene.id];
    if (!audio || typeof audio.outputPath !== 'string') throw fail('AUDIO_ASSET_MISSING', `${field} is missing; generate local narration for scene ${scene.id}.`);
    let absolutePath = audio.outputPath;
    if (!path.isAbsolute(absolutePath)) absolutePath = resolveRepoPath(repoRoot, absolutePath);
    const relative = path.relative(realpathSync(repoRoot), absolutePath);
    const episodeCache = path.resolve(repoRoot, '.cache', 'video-studio', project.id, episode.id);
    if (!isWithin(episodeCache, absolutePath) || absolutePath === episodeCache) {
      throw fail('MEDIA_PATH_INVALID', `${field} must stay inside the episode cache.`);
    }
    try {
      const details = lstatSync(absolutePath);
      if (!details.isFile() || details.isSymbolicLink()) throw fail('MEDIA_FILE_INVALID', `${field} must point to a regular WAV file.`);
    } catch (error) {
      if (error instanceof CliError) throw error;
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw fail('AUDIO_FILE_NOT_FOUND', `${field} is missing: ${absolutePath}`, error);
      throw fail('AUDIO_READ_FAILED', `${field} could not be inspected.`, error);
    }
    const info = readWaveInfo(absolutePath, field);
    if (typeof audio.sha256 !== 'string' || info.sha256 !== audio.sha256.toLowerCase()) {
      throw fail('AUDIO_HASH_MISMATCH', `${field} SHA-256 does not match its narration metadata.`);
    }
    return { sceneId: scene.id, absolutePath, ...info };
  });
}

function resolveOutputPath({ outputPath, repoRoot, project, episode }) {
  if (typeof outputPath !== 'string' || outputPath.trim() === '') throw fail('OUTPUT_PATH_REQUIRED', 'Render output path is required.');
  const absolute = path.resolve(outputPath);
  const lexicalRoot = path.resolve(repoRoot);
  const relativeToRepo = path.relative(lexicalRoot, absolute);
  if (!isWithin(lexicalRoot, absolute)) {
    throw fail('OUTPUT_PATH_OUTSIDE_CACHE', 'Rendered video output must stay inside .cache/video-studio/<project>/<episode>/.');
  }
  const resolved = resolveRepoPath(repoRoot, relativeToRepo);
  const episodeCache = cacheEpisodePath(repoRoot, project.id, episode.id);
  if (!isWithin(episodeCache, resolved) || resolved === episodeCache) {
    throw fail('OUTPUT_PATH_OUTSIDE_CACHE', 'Rendered video output must stay inside .cache/video-studio/<project>/<episode>/.');
  }
  if (path.extname(absolute).toLowerCase() !== '.mp4') throw fail('OUTPUT_FORMAT_INVALID', 'Rendered video output must use the .mp4 extension.');
  return absolute;
}

export async function renderEpisode({ project, episode, assets, audioBySceneId, outputPath, mode = 'preview', repoRoot, render = renderWithRemotion }) {
  if (!['preview', 'final'].includes(mode)) throw fail('RENDER_MODE_INVALID', 'Render mode must be preview or final.');
  if (typeof repoRoot !== 'string' || repoRoot.trim() === '') throw fail('REPO_ROOT_REQUIRED', 'Repository root is required for a local render.');
  const timeline = createTimeline(episode, { fps: project.defaults.fps ?? 30 });
  const visuals = resolveEpisodeVisuals({ project, episode, assets, repoRoot });
  const audio = resolveEpisodeAudio({ project, episode, audioBySceneId, repoRoot });
  const sceneMedia = timeline.scenes.map((scene, index) => ({
    sceneId: scene.sceneId,
    imagePath: visuals[index].absolutePath,
    imageSha256: visuals[index].sha256,
    shotMedia: visuals[index].shotMedia,
    audioPath: audio[index].absolutePath,
    audioSha256: audio[index].sha256,
  }));
  const destination = resolveOutputPath({ outputPath, repoRoot, project, episode });
  mkdirSync(path.dirname(destination), { recursive: true });
  const temporaryPath = path.join(path.dirname(destination), `.${path.basename(destination, '.mp4')}.${process.pid}.${randomUUID()}.partial.mp4`);

  try {
    await render({
      project, episode, timeline, sceneMedia, outputLocation: temporaryPath, mode,
      outputProps: {
        width: project.defaults.width,
        height: project.defaults.height,
        fps: timeline.fps,
        durationInFrames: timeline.totalFrames,
      },
    });
    if (!existsSync(temporaryPath) || !lstatSync(temporaryPath).isFile() || statSync(temporaryPath).size === 0) {
      throw fail('RENDER_OUTPUT_MISSING', 'Renderer completed without producing a non-empty MP4 file.');
    }
    renameSync(temporaryPath, destination);
    const bytes = readFileSync(destination);
    return {
      outputPath: destination,
      durationMs: timeline.durationMs,
      width: project.defaults.width,
      height: project.defaults.height,
      sha256: hashBytes(bytes),
    };
  } catch (error) {
    try { rmSync(temporaryPath, { force: true }); } catch {}
    if (error instanceof CliError) throw error;
    throw fail('RENDER_FAILED', `Video renderer failed: ${error.message}`, error);
  }
}
