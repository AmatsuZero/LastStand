import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildExportCommand } from '../src/export.mjs';

test('buildExportCommand 使用 overlay 与独立输出目录', () => {
  const cmd = buildExportCommand({ root: '/repo', out: '/repo/.cache/syndicate/hugo-out' });
  assert.match(cmd, /--config hugo\.toml,scripts\/syndicate\/hugo-export\.toml/);
  assert.match(cmd, /-d \/repo\/\.cache\/syndicate\/hugo-out/);
});

test('导出模板使用 RenderShortcodes 而非 Content', () => {
  const tpl = readFileSync(new URL('../src/export-template.json', import.meta.url), 'utf8');
  assert.match(tpl, /RenderShortcodes/);
  assert.doesNotMatch(tpl, /\.Content/);
});
