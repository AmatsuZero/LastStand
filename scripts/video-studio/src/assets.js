import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { CliError } from './errors.js';
import { resolveRepoPath } from './paths.js';

const SHA256_PATTERN = /^[a-f\d]{64}$/i;
const ASSET_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ASSET_FIELDS = [
  'key',
  'kind',
  'status',
  'relativePath',
  'driveFileId',
  'mimeType',
  'sizeBytes',
  'sha256',
  'episodeId',
  'slideIndex',
  'pptxSha256',
];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function diagnostic(code, field, message) {
  return { code, field, message };
}

function isSha256(value) {
  return typeof value === 'string' && SHA256_PATTERN.test(value);
}

export function hashFile(filePath) {
  return {
    algorithm: 'sha256',
    value: createHash('sha256').update(readFileSync(filePath)).digest('hex'),
  };
}

export function loadAssetManifest(projectDir) {
  const manifestPath = path.join(projectDir, 'assets.json');
  let contents;
  try {
    contents = readFileSync(manifestPath, 'utf8');
  } catch (cause) {
    throw new CliError(`Cannot read asset manifest: ${manifestPath}`, {
      code: 'ASSET_MANIFEST_READ_FAILED',
      exitCode: 2,
      cause,
    });
  }

  try {
    return JSON.parse(contents);
  } catch (cause) {
    throw new CliError(`Asset manifest is not valid JSON: ${manifestPath}`, {
      code: 'ASSET_MANIFEST_INVALID_JSON',
      exitCode: 2,
      cause,
    });
  }
}

function resolveAssetPath(project, asset, field, repoRoot, diagnostics) {
  const pathField = `${field}.relativePath`;
  const relativePath = asset.relativePath;
  const episodeId = asset.episodeId;
  const allowedPrefix = `.cache/video-studio/${project?.id}/${episodeId}/`;
  if (
    typeof relativePath !== 'string'
    || relativePath.length === 0
    || path.posix.isAbsolute(relativePath)
    || path.win32.isAbsolute(relativePath)
    || relativePath.includes('\\')
    || !relativePath.startsWith(allowedPrefix)
    || relativePath.slice(allowedPrefix.length).length === 0
    || path.posix.normalize(relativePath) !== relativePath
  ) {
    diagnostics.push(diagnostic('ASSET_PATH_OUTSIDE_REPO', pathField, 'Asset paths must stay under .cache/video-studio/<project>/<episode>/.'));
    return null;
  }

  let absolutePath;
  try {
    absolutePath = resolveRepoPath(repoRoot, relativePath);
    const episodeRoot = resolveRepoPath(repoRoot, allowedPrefix.slice(0, -1));
    let existingPath = absolutePath;
    while (true) {
      try {
        const actualPath = realpathSync(existingPath);
        let actualEpisodeRoot;
        try {
          actualEpisodeRoot = realpathSync(episodeRoot);
        } catch (error) {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        }
        if (actualEpisodeRoot) {
          const relative = path.relative(actualEpisodeRoot, actualPath);
          if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
            diagnostics.push(diagnostic('ASSET_PATH_OUTSIDE_REPO', pathField, 'Asset path resolves outside its episode cache directory.'));
            return null;
          }
        }
        break;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        const parent = path.dirname(existingPath);
        if (parent === existingPath) throw error;
        existingPath = parent;
      }
    }
  } catch (error) {
    const code = error.code === 'PATH_OUTSIDE_REPO' ? 'ASSET_PATH_OUTSIDE_REPO' : 'ASSET_PATH_INVALID';
    diagnostics.push(diagnostic(code, pathField, error.message));
    return null;
  }
  return absolutePath;
}

