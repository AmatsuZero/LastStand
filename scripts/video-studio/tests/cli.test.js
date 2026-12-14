import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const errorsPath = fileURLToPath(new URL('../src/errors.js', import.meta.url));

function runNode(args) {
  return spawnSync(process.execPath, args, { encoding: 'utf8' });
}

function snapshotTree(root) {
  if (!existsSync(root)) return null;

  const entries = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolutePath = path.join(directory, entry.name);
      const relativePath = path.relative(root, absolutePath);
      if (entry.isSymbolicLink()) {
        entries.push({ path: relativePath, type: 'symlink', target: readlinkSync(absolutePath) });
      } else if (entry.isDirectory()) {
        entries.push({ path: relativePath, type: 'directory' });
        visit(absolutePath);
      } else {
        const metadata = statSync(absolutePath);
        const sha256 = createHash('sha256').update(readFileSync(absolutePath)).digest('hex');
        entries.push({ path: relativePath, type: 'file', size: metadata.size, mtimeMs: metadata.mtimeMs, sha256 });
      }
    }
  };

  visit(root);
  return entries;
}

test('CLI help succeeds and documents project validation', () => {
  const result = runNode([cliPath, '--help']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /project validate/);
  assert.match(result.stdout, /episode preview/);
  assert.match(result.stdout, /episode approve/);
  assert.match(result.stdout, /episode render/);
});

test('unknown CLI command fails with concise usage', () => {
  const result = runNode([cliPath, 'not-a-command']);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage:/);
  assert.doesNotMatch(result.stderr, /stack|Error:/);
});

test('installed video-studio executable runs through the workspace bin link', () => {
  const binPath = fileURLToPath(new URL('../../../node_modules/.bin/video-studio', import.meta.url));
  const result = spawnSync(binPath, ['--help'], { encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /project validate/);
});

test('importing the CLI module does not execute a command', () => {
  const result = runNode(['--input-type=module', '-e', 'await import(process.argv[1])', `file://${cliPath}`]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('CliError preserves a stable error code and exit status', async () => {
  const { CliError } = await import(errorsPath);
  const error = new CliError('invalid project', { code: 'INVALID_PROJECT', exitCode: 2 });

  assert.ok(error instanceof Error);
  assert.equal(error.message, 'invalid project');
  assert.equal(error.code, 'INVALID_PROJECT');
  assert.equal(error.exitCode, 2);
});

test('project validation checks every configured episode and reports planned media explicitly', () => {
  const result = runNode([cliPath, 'project', 'validate', 'cocostennis']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Project cocostennis is valid:/m);
  assert.match(result.stdout, /3 episodes/);
  assert.match(result.stdout, /planned/);
  assert.match(result.stdout, /assets/);
});

test('CocosTennis preview stops on planned PNGs without changing existing project media', () => {
  const episodeCache = fileURLToPath(new URL('../../../.cache/video-studio/cocostennis/episode-02/', import.meta.url));
  const before = snapshotTree(episodeCache);

  const result = runNode([cliPath, 'episode', 'preview', 'cocostennis', 'episode-02']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /not ready/);
  assert.match(result.stderr, /export its PPTX page to PNG/);
  assert.deepEqual(snapshotTree(episodeCache), before, 'planned PNGs must block before changing any existing project media');
});
