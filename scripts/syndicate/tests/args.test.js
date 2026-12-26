import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CliError, parseCommandArgs, overridesFromFlags, validateOverrides,
  BRIEF_MIN, BRIEF_MAX, SELECT_OVERRIDE_FLAGS,
  WECHAT_SELECT_FLAGS, WECHAT_PREVIEW_FLAGS, WECHAT_DEFAULT_AUTHOR,
  WECHAT_TITLE_MAX, WECHAT_DIGEST_MAX, WECHAT_COVER_PROVIDERS,
  parseWechatAppMsgId, wechatOverridesFromFlags, validateWechatOverrides,
} from '../src/args.js';
import * as args from '../src/args.js';

test('platform routing preserves default argv and validates explicit Zhihu commands', () => {
  assert.deepEqual(parseCommandArgs('draft', ['content/a.md', '--platform', 'zhihu']), {
    platform: 'zhihu', flags: [], positionals: ['content/a.md'],
  });
  assert.deepEqual(parseCommandArgs('adopt', ['--platform', 'zhihu', 'content/a.md', 'https://zhuanlan.zhihu.com/p/12']).positionals,
    ['content/a.md', 'https://zhuanlan.zhihu.com/p/12']);
  assert.throws(() => parseCommandArgs('status', ['--platform', 'wrong']), /平台/);
  assert.throws(() => parseCommandArgs('status', ['--platform', 'zhihu', '--platform', 'juejin']), /重复/);
  assert.throws(() => parseCommandArgs('draft', ['content/a.md']), /知乎/);
  assert.throws(() => parseCommandArgs('select', ['content/a.md', '--platform', 'zhihu', '--brief', 'B']), /--brief/);
});

test('explicit update enters the write path and requires its own confirmation flag', () => {
  assert.equal(args.resolvePublishMode([]), 'dry-run');
  assert.equal(args.resolvePublishMode(['--yes']), 'publish');
  assert.equal(args.resolvePublishMode(['--update']), 'update');
  assert.throws(() => args.resolvePublishMode(['--yes', '--update']), /互斥/);
});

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

