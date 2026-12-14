import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { CliError } from './errors.js';
import { hashFile } from './assets.js';
import { resolveRepoPath } from './paths.js';
import { sceneMotion } from './render/timeline.js';
import { resolveShotMedia } from './render/shot-media.js';

const SHA256_PATTERN = /^[a-f\d]{64}$/i;
const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function diagnostic(code, field, message) {
  return { code, field, message };
}

function readJson(filePath, noun) {
  let contents;
  try {
    contents = readFileSync(filePath, 'utf8');
  } catch (cause) {
    throw new CliError(`Cannot read ${noun}: ${filePath}`, {
      code: 'EPISODE_READ_FAILED',
      exitCode: 2,
      cause,
    });
  }
  try {
    return JSON.parse(contents);
  } catch (cause) {
    throw new CliError(`${noun} is not valid JSON: ${filePath}`, {
      code: 'EPISODE_INVALID_JSON',
      exitCode: 2,
      cause,
    });
  }
}

export function loadEpisode(projectDir, episodeId) {
  if (typeof episodeId !== 'string' || !ID_PATTERN.test(episodeId)) {
    throw new CliError(`Invalid episode id: ${episodeId}`, { code: 'INVALID_EPISODE_ID', exitCode: 2 });
  }
  return readJson(path.join(projectDir, 'episodes', `${episodeId}.json`), 'Episode manifest');
}

function parseArticle(contents) {
  const normalized = contents.replace(/\r\n?/g, '\n');
  const frontMatter = normalized.match(/^\s*(\+\+\+|---)\s*\n([\s\S]*?)\n\1\s*(?:\n|$)/);
  const titleLine = frontMatter?.[2].split('\n').find((line) => /^\s*title\s*[:=]\s*/.test(line));
  let title = null;
  if (titleLine) {
    const value = titleLine.replace(/^\s*title\s*[:=]\s*/, '').trim();
    const quoted = value.match(/^(?:"([\s\S]*)"|'([\s\S]*)')$/);
    title = quoted ? quoted[1] ?? quoted[2] : value;
  }

  const body = frontMatter ? normalized.slice(frontMatter[0].length) : normalized;
  const lines = body.split('\n');
  const headings = [];
  let fence = null;

  for (const [lineIndex, line] of lines.entries()) {
    const fenceLine = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (fenceLine && fenceLine[1][0] === fence.character && fenceLine[1].length >= fence.length) {
        fence = null;
      }
      continue;
    }
    if (fenceLine) {
      fence = { character: fenceLine[1][0], length: fenceLine[1].length };
      continue;
    }

    const heading = line.match(/^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/);
    if (heading) headings.push({ level: heading[1].length, text: heading[2].trim(), lineIndex });
  }

  const sections = headings.map((heading, index) => {
    const nextSection = headings.slice(index + 1).find(({ level }) => level <= heading.level);
    return {
      heading: heading.text,
      content: lines.slice(heading.lineIndex + 1, nextSection?.lineIndex ?? lines.length).join('\n'),
    };
  });

  return { body, title, sections };
}

