import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const errorsPath = fileURLToPath(new URL('../src/errors.js', import.meta.url));

function runNode(args) {
  return spawnSync(process.execPath, args, { encoding: 'utf8' });
}

test('CLI help succeeds and documents project validation', () => {
  const result = runNode([cliPath, '--help']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /project validate/);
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
