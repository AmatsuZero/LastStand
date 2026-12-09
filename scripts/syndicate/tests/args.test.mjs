import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CliError, parseCommandArgs, validateOverrides, BRIEF_MIN, BRIEF_MAX } from '../src/args.mjs';

test('parseCommandArgs：publish 只接受 --yes，位置参数照常解析', () => {
  assert.deepEqual(
    parseCommandArgs('publish', ['content/posts/a/index.md', '--yes']),
    { flags: ['--yes'], positionals: ['content/posts/a/index.md'] },
  );
  assert.deepEqual(
    parseCommandArgs('publish', ['content/posts/a/index.md']),
    { flags: [], positionals: ['content/posts/a/index.md'] },
  );
});

test('parseCommandArgs：publish 拒绝 --dry-run 等未知标志，错误列出有效标志', () => {
  assert.throws(
    () => parseCommandArgs('publish', ['content/posts/a/index.md', '--yes', '--dry-run']),
    (err) => err instanceof CliError
      && /不识别的标志: --dry-run/.test(err.message)
      && /有效标志: --yes/.test(err.message),
  );
  assert.throws(
    () => parseCommandArgs('publish', ['--force', '--yes']),
    /不识别的标志: --force/,
  );
});

test('parseCommandArgs：select/preview 不接受任何标志，status 仅接受 --check', () => {
  assert.throws(
    () => parseCommandArgs('select', ['content/a.md', '--yes']),
    (err) => err instanceof CliError && /select 不识别的标志: --yes/.test(err.message) && /不接受标志/.test(err.message),
  );
  assert.throws(
    () => parseCommandArgs('preview', ['content/a.md', '--check']),
    /preview 不识别的标志: --check/,
  );
  assert.deepEqual(
    parseCommandArgs('status', ['--check']),
    { flags: ['--check'], positionals: [] },
  );
  assert.throws(
    () => parseCommandArgs('status', ['--yes']),
    (err) => err instanceof CliError && /status 不识别的标志: --yes/.test(err.message) && /有效标志: --check/.test(err.message),
  );
});

test('validateOverrides：brief 缺失报错，先于任何状态写入拦截', () => {
  const issues = validateOverrides({ overrides: {} });
  assert.equal(issues.length, 1);
  assert.match(issues[0], /overrides.brief 未设置/);
  assert.equal(validateOverrides({ overrides: { brief: '   ' } }).length, 1);
  assert.equal(validateOverrides({ overrides: { brief: 123 } }).length, 1);
});

test('validateOverrides：brief 必须 50–100 字，边界值通过', () => {
  const bad49 = validateOverrides({ overrides: { brief: '一'.repeat(BRIEF_MIN - 1) } });
  const bad101 = validateOverrides({ overrides: { brief: '一'.repeat(BRIEF_MAX + 1) } });
  assert.match(bad49[0], /长度 49 字，需 50–100 字/);
  assert.match(bad101[0], /长度 101 字，需 50–100 字/);

  assert.deepEqual(validateOverrides({ overrides: { brief: '一'.repeat(BRIEF_MIN) } }), []);
  assert.deepEqual(validateOverrides({ overrides: { brief: '一'.repeat(75) } }), []);
  assert.deepEqual(validateOverrides({ overrides: { brief: '一'.repeat(BRIEF_MAX) } }), []);
});
