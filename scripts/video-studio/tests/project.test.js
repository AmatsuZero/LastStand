import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectApi = await import('../src/project.js').catch((error) => ({ importError: error }));
const pathsApi = await import('../src/paths.js').catch((error) => ({ importError: error }));
const repoRoot = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));

const validProject = {
  schemaVersion: 1,
  id: 'cocostennis',
  title: 'CocosTennis',
  sourceRoot: 'content/posts/CocosTennis',
  episodes: [{ id: 'episode-01', title: '从 0 到球场', sourcePaths: ['part-one/index.md'] }],
  defaults: { width: 1080, height: 1920, targetDurationMs: 300000 },
};

function withTempDir(run) {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'video-studio-project-'));
  try {
    return run(tempDir);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

test('loads and validates a versioned project with repository-contained source files', () => {
  assert.equal(typeof projectApi.loadProject, 'function', projectApi.importError?.message);
  assert.equal(typeof projectApi.validateProject, 'function', projectApi.importError?.message);
  const { loadProject, validateProject } = projectApi;
  const projectDir = path.join(repoRoot, 'video-projects/cocostennis');
  const project = loadProject(projectDir);
  const diagnostics = validateProject(project, { repoRoot });

  assert.equal(project.id, 'cocostennis');
  assert.deepEqual(diagnostics, []);
});

test('reports missing project fields with stable field locations', () => {
  assert.equal(typeof projectApi.validateProject, 'function', projectApi.importError?.message);
  const diagnostics = projectApi.validateProject({ ...validProject, title: undefined, episodes: [] }, { repoRoot });

  assert.ok(diagnostics.some(({ field }) => field === 'title'));
  assert.ok(diagnostics.some(({ field }) => field === 'episodes'));
});

test('rejects unsupported schema versions', () => {
  assert.equal(typeof projectApi.validateProject, 'function', projectApi.importError?.message);
  const diagnostics = projectApi.validateProject({ ...validProject, schemaVersion: 2 }, { repoRoot });

  assert.ok(diagnostics.some(({ field, code }) => field === 'schemaVersion' && code === 'UNSUPPORTED_SCHEMA_VERSION'));
});

test('rejects absolute and parent-traversing project paths', () => {
  assert.equal(typeof pathsApi.resolveRepoPath, 'function', pathsApi.importError?.message);
  const { resolveRepoPath } = pathsApi;
  assert.throws(() => resolveRepoPath(repoRoot, path.join(os.tmpdir(), 'outside.md')), { code: 'PATH_OUTSIDE_REPO' });
  assert.throws(() => resolveRepoPath(repoRoot, '../outside.md'), { code: 'PATH_OUTSIDE_REPO' });
});

test('rejects symlinks whose target escapes the repository', () => {
  assert.equal(typeof pathsApi.resolveRepoPath, 'function', pathsApi.importError?.message);
  withTempDir((tempDir) => {
    const inside = path.join(tempDir, 'inside');
    const outside = path.join(tempDir, 'outside');
    mkdirSync(inside);
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'article.md'), 'outside');
    symlinkSync(outside, path.join(inside, 'external'), 'dir');

    assert.throws(() => pathsApi.resolveRepoPath(inside, 'external/article.md'), { code: 'PATH_OUTSIDE_REPO' });
  });
});

test('CLI validates the configured CocosTennis project', () => {
  const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [cliPath, 'project', 'validate', 'cocostennis'], { cwd: path.dirname(path.dirname(cliPath)), encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Project cocostennis is valid/);
});
