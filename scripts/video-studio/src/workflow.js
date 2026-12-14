import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { assertApprovalCurrent, approvalDigest, createApprovalRecord } from './approval.js';
import { CliError } from './errors.js';
import { resolveRepoPath } from './paths.js';
import { inspectRender as inspectRenderDefault } from './render/qc.js';
import { renderEpisode } from './render/renderer.js';
import { renderWithRemotion } from './render/remotion-renderer.js';
import { resolveEpisodeVisuals } from './render/renderer.js';
import { createLocalTtsProvider } from './tts/local-provider.js';

const SHA256_PATTERN = /^[a-f\d]{64}$/i;
const DEFAULT_VOICE = Object.freeze({ speakerId: 0, speed: 1 });
const RENDER_CONTEXT = Object.freeze({ renderer: 'remotion', profile: 'h264-aac-yuv420p-motion-v3' });

function fail(code, message, cause) {
  return new CliError(message, { code, exitCode: 1, cause });
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(stableValue(value))).digest('hex');
}

function hashFile(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function cacheRoot(repoRoot, project, episode) {
  return resolveRepoPath(repoRoot, `.cache/video-studio/${project.id}/${episode.id}`);
}

function cacheRelative(project, episode, fileName) {
  return `.cache/video-studio/${project.id}/${episode.id}/${fileName}`;
}

function atomicWriteJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.partial`;
  try {
    writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
    renameSync(temporaryPath, filePath);
  } finally {
    try { rmSync(temporaryPath, { force: true }); } catch {}
  }
}

function readJsonIfPresent(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function sourcePathsFor(project, episode) {
  const configured = project.episodes.find((item) => item.id === episode.id)?.sourcePaths ?? [];
  return [...new Set([
    ...configured,
    ...(episode.scenes ?? []).flatMap((scene) => (scene.sourceRefs ?? []).map(({ path: sourcePath }) => sourcePath)),
    ...episode.scenes.flatMap(scene => (scene.visual.shots ?? []).filter(shot => shot.gif).map(shot => shot.gif.path)),
  ])].sort();
}

export function currentSourceHashes({ repoRoot, project, episode }) {
  const hashes = {};
  for (const sourcePath of sourcePathsFor(project, episode)) {
    const repoRelativePath = path.posix.join(project.sourceRoot, sourcePath);
    const absolutePath = resolveRepoPath(repoRoot, repoRelativePath);
    try {
      hashes[sourcePath] = hashFile(absolutePath);
    } catch (cause) {
      throw fail('SOURCE_READ_FAILED', `Cannot hash episode source ${repoRelativePath}.`, cause);
    }
  }
  return hashes;
}

function voiceFor(project, scene) {
  return scene.voice ?? project.defaults.ttsVoice ?? project.defaults.voice ?? DEFAULT_VOICE;
}

export function narrationSpec(project, episode, scene) {
  const text = scene.narrationText.trim();
  const voice = voiceFor(project, scene);
  const inputDigest = digest({ narrationText: text, voice });
  const base = cacheRelative(project, episode, `audio/${scene.id}-${inputDigest}`);
  return { text, voice, inputDigest, relativePath: base + '.wav', metadataPath: base + '.json' };
}

function validateTtsResult(result, expectedPath, sceneId) {
  if (!result || typeof result.outputPath !== 'string' || realpathSync(result.outputPath) !== realpathSync(expectedPath)) {
    throw fail('TTS_OUTPUT_INVALID', `TTS provider returned an unexpected output path for scene ${sceneId}: expected ${expectedPath}, received ${result?.outputPath ?? "(missing)"}.`);
  }
  if (!SHA256_PATTERN.test(result.sha256 ?? '') || !Number.isFinite(result.durationMs) || result.durationMs <= 0) {
    throw fail('TTS_RESULT_INVALID', `TTS provider returned invalid media metadata for scene ${sceneId}.`);
  }
  const bytes = readFileSync(expectedPath);
  const actualHash = createHash('sha256').update(bytes).digest('hex');
  if (actualHash !== result.sha256.toLowerCase() || bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    throw fail('TTS_RESULT_INVALID', `TTS provider output for scene ${sceneId} is not the reported WAV file.`);
  }
  return { ...result, outputPath: expectedPath, sha256: actualHash };
}

function readCachedAudio({ repoRoot, relativePath, metadataPath, key }) {
  const metadata = readJsonIfPresent(metadataPath);
  if (!metadata || metadata.schemaVersion !== 1 || metadata.inputDigest !== key || metadata.relativePath !== relativePath) return null;
  let absolutePath;
  try {
    absolutePath = resolveRepoPath(repoRoot, relativePath);
    const bytes = readFileSync(absolutePath);
    const audioHash = createHash('sha256').update(bytes).digest('hex');
    if (audioHash !== metadata.sha256 || bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') return null;
    return {
      outputPath: absolutePath,
      durationMs: metadata.durationMs,
      sampleRateHz: metadata.sampleRateHz,
      channels: metadata.channels,
      sha256: audioHash,
    };
  } catch {
    return null;
  }
}

export function currentDigest({ project, episode, assets, sourceHashes, audioHashes }) {
  return approvalDigest(project, episode, assets, sourceHashes, audioHashes, RENDER_CONTEXT);
}

function assertCurrentPreview(preview, expectedDigest, previewPath) {
  if (!preview) throw fail('PREVIEW_REQUIRED', 'A QC-passing preview is required before approval or final rendering. Run episode preview and review the resulting video.');
  if (preview.schemaVersion !== 1 || preview.digest !== expectedDigest) {
    throw fail('PREVIEW_STALE', 'The saved preview does not match current source, scene, media, narration, or render inputs. Generate and review a fresh preview.');
  }
  if (!Array.isArray(preview.qc) || preview.qc.length !== 0) {
    throw fail('PREVIEW_QC_FAILED', 'The saved preview did not pass quality checks. Generate a clean preview before continuing.');
  }
  try {
    if (hashFile(previewPath) !== preview.sha256) throw new Error('checksum mismatch');
  } catch (cause) {
    throw fail('PREVIEW_INVALID', 'The saved preview is missing or no longer matches its QC-passing metadata.', cause);
  }
  return preview;
}

/**
 * Create the media workflow around injectable local services. Injection keeps
 * cache, approval, and QC policy independently testable without rendering.
 */
export function createEpisodeWorkflow({
  repoRoot,
  ttsProvider = createLocalTtsProvider({ repoRoot }),
  render = renderWithRemotion,
  inspectRender = inspectRenderDefault,
  now = () => new Date().toISOString(),
} = {}) {
  if (typeof repoRoot !== 'string' || repoRoot.trim() === '') throw fail('REPO_ROOT_REQUIRED', 'Repository root is required for episode workflows.');
  repoRoot = realpathSync(repoRoot);

  async function prepare({ project, episode, assets }) {
    // Fail on planned/missing/stale PNGs before producing audio or render files.
    resolveEpisodeVisuals({ project, episode, assets, repoRoot });
    const sourceHashes = currentSourceHashes({ repoRoot, project, episode });
    const audioBySceneId = {};
    const audioHashes = {};
    for (const scene of episode.scenes) {
      const { text, voice, inputDigest, relativePath, metadataPath: sidecar } = narrationSpec(project, episode, scene);
      const absolutePath = resolveRepoPath(repoRoot, relativePath);
      const metadataPath = resolveRepoPath(repoRoot, sidecar);
      mkdirSync(path.dirname(absolutePath), { recursive: true });

      let audio = readCachedAudio({ repoRoot, relativePath, metadataPath, key: inputDigest });
      if (!audio) {
        try {
          const result = await ttsProvider.synthesize({ text, outputPath: relativePath, voice });
          audio = validateTtsResult(result, absolutePath, scene.id);
          atomicWriteJson(metadataPath, {
            schemaVersion: 1,
            inputDigest,
            relativePath,
            sha256: audio.sha256,
            durationMs: audio.durationMs,
            sampleRateHz: audio.sampleRateHz,
            channels: audio.channels,
          });
        } catch (error) {
          if (error instanceof CliError) throw error;
          throw fail('TTS_SYNTHESIS_FAILED', `Local narration failed for scene ${scene.id}: ${error.message}`, error);
        }
      }
      audioBySceneId[scene.id] = audio;
      audioHashes[scene.id] = audio.sha256;
    }
    return { sourceHashes, audioHashes, audioBySceneId, digest: currentDigest({ project, episode, assets, sourceHashes, audioHashes }) };
  }

  async function renderAndCheck({ project, episode, assets, audioBySceneId, mode, destination }) {
    const rendered = await renderEpisode({
      project,
      episode,
      assets,
      audioBySceneId,
      outputPath: destination,
      mode,
      repoRoot,
      render,
    });
    const diagnostics = inspectRender({ outputPath: rendered.outputPath, project, episode, assets, mode });
    return { rendered, diagnostics };
  }

  async function previewEpisode({ project, episode, assets }) {
    const root = cacheRoot(repoRoot, project, episode);
    const previewPath = path.join(root, 'preview.mp4');
    const metadataPath = path.join(root, 'preview.json');
    const approvalPath = path.join(root, 'approval.json');
    const prepared = await prepare({ project, episode, assets });
    mkdirSync(root, { recursive: true });
    const previous = readJsonIfPresent(metadataPath);
    if (previous && previous.digest !== prepared.digest) rmSync(approvalPath, { force: true });

    try {
      const { rendered, diagnostics } = await renderAndCheck({
        project, episode, assets, audioBySceneId: prepared.audioBySceneId, mode: 'preview', destination: previewPath,
      });
      if (diagnostics.length > 0) throw fail('PREVIEW_QC_FAILED', `Preview failed QC (${diagnostics.map(({ code }) => code).join(', ')}); no preview metadata was registered.`);
      const record = {
        schemaVersion: 1,
        kind: 'preview',
        digest: prepared.digest,
        relativePath: cacheRelative(project, episode, 'preview.mp4'),
        sha256: rendered.sha256,
        durationMs: rendered.durationMs,
        width: rendered.width,
        height: rendered.height,
        qc: [],
        renderedAt: now(),
      };
      atomicWriteJson(metadataPath, record);
      return record;
    } catch (error) {
      rmSync(metadataPath, { force: true });
      rmSync(approvalPath, { force: true });
      rmSync(previewPath, { force: true });
      throw error;
    }
  }

  async function approveEpisode({ project, episode, assets, reviewer }) {
    const root = cacheRoot(repoRoot, project, episode);
    const previewPath = path.join(root, 'preview.mp4');
    const preview = readJsonIfPresent(path.join(root, 'preview.json'));
    // A missing preview is a workflow-state error, not a reason to generate
    // narration as a side effect of an approval attempt.
    if (!preview) assertCurrentPreview(preview, null, previewPath);
    const prepared = await prepare({ project, episode, assets });
    assertCurrentPreview(preview, prepared.digest, previewPath);
    const record = createApprovalRecord({ digest: prepared.digest, ...(reviewer === undefined ? {} : { reviewer }), approvedAt: now() });
    atomicWriteJson(path.join(root, 'approval.json'), record);
    return record;
  }

  async function renderFinalEpisode({ project, episode, assets }) {
    const root = cacheRoot(repoRoot, project, episode);
    const previewPath = path.join(root, 'preview.mp4');
    const preview = readJsonIfPresent(path.join(root, 'preview.json'));
    const approvalPath = path.join(root, 'approval.json');
    const approval = readJsonIfPresent(approvalPath);
    const finalPath = path.join(root, 'final.mp4');
    const finalMetadataPath = path.join(root, 'final.json');
    // Reject an incomplete workflow before TTS writes anything into the cache.
    if (!preview) assertCurrentPreview(preview, null, previewPath);
    const prepared = await prepare({ project, episode, assets });
    assertCurrentPreview(preview, prepared.digest, previewPath);
    assertApprovalCurrent(approval, prepared.digest);

    rmSync(finalMetadataPath, { force: true });
    rmSync(finalPath, { force: true });
    try {
      const { rendered, diagnostics } = await renderAndCheck({
        project, episode, assets, audioBySceneId: prepared.audioBySceneId, mode: 'final', destination: finalPath,
      });
      if (diagnostics.length > 0) throw fail('FINAL_QC_FAILED', `Final render failed QC (${diagnostics.map(({ code }) => code).join(', ')}); no final artifact was registered.`);
      const record = {
        schemaVersion: 1,
        kind: 'final',
        digest: prepared.digest,
        approvedAt: approval.approvedAt,
        relativePath: cacheRelative(project, episode, 'final.mp4'),
        sha256: rendered.sha256,
        durationMs: rendered.durationMs,
        width: rendered.width,
        height: rendered.height,
        qc: [],
        renderedAt: now(),
      };
      atomicWriteJson(finalMetadataPath, record);
      return record;
    } catch (error) {
      rmSync(finalMetadataPath, { force: true });
      rmSync(finalPath, { force: true });
      throw error;
    }
  }

  return Object.freeze({ previewEpisode, approveEpisode, renderFinalEpisode });
}