function validateReadyAsset(asset, field, absolutePath, diagnostics, allowMissingLocal) {
  const pathField = `${field}.relativePath`;
  if (!absolutePath) return;
  let actualStat;
  try {
    actualStat = statSync(absolutePath);
    if (!actualStat.isFile()) {
      diagnostics.push(diagnostic('ASSET_FILE_NOT_FOUND', pathField, 'Ready asset path must point to a file.'));
      return;
    }
  } catch (error) {
    if (allowMissingLocal && asset.status === 'local' && error.code === 'ENOENT') return;
    diagnostics.push(diagnostic('ASSET_FILE_NOT_FOUND', pathField, 'Ready asset file does not exist.'));
    return;
  }

  if (actualStat.size !== asset.sizeBytes) {
    diagnostics.push(diagnostic('ASSET_SIZE_MISMATCH', `${field}.sizeBytes`, 'Recorded asset size does not match the local file.'));
  }
  try {
    if (hashFile(absolutePath).value !== asset.sha256.toLowerCase()) {
      diagnostics.push(diagnostic('ASSET_HASH_MISMATCH', `${field}.sha256`, 'Recorded SHA-256 does not match the local file.'));
    }
  } catch {
    diagnostics.push(diagnostic('ASSET_FILE_READ_FAILED', pathField, 'Ready asset file could not be read.'));
  }
}

function validateAssetSceneLinks(assetsByKey, episodes, diagnostics) {
  if (!Array.isArray(episodes)) return;

  for (const episode of episodes) {
    if (!isRecord(episode) || !Array.isArray(episode.scenes)) continue;
    for (const [sceneIndex, scene] of episode.scenes.entries()) {
      if (!isRecord(scene) || !isRecord(scene.visual) || typeof scene.visual.assetKey !== 'string') continue;
      const field = `${episode.id}/${scene.id ?? `scenes[${sceneIndex}]`}.visual`;
      const asset = assetsByKey.get(scene.visual.assetKey);
      if (!asset) continue;

      if (asset.episodeId !== episode.id) {
        diagnostics.push(diagnostic('ASSET_EPISODE_MISMATCH', `${field}.assetKey`, 'Asset belongs to a different episode.'));
      }
      if (asset.slideIndex !== scene.visual.slideIndex) {
        diagnostics.push(diagnostic('ASSET_SLIDE_MISMATCH', `${field}.slideIndex`, 'Asset slide index does not match the scene.'));
      }
      if (asset.status !== scene.visual.status) {
        diagnostics.push(diagnostic('ASSET_STATUS_MISMATCH', `${field}.status`, 'Asset status does not match the scene.'));
      }
      if (['local', 'ready'].includes(scene.visual.status)) {
        if (asset.pptxSha256 !== scene.visual.pptxSha256) {
          diagnostics.push(diagnostic('PPTX_REVISION_MISMATCH', `${field}.pptxSha256`, 'Scene and asset refer to different PPTX revisions.'));
        }
        if (asset.sha256 !== scene.visual.exportSha256) {
          diagnostics.push(diagnostic('STALE_PNG_EXPORT', `${field}.exportSha256`, 'Scene PNG hash does not match the asset manifest.'));
        }
      }
    }
  }
}

