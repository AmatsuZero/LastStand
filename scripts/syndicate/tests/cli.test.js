import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPublishedArticle, parseCsvLine, normalizePath, validateSchema } from '../src/cli.js';
import { createEntry } from '../src/manifest.js';

test('shared page eligibility accepts the published Ugreen bundle and rejects its section', () => {
  const root = 'content/posts/ugreen-notes/';
  assert.equal(isPublishedArticle({ path: `${root}gitlab-kmp-build/index.md`, kind: 'page' }), true);
  assert.equal(isPublishedArticle({ path: `${root}_index.md`, kind: 'section' }), false);
  assert.equal(isPublishedArticle(undefined), false);
});

test('parseCsvLine：引号内逗号与双引号不挤偏列位', () => {
  assert.deepEqual(
    parseCsvLine('path,title,permalink,kind\ncontent/a.md,"标题, 含逗号与""引号""",https://x/p,page'.split('\n')[1]),
    ['content/a.md', '标题, 含逗号与"引号"', 'https://x/p', 'page'],
  );
  assert.deepEqual(parseCsvLine('a,b,c'), ['a', 'b', 'c']);
  assert.deepEqual(parseCsvLine(''), ['']);
});

test('normalizePath：去 ./ 前缀，绝对路径转仓库相对，分隔符统一为 /', () => {
  assert.equal(normalizePath('  ./content/posts/a/index.md  '), 'content/posts/a/index.md');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  assert.equal(normalizePath(path.join(root, 'content/posts/a/index.md')), 'content/posts/a/index.md');
  assert.equal(normalizePath(''), '');
});

test('validateSchema：createEntry 通过；缺字段/多字段/非法值被拒', () => {
  const valid = createEntry({ id: 'synd-abc12345', source: 'content/posts/a/index.md' });
  assert.deepEqual(validateSchema(valid), []);

  const missing = { ...valid };
  delete missing.meta_hash;
  assert.match(validateSchema(missing).join(';'), /缺少字段 meta_hash/);

  const extra = { ...valid, unexpected: 1 };
  assert.match(validateSchema(extra).join(';'), /多余字段 unexpected/);

  assert.match(validateSchema({ ...valid, version: 2 }).join(';'), /version=2/);
  assert.match(validateSchema({ ...valid, id: 'bad' }).join(';'), /id 格式非法/);
  assert.match(validateSchema({ ...valid, phase: 'updating' }).join(';'), /phase 非法/);
  assert.match(validateSchema({ ...valid, source: 'posts/a.md' }).join(';'), /source 非法/);
  assert.match(validateSchema({ ...valid, nonce: 'xyz' }).join(';'), /nonce 非法/);
  assert.match(validateSchema({ ...valid, output_hash: 42 }).join(';'), /output_hash 应为 string 或 null/);
  assert.match(validateSchema({ ...valid, images: [] }).join(';'), /images 应为对象/);
});

test('validateSchema：hash 字段接受 null 与 64 位 hex 字符串', () => {
  const valid = createEntry({ id: 'synd-abc12345', source: 'content/posts/a/index.md' });
  const hashed = {
    ...valid,
    output_hash: 'a'.repeat(64),
    meta_hash: 'b'.repeat(64),
    pending_output_hash: null,
    remote_content_hash: null,
  };
  assert.deepEqual(validateSchema(hashed), []);
});