test('parseCommandArgs：preview 不接受标志，status 仅接受 --check', () => {
  assert.throws(
    () => parseCommandArgs('preview', ['content/a.md', '--check']),
    (err) => err instanceof CliError && /preview 不识别的标志: --check/.test(err.message),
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

test('parseCommandArgs：select 接受 overrides 取值标志，取值不混入位置参数', () => {
  const parsed = parseCommandArgs('select', [
    'content/a/index.md', '--brief', '摘要', '--title', '标题', '--tags', 'iOS,Swift',
  ]);
  assert.deepEqual(parsed.positionals, ['content/a/index.md']);
  assert.deepEqual(parsed.flags, ['--brief', '--title', '--tags']);
  assert.deepEqual(parsed.values, { brief: '摘要', title: '标题', tags: 'iOS,Swift' });
  assert.deepEqual(SELECT_OVERRIDE_FLAGS, ['--brief', '--title', '--category', '--tags', '--cover']);
});

test('parseCommandArgs：select 拒绝未知标志与缺失取值', () => {
  assert.throws(
    () => parseCommandArgs('select', ['content/a.md', '--yes']),
    (err) => err instanceof CliError
      && /select 不识别的标志: --yes/.test(err.message)
      && /有效标志: --brief/.test(err.message),
  );
  assert.throws(
    () => parseCommandArgs('select', ['content/a.md', '--brief']),
    /--brief 缺少取值/,
  );
  assert.throws(
    () => parseCommandArgs('select', ['content/a.md', '--brief', '--title', 't']),
    /--brief 缺少取值/,
  );
});

test('overridesFromFlags：tags 逗号拆分并去空，字段 trim，空值不落盘', () => {
  assert.deepEqual(
    overridesFromFlags({ title: ' T ', brief: ' B ', category: ' C ', tags: 'iOS, Swift,, ', cover: ' https://img ' }),
    { title: 'T', brief: 'B', category: 'C', tags: ['iOS', 'Swift'], cover: 'https://img' },
  );
  assert.deepEqual(overridesFromFlags({ tags: ' , , ' }), {});
  assert.deepEqual(overridesFromFlags(), {});
});

const validOverrides = {
  title: '标题', category: 'iOS', tags: ['Swift'], brief: '一'.repeat(75),
};
const withBrief = (brief) => ({ overrides: { ...validOverrides, brief } });

test('validateOverrides：brief 缺失报错，先于任何状态写入拦截', () => {
  const issues = validateOverrides({ overrides: {} });
  assert.equal(issues.length, 4);
  assert.match(issues[0], /overrides.brief 未设置/);
  assert.match(issues.join(';'), /overrides.title 未设置/);
  assert.match(issues.join(';'), /overrides.category 未设置/);
  assert.match(issues.join(';'), /overrides.tags 至少一项/);
  assert.match(validateOverrides({ overrides: { ...validOverrides, brief: '   ' } })[0], /overrides.brief 未设置/);
  assert.match(validateOverrides({ overrides: { ...validOverrides, brief: 123 } })[0], /overrides.brief 未设置/);
});

test('validateOverrides：brief 必须 50–100 字，边界值通过', () => {
  const bad49 = validateOverrides(withBrief('一'.repeat(BRIEF_MIN - 1)));
  const bad101 = validateOverrides(withBrief('一'.repeat(BRIEF_MAX + 1)));
  assert.match(bad49[0], /长度 49 字，需 50–100 字/);
  assert.match(bad101[0], /长度 101 字，需 50–100 字/);

  assert.deepEqual(validateOverrides(withBrief('一'.repeat(BRIEF_MIN))), []);
  assert.deepEqual(validateOverrides(withBrief('一'.repeat(75))), []);
  assert.deepEqual(validateOverrides(withBrief('一'.repeat(BRIEF_MAX))), []);
});

test('validateOverrides：title/category/tags 必填，tags 须为非空字符串数组', () => {
  const noTitle = validateOverrides({ overrides: { ...validOverrides, title: '  ' } });
  assert.equal(noTitle.length, 1);
  assert.match(noTitle[0], /overrides.title 未设置/);

  const emptyTags = validateOverrides({ overrides: { ...validOverrides, tags: [] } });
  assert.match(emptyTags[0], /overrides.tags 至少一项/);

  const stringTags = validateOverrides({ overrides: { ...validOverrides, tags: 'iOS' } });
  assert.match(stringTags[0], /overrides.tags 至少一项/);

  const dirtyTags = validateOverrides({ overrides: { ...validOverrides, tags: ['iOS', ' '] } });
  assert.match(dirtyTags[0], /overrides.tags 至少一项/);
});

test('parseCommandArgs：publish 接受 --update，且 --yes 与 --update 都可解析', () => {
  assert.deepEqual(
    parseCommandArgs('publish', ['content/posts/a/index.md', '--update']),
    { flags: ['--update'], positionals: ['content/posts/a/index.md'] },
  );
});

test('wechat platform parses select, preview, draft, adopt and rejects yes/update on publish', () => {
  assert.deepEqual(WECHAT_SELECT_FLAGS, ['--title', '--digest', '--author', '--cover', '--cover-bg', '--cover-prompt']);
  assert.deepEqual(WECHAT_PREVIEW_FLAGS, ['--cover-provider', '--regen-cover']);
  assert.equal(WECHAT_DEFAULT_AUTHOR, '主线程之外');
  assert.equal(WECHAT_TITLE_MAX, 64);
  assert.equal(WECHAT_DIGEST_MAX, 120);
  assert.deepEqual(WECHAT_COVER_PROVIDERS, ['auto', 'mflux', 'gradient']);

  const sel = parseCommandArgs('select', [
    'content/a.md', '--platform', 'wechat',
    '--title', 'T', '--digest', 'D', '--author', 'A',
    '--cover', 'c.png', '--cover-bg', 'bg.png', '--cover-prompt', 'P',
  ]);
  assert.equal(sel.platform, 'wechat');
  assert.deepEqual(sel.positionals, ['content/a.md']);
  assert.deepEqual(sel.values, {
    title: 'T',
    digest: 'D',
    author: 'A',
    cover: 'c.png',
    'cover-bg': 'bg.png',
    'cover-prompt': 'P',
  });

  const prev = parseCommandArgs('preview', [
    'content/a.md', '--platform', 'wechat', '--cover-provider', 'mflux', '--regen-cover',
  ]);
  assert.equal(prev.platform, 'wechat');
  assert.deepEqual(prev.flags, ['--cover-provider', '--regen-cover']);
  assert.deepEqual(prev.values, { 'cover-provider': 'mflux' });

  assert.throws(
    () => parseCommandArgs('preview', ['content/a.md', '--platform', 'wechat', '--cover-provider', 'none']),
    (err) => err instanceof CliError && /auto/.test(err.message),
  );
  assert.throws(
    () => parseCommandArgs('preview', ['content/a.md', '--cover-provider', 'gradient']),
    CliError,
  );

  assert.deepEqual(
    parseCommandArgs('draft', ['content/a.md', '--platform', 'wechat']),
    { platform: 'wechat', flags: [], positionals: ['content/a.md'] },
  );
  assert.deepEqual(
    parseCommandArgs('adopt', ['content/a.md', '10000123', '--platform', 'wechat']),
    { platform: 'wechat', flags: [], positionals: ['content/a.md', '10000123'] },
  );

  assert.throws(
    () => parseCommandArgs('publish', ['content/a.md', '--platform', 'wechat', '--yes']),
    (err) => err instanceof CliError && /草稿箱/.test(err.message),
  );
  assert.throws(
    () => parseCommandArgs('publish', ['content/a.md', '--platform', 'wechat', '--update']),
    (err) => err instanceof CliError && /草稿箱/.test(err.message),
  );
  assert.throws(
    () => parseCommandArgs('select', ['content/a.md', '--platform', 'wechat', '--brief', 'B']),
    CliError,
  );
});

test('wechat overrides validate code-point lengths and default author', () => {
  assert.deepEqual(
    validateWechatOverrides({ title: '测'.repeat(64), digest: '摘'.repeat(120) }),
    [],
  );
  assert.deepEqual(
    validateWechatOverrides({ title: '😀'.repeat(33) }),
    [],
  );
  const badTitle = validateWechatOverrides({ title: '测'.repeat(65) });
  assert.equal(badTitle.length, 1);
  assert.match(badTitle[0], /64/);

  const badDigest = validateWechatOverrides({ digest: '摘'.repeat(121) });
  assert.equal(badDigest.length, 1);
  assert.match(badDigest[0], /120/);

  assert.deepEqual(wechatOverridesFromFlags({}), { author: '主线程之外' });
  assert.equal(parseWechatAppMsgId('100001234'), '100001234');
  assert.throws(() => parseWechatAppMsgId('0'), CliError);
  assert.throws(() => parseWechatAppMsgId('abc'), CliError);
  assert.throws(
    () => parseWechatAppMsgId('https://mp.weixin.qq.com/cgi-bin/appmsg?appmsgid=123&token=999'),
    CliError,
  );
});
