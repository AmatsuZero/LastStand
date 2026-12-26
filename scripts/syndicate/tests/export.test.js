import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildExportCommand, exportArticles } from '../src/export.js';

// 构造最小目录，让 exportArticles 的 copyFile / 清理都真实发生；
// 只把外部 hugo 进程替换为 stub，以确定性地断言参数与清理行为。
async function makeFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'syndicate-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const out = path.join(root, '.cache/syndicate/hugo-out');
  await mkdir(path.join(root, 'scripts/syndicate/src'), { recursive: true });
  await mkdir(path.join(root, 'layouts'), { recursive: true });
  await mkdir(out, { recursive: true });
  await writeFile(path.join(root, 'scripts/syndicate/src/export-template.json'), 'template');
  return { root, out, layout: path.join(root, 'layouts/index.spike.json') };
}

test('buildExportCommand 是唯一命令来源：结构化 spec 使用 overlay 与独立输出目录', () => {
  const out = '/repo/.cache/syndicate/hugo-out';
  assert.deepEqual(buildExportCommand({ out }), {
    cmd: 'hugo',
    args: ['--config', 'hugo.toml,scripts/syndicate/hugo-export.toml', '-d', out],
  });
});

test('导出模板使用 RenderShortcodes 而非 Content', () => {
  const tpl = readFileSync(new URL('../src/export-template.json', import.meta.url), 'utf8');
  assert.match(tpl, /RenderShortcodes/);
  assert.doesNotMatch(tpl, /\.Content/);
});

test('导出模板包含 description、tags、categories 且仍使用 RenderShortcodes', () => {
  const tpl = readFileSync(new URL('../src/export-template.json', import.meta.url), 'utf8');
  assert.match(tpl, /description/);
  assert.match(tpl, /tags/);
  assert.match(tpl, /categories/);
  assert.match(tpl, /RenderShortcodes/);
  assert.doesNotMatch(tpl, /\.Content/);
});

test('exportArticles 真实路径：复用统一命令 spec、传入 cwd、成功后清理临时布局', async (t) => {
  const { root, out, layout } = await makeFixture(t);
  const payload = [{ path: '/p', permalink: 'https://x/p', title: 'T', rendered: '<p>R</p>' }];
  await writeFile(path.join(out, 'spike.json'), JSON.stringify(payload));

  let received;
  let layoutExistedDuringRun = false;
  const result = await exportArticles({ root, out }, async (cmd, args, opts) => {
    received = { cmd, args, opts };
    layoutExistedDuringRun = existsSync(layout);
  });

  assert.deepEqual(result, payload);
  assert.deepEqual(received, {
    cmd: 'hugo',
    args: ['--config', 'hugo.toml,scripts/syndicate/hugo-export.toml', '-d', out],
    opts: { cwd: root },
  });
  assert.equal(layoutExistedDuringRun, true);
  assert.equal(existsSync(layout), false);
});

test('exportArticles 在 hugo 失败时仍于 finally 清理临时布局', async (t) => {
  const { root, out, layout } = await makeFixture(t);
  await assert.rejects(
    exportArticles({ root, out }, async () => { throw new Error('hugo failed'); }),
    /hugo failed/,
  );
  assert.equal(existsSync(layout), false);
});