function isSafeSourcePath(relativePath) {
  return typeof relativePath === 'string'
    && relativePath.length > 0
    && !path.posix.isAbsolute(relativePath)
    && !path.win32.isAbsolute(relativePath)
    && !relativePath.includes('\\')
    && path.posix.normalize(relativePath) === relativePath
    && relativePath.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function findSourceSection(article, expected) {
  const matchingSections = article.sections.filter(({ heading }) => heading === expected);
  if (matchingSections.length > 0) {
    return { found: true, content: matchingSections.map(({ content }) => content).join('\n') };
  }
  if (article.sections.length === 0 && article.title === expected) {
    return { found: true, content: article.body };
  }
  return { found: false, content: '' };
}

function validateSourceReference(project, episode, sourceRef, field, repoRoot, diagnostics) {
  if (!isRecord(sourceRef)) {
    diagnostics.push(diagnostic('INVALID_SOURCE_REFERENCE', field, 'Source reference must be a JSON object.'));
    return;
  }
  for (const name of ['path', 'heading', 'claimText']) {
    if (typeof sourceRef[name] !== 'string' || sourceRef[name].trim() === '') {
      diagnostics.push(diagnostic('SOURCE_REFERENCE_FIELD_REQUIRED', `${field}.${name}`, `Source reference ${name} must be non-empty text.`));
    }
  }
  if (typeof sourceRef.sourceSha256 !== 'string' || !SHA256_PATTERN.test(sourceRef.sourceSha256)) {
    diagnostics.push(diagnostic('SOURCE_HASH_REQUIRED', `${field}.sourceSha256`, 'Source reference needs a valid SHA-256 hash.'));
  }
  if (typeof sourceRef.path !== 'string' || sourceRef.path.trim() === '') return;
  if (!isSafeSourcePath(sourceRef.path)) {
    diagnostics.push(diagnostic('SOURCE_PATH_OUTSIDE_REPO', `${field}.path`, 'Source path must be a normalized repository-relative path.'));
    return;
  }

  const configuredEpisode = Array.isArray(project?.episodes)
    ? project.episodes.find((candidate) => isRecord(candidate) && candidate.id === episode.id)
    : null;
  if (!Array.isArray(configuredEpisode?.sourcePaths) || !configuredEpisode.sourcePaths.includes(sourceRef.path)) {
    diagnostics.push(diagnostic('SOURCE_NOT_IN_EPISODE', `${field}.path`, 'Source path is not listed for this episode in project.json.'));
    return;
  }

  let sourceFile;
  try {
    sourceFile = resolveRepoPath(repoRoot, `${project.sourceRoot}/${sourceRef.path}`);
  } catch (error) {
    const code = error.code === 'PATH_OUTSIDE_REPO' ? 'SOURCE_PATH_OUTSIDE_REPO' : 'SOURCE_NOT_FOUND';
    diagnostics.push(diagnostic(code, `${field}.path`, error.message));
    return;
  }

  let sourceStat;
  try {
    sourceStat = statSync(sourceFile);
    if (!sourceStat.isFile()) {
      diagnostics.push(diagnostic('SOURCE_NOT_FOUND', `${field}.path`, 'Source path must point to a file.'));
      return;
    }
  } catch {
    diagnostics.push(diagnostic('SOURCE_NOT_FOUND', `${field}.path`, 'Source article does not exist.'));
    return;
  }

  let contents;
  try {
    contents = readFileSync(sourceFile, 'utf8');
  } catch {
    diagnostics.push(diagnostic('SOURCE_READ_FAILED', `${field}.path`, 'Source article could not be read.'));
    return;
  }

  const article = parseArticle(contents);
  const sourceSection = typeof sourceRef.heading === 'string' && sourceRef.heading.trim()
    ? findSourceSection(article, sourceRef.heading)
    : { found: false, content: '' };
  if (typeof sourceRef.heading === 'string' && sourceRef.heading.trim() && !sourceSection.found) {
    diagnostics.push(diagnostic('SOURCE_HEADING_NOT_FOUND', `${field}.heading`, `Source heading "${sourceRef.heading}" does not exist.`));
  }
  if (typeof sourceRef.claimText === 'string' && sourceRef.claimText.trim()) {
    const claimText = sourceRef.claimText.replace(/\r\n?/g, '\n');
    if (!article.body.includes(claimText)) {
      diagnostics.push(diagnostic('SOURCE_CLAIM_NOT_FOUND', `${field}.claimText`, 'Source excerpt must appear verbatim in the article.'));
    } else if (sourceSection.found && !sourceSection.content.includes(claimText)) {
      diagnostics.push(diagnostic('SOURCE_CLAIM_OUTSIDE_HEADING', `${field}.claimText`, 'Source excerpt must appear within its referenced article section.'));
    }
  }
  if (typeof sourceRef.sourceSha256 === 'string' && SHA256_PATTERN.test(sourceRef.sourceSha256)) {
    if (hashFile(sourceFile).value !== sourceRef.sourceSha256.toLowerCase()) {
      diagnostics.push(diagnostic('SOURCE_CONTENT_CHANGED', `${field}.sourceSha256`, 'Source article content changed; refresh the cited hash and review its excerpts.'));
    }
  }
}

function validateScene(project, episode, scene, index, { repoRoot, assets }, diagnostics) {
  const field = `${project.id}/${episode.id}/scenes[${index}]`;
  if (!isRecord(scene)) {
    diagnostics.push(diagnostic('INVALID_SCENE', field, 'Scene must be a JSON object.'));
    return;
  }

  if (typeof scene.id !== 'string' || !ID_PATTERN.test(scene.id)) {
    diagnostics.push(diagnostic('INVALID_SCENE_ID', `${field}.id`, 'Scene id must contain lowercase letters, numbers, and hyphens.'));
  }
  for (const name of ['purpose', 'screenText', 'narrationText', 'transition']) {
    if (typeof scene[name] !== 'string' || scene[name].trim() === '') {
      const code = name === 'narrationText' ? 'NARRATION_REQUIRED' : 'SCENE_FIELD_REQUIRED';
      diagnostics.push(diagnostic(code, `${field}.${name}`, `${name} must be non-empty text.`));
    }
  }

  if (!Number.isInteger(scene.durationMs) || scene.durationMs <= 0) {
    diagnostics.push(diagnostic('INVALID_DURATION', `${field}.durationMs`, 'Scene duration must be a positive integer in milliseconds.'));
  }

  if (!Array.isArray(scene.captions) || scene.captions.length === 0) {
    diagnostics.push(diagnostic('CAPTIONS_REQUIRED', `${field}.captions`, 'Each scene needs at least one caption.'));
  } else {
    for (const [captionIndex, caption] of scene.captions.entries()) {
      const captionField = `${field}.captions[${captionIndex}]`;
      if (!isRecord(caption) || typeof caption.text !== 'string' || caption.text.trim() === '') {
        diagnostics.push(diagnostic('CAPTION_TEXT_REQUIRED', `${captionField}.text`, 'Caption text must be non-empty.'));
      }
      if (
        !Number.isInteger(caption?.startMs)
        || !Number.isInteger(caption?.endMs)
        || caption.startMs < 0
        || caption.endMs <= caption.startMs
        || !Number.isInteger(scene.durationMs)
        || caption.endMs > scene.durationMs
      ) {
        diagnostics.push(diagnostic('INVALID_CAPTION_TIMING', captionField, 'Caption timing must be positive and stay within the scene duration.'));
      }
    }
  }

  const visual = scene.visual;
  if (!isRecord(visual)) {
    diagnostics.push(diagnostic('INVALID_VISUAL', `${field}.visual`, 'Visual must be a JSON object.'));
    return;
  }
  if (!['slide', 'demo'].includes(visual.type)) {
    diagnostics.push(diagnostic('INVALID_VISUAL_TYPE', `${field}.visual.type`, 'Visual type must be slide or demo.'));
  }
  if (typeof visual.assetKey !== 'string' || !ID_PATTERN.test(visual.assetKey)) {
    diagnostics.push(diagnostic('INVALID_ASSET_KEY', `${field}.visual.assetKey`, 'Visual assetKey must contain lowercase letters, numbers, and hyphens.'));
  } else if (!assets?.assets?.some(({ key }) => key === visual.assetKey)) {
    diagnostics.push(diagnostic('ASSET_KEY_NOT_FOUND', `${field}.visual.assetKey`, `Asset key "${visual.assetKey}" is missing from the asset manifest.`));
  }
  try {
    sceneMotion(scene, project.defaults?.fps ?? 30, field, index);
    resolveShotMedia({ project, episode, scene, repoRoot });
  } catch (error) {
    diagnostics.push(diagnostic(error.code, field, error.message));
  }
  if (!['planned', 'local', 'ready'].includes(visual.status)) {
    diagnostics.push(diagnostic('INVALID_VISUAL_STATUS', `${field}.visual.status`, 'Visual status must be planned, local or ready.'));
  }
  if (visual.type === 'slide' && (!Number.isInteger(visual.slideIndex) || visual.slideIndex < 1)) {
    diagnostics.push(diagnostic('INVALID_SLIDE_INDEX', `${field}.visual.slideIndex`, 'Slide visuals need a positive slideIndex.'));
  }
  if (visual.type === 'demo' && (typeof scene.demonstrationReason !== 'string' || scene.demonstrationReason.trim() === '')) {
    diagnostics.push(diagnostic('DEMONSTRATION_REASON_REQUIRED', `${field}.demonstrationReason`, 'Demonstration scenes must explain what they demonstrate.'));
  }
  if (visual.status === 'ready' || visual.status === 'local') {
    if (!SHA256_PATTERN.test(visual.pptxSha256 ?? '') || !SHA256_PATTERN.test(visual.exportSha256 ?? '')) {
      diagnostics.push(diagnostic('READY_VISUAL_HASH_REQUIRED', `${field}.visual`, 'Ready visuals need PPTX and PNG SHA-256 hashes.'));
    }
    const manifestAsset = assets?.assets?.find(({ key }) => key === visual.assetKey);
    if (
      manifestAsset
      && (manifestAsset.status !== visual.status
        || manifestAsset.pptxSha256 !== visual.pptxSha256
        || manifestAsset.sha256 !== visual.exportSha256)
    ) {
      diagnostics.push(diagnostic('STALE_PNG_EXPORT', `${field}.visual.exportSha256`, 'Ready scene visual does not match a ready asset export.'));
    }
  }

  if (!Array.isArray(scene.sourceRefs)) {
    diagnostics.push(diagnostic('SOURCE_REQUIRED', `${field}.sourceRefs`, 'Scene sourceRefs must be an array.'));
  } else {
    if (visual.type !== 'demo' && scene.sourceRefs.length === 0) {
      diagnostics.push(diagnostic('SOURCE_REQUIRED', `${field}.sourceRefs`, 'Factual scenes need at least one source reference.'));
    }
    for (const [sourceIndex, sourceRef] of scene.sourceRefs.entries()) {
      validateSourceReference(project, episode, sourceRef, `${field}.sourceRefs[${sourceIndex}]`, repoRoot, diagnostics);
    }
  }
}

export function validateEpisode(project, episode, { repoRoot, assets } = {}) {
  const diagnostics = [];
  if (!isRecord(episode)) {
    return [diagnostic('INVALID_EPISODE', 'episode', 'Episode manifest must be a JSON object.')];
  }
  if (episode.schemaVersion !== 1) {
    diagnostics.push(diagnostic('UNSUPPORTED_SCHEMA_VERSION', `${episode.id ?? 'episode'}.schemaVersion`, 'Only episode schemaVersion 1 is supported.'));
  }
  if (typeof episode.id !== 'string' || !ID_PATTERN.test(episode.id)) {
    diagnostics.push(diagnostic('INVALID_EPISODE_ID', 'episode.id', 'Episode id must contain lowercase letters, numbers, and hyphens.'));
  }
  if (typeof episode.title !== 'string' || episode.title.trim() === '') {
    diagnostics.push(diagnostic('EPISODE_TITLE_REQUIRED', `${episode.id ?? 'episode'}.title`, 'Episode title must be non-empty text.'));
  }
  const configuredEpisode = project?.episodes?.find(({ id }) => id === episode.id);
  if (episode.music !== undefined && episode.music !== 'soft-pulse') {
    diagnostics.push(diagnostic('INVALID_MUSIC', `${episode.id}.music`, 'Unknown background music preset.'));
  }
  if (!configuredEpisode) {
    diagnostics.push(diagnostic('EPISODE_NOT_IN_PROJECT', `${episode.id ?? 'episode'}.id`, 'Episode id is not configured in the project.'));
  }
  if (!Array.isArray(episode.scenes) || episode.scenes.length === 0) {
    diagnostics.push(diagnostic('SCENES_REQUIRED', `${episode.id ?? 'episode'}.scenes`, 'Episode must contain at least one scene.'));
    return diagnostics;
  }

  const sceneIds = new Set();
  for (const [index, scene] of episode.scenes.entries()) {
    if (isRecord(scene) && typeof scene.id === 'string' && scene.id.trim()) {
      if (sceneIds.has(scene.id)) {
        diagnostics.push(diagnostic('DUPLICATE_SCENE_ID', `${project?.id ?? 'project'}/${episode.id}/scenes[${index}].id`, `Scene id "${scene.id}" is duplicated.`));
      }
      sceneIds.add(scene.id);
    }
    validateScene(project, episode, scene, index, { repoRoot, assets }, diagnostics);
  }
  return diagnostics;
}
