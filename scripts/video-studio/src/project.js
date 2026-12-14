import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { CliError } from './errors.js';
import { resolveRepoPath } from './paths.js';

const REQUIRED_PROJECT_FIELDS = ['id', 'title', 'sourceRoot', 'episodes', 'defaults'];

export function loadProject(projectDir) {
  const projectPath = path.join(projectDir, 'project.json');
  let contents;
  try {
    contents = readFileSync(projectPath, 'utf8');
  } catch (cause) {
    throw new CliError(`Cannot read project configuration: ${projectPath}`, {
      code: 'PROJECT_CONFIG_READ_FAILED',
      exitCode: 2,
      cause,
    });
  }

  try {
    return JSON.parse(contents);
  } catch (cause) {
    throw new CliError(`Project configuration is not valid JSON: ${projectPath}`, {
      code: 'PROJECT_CONFIG_INVALID_JSON',
      exitCode: 2,
      cause,
    });
  }
}

function diagnostic(code, field, message) {
  return { code, field, message };
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateProject(project, { repoRoot } = {}) {
  const diagnostics = [];
  if (!isRecord(project)) {
    return [diagnostic('INVALID_PROJECT', 'project', 'Project must be a JSON object.')];
  }

  for (const field of REQUIRED_PROJECT_FIELDS) {
    if (!(field in project)) diagnostics.push(diagnostic('REQUIRED_FIELD_MISSING', field, `Required field "${field}" is missing.`));
  }

  if (project.schemaVersion !== 1) {
    diagnostics.push(diagnostic('UNSUPPORTED_SCHEMA_VERSION', 'schemaVersion', 'Only schemaVersion 1 is supported.'));
  }
  for (const field of ['id', 'title', 'sourceRoot']) {
    if (typeof project[field] !== 'string' || project[field].trim() === '') {
      diagnostics.push(diagnostic('INVALID_FIELD', field, `Field "${field}" must be a non-empty string.`));
    }
  }

  if (typeof project.id === 'string' && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(project.id)) {
    diagnostics.push(diagnostic('INVALID_FIELD', 'id', 'Project id must contain lowercase letters, numbers, and hyphens.'));
  }

  let sourceRootPath;
  if (typeof project.sourceRoot === 'string' && project.sourceRoot.trim() !== '' && repoRoot) {
    try {
      sourceRootPath = resolveRepoPath(repoRoot, project.sourceRoot);
      if (!statSync(sourceRootPath).isDirectory()) {
        diagnostics.push(diagnostic('INVALID_SOURCE_ROOT', 'sourceRoot', 'Source root must point to a repository directory.'));
      }
    } catch (error) {
      diagnostics.push(diagnostic(error.code ?? 'INVALID_SOURCE_ROOT', 'sourceRoot', error.message));
    }
  }

  if (!Array.isArray(project.episodes) || project.episodes.length === 0) {
    diagnostics.push(diagnostic('INVALID_FIELD', 'episodes', 'At least one episode is required.'));
  } else {
    const seenEpisodeIds = new Set();
    project.episodes.forEach((episode, index) => {
      const prefix = `episodes[${index}]`;
      if (!isRecord(episode)) {
        diagnostics.push(diagnostic('INVALID_EPISODE', prefix, 'Episode must be a JSON object.'));
        return;
      }
      for (const field of ['id', 'title']) {
        if (typeof episode[field] !== 'string' || episode[field].trim() === '') {
          diagnostics.push(diagnostic('INVALID_FIELD', `${prefix}.${field}`, `Field "${prefix}.${field}" must be a non-empty string.`));
        }
      }
      if (typeof episode.id === 'string') {
        if (seenEpisodeIds.has(episode.id)) {
          diagnostics.push(diagnostic('DUPLICATE_EPISODE_ID', `${prefix}.id`, `Episode id "${episode.id}" is duplicated.`));
        }
        seenEpisodeIds.add(episode.id);
      }
      if (!Array.isArray(episode.sourcePaths) || episode.sourcePaths.length === 0) {
        diagnostics.push(diagnostic('INVALID_FIELD', `${prefix}.sourcePaths`, 'Each episode needs at least one source path.'));
      } else if (repoRoot && sourceRootPath) {
        episode.sourcePaths.forEach((sourcePath, sourceIndex) => {
          const field = `${prefix}.sourcePaths[${sourceIndex}]`;
          if (typeof sourcePath !== 'string' || sourcePath.trim() === '') {
            diagnostics.push(diagnostic('INVALID_FIELD', field, 'Source path must be a non-empty repository-relative path.'));
            return;
          }
          try {
            const resolved = resolveRepoPath(repoRoot, `${project.sourceRoot}/${sourcePath}`);
            if (!statSync(resolved).isFile()) diagnostics.push(diagnostic('SOURCE_NOT_FILE', field, 'Source path must point to a file.'));
          } catch (error) {
            diagnostics.push(diagnostic(error.code ?? 'SOURCE_NOT_FOUND', field, error.message));
          }
        });
      }
    });
  }

  if (!isRecord(project.defaults)) {
    diagnostics.push(diagnostic('INVALID_FIELD', 'defaults', 'Defaults must be a JSON object.'));
  } else {
    for (const field of ['width', 'height', 'targetDurationMs']) {
      if (!Number.isInteger(project.defaults[field]) || project.defaults[field] <= 0) {
        diagnostics.push(diagnostic('INVALID_FIELD', `defaults.${field}`, `Field "defaults.${field}" must be a positive integer.`));
      }
    }
  }

  return diagnostics;
}