export function validateAssets(project, manifest, { repoRoot, episodes, allowMissingLocal = false } = {}) {
  const diagnostics = [];
  if (!isRecord(manifest)) {
    return [diagnostic('INVALID_ASSET_MANIFEST', 'assets', 'Asset manifest must be a JSON object.')];
  }

  if (manifest.schemaVersion !== 1) {
    diagnostics.push(diagnostic('UNSUPPORTED_SCHEMA_VERSION', 'assets.schemaVersion', 'Only asset schemaVersion 1 is supported.'));
  }
  if (manifest.projectId !== project?.id) {
    diagnostics.push(diagnostic('ASSET_PROJECT_MISMATCH', 'assets.projectId', 'Asset manifest projectId must match the project.'));
  }
  if (!Array.isArray(manifest.assets)) {
    diagnostics.push(diagnostic('INVALID_ASSETS', 'assets.assets', 'Asset manifest assets must be an array.'));
    return diagnostics;
  }

  const projectEpisodes = new Set(Array.isArray(project?.episodes) ? project.episodes.filter(isRecord).map(({ id }) => id) : []);
  const seenKeys = new Set();
  const assetsByKey = new Map();

  for (const [index, asset] of manifest.assets.entries()) {
    const field = `assets[${index}]`;
    if (!isRecord(asset)) {
      diagnostics.push(diagnostic('INVALID_ASSET', field, 'Asset entry must be a JSON object.'));
      continue;
    }
    for (const name of ASSET_FIELDS) {
      if (!(name in asset)) diagnostics.push(diagnostic('ASSET_FIELD_REQUIRED', `${field}.${name}`, `Required asset field "${name}" is missing.`));
    }

    if (typeof asset.key !== 'string' || !ASSET_KEY_PATTERN.test(asset.key)) {
      diagnostics.push(diagnostic('INVALID_ASSET_KEY', `${field}.key`, 'Asset key must contain lowercase letters, numbers, and hyphens.'));
    } else {
      if (seenKeys.has(asset.key)) diagnostics.push(diagnostic('DUPLICATE_ASSET_KEY', `${field}.key`, `Asset key "${asset.key}" is duplicated.`));
      seenKeys.add(asset.key);
      assetsByKey.set(asset.key, asset);
    }

    if (!['png', 'pptx', 'audio', 'video', 'image'].includes(asset.kind)) {
      diagnostics.push(diagnostic('INVALID_ASSET_KIND', `${field}.kind`, 'Asset kind must be png, pptx, audio, video, or image.'));
    }
    if (!['planned', 'local', 'ready'].includes(asset.status)) {
      diagnostics.push(diagnostic('INVALID_ASSET_STATUS', `${field}.status`, 'Asset status must be planned, local or ready.'));
    }
    if (typeof asset.episodeId !== 'string' || !projectEpisodes.has(asset.episodeId)) {
      diagnostics.push(diagnostic('UNKNOWN_ASSET_EPISODE', `${field}.episodeId`, 'Asset must reference an episode configured in the project.'));
    }
    if (!Number.isInteger(asset.slideIndex) || asset.slideIndex < 1) {
      diagnostics.push(diagnostic('INVALID_ASSET_SLIDE_INDEX', `${field}.slideIndex`, 'slideIndex must be a positive integer.'));
    }
    let absolutePath = null;
    if (typeof asset.relativePath !== 'string' || asset.relativePath.trim() === '') {
      diagnostics.push(diagnostic('INVALID_ASSET_PATH', `${field}.relativePath`, 'relativePath must be a non-empty repository-relative path.'));
    } else if (repoRoot) {
      absolutePath = resolveAssetPath(project, asset, field, repoRoot, diagnostics);
    }

    if (asset.status === 'planned') {
      for (const name of ['driveFileId', 'mimeType', 'sizeBytes', 'sha256', 'pptxSha256']) {
        if (asset[name] !== null) {
          diagnostics.push(diagnostic('PLANNED_ASSET_HAS_METADATA', `${field}.${name}`, 'Planned assets must not contain fabricated file metadata.'));
        }
      }
    }

    if (asset.status === 'local' || asset.status === 'ready') {
      if (asset.status === 'local' && asset.driveFileId !== null) {
        diagnostics.push(diagnostic('LOCAL_ASSET_DRIVE_ID', `${field}.driveFileId`, 'Local assets must have a null Drive ID.'));
      }
      if (asset.status === 'ready' && (typeof asset.driveFileId !== 'string' || asset.driveFileId.trim() === '')) {
        diagnostics.push(diagnostic('READY_ASSET_FIELD_REQUIRED', `${field}.driveFileId`, 'Ready assets need a Drive file ID.'));
      }
      if (typeof asset.mimeType !== 'string' || asset.mimeType.trim() === '') {
        diagnostics.push(diagnostic('READY_ASSET_FIELD_REQUIRED', `${field}.mimeType`, 'Ready assets need a MIME type.'));
      }
      if (!Number.isInteger(asset.sizeBytes) || asset.sizeBytes < 0) {
        diagnostics.push(diagnostic('READY_ASSET_FIELD_REQUIRED', `${field}.sizeBytes`, 'Ready assets need a non-negative file size.'));
      }
      if (!isSha256(asset.sha256)) {
        diagnostics.push(diagnostic('READY_ASSET_HASH_REQUIRED', `${field}.sha256`, 'Ready assets need a valid SHA-256 hash.'));
      }
      if (!isSha256(asset.pptxSha256)) {
        diagnostics.push(diagnostic('READY_ASSET_HASH_REQUIRED', `${field}.pptxSha256`, 'Ready assets need the PPTX revision SHA-256.'));
      }
      if (absolutePath && isSha256(asset.sha256)) {
        validateReadyAsset(asset, field, absolutePath, diagnostics, allowMissingLocal);
      }
    }
  }

  validateAssetSceneLinks(assetsByKey, episodes, diagnostics);
  return diagnostics;
}
