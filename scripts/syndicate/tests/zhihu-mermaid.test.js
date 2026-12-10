import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMermaid } from '../src/zhihu-mermaid.js';

const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1sAAAAASUVORK5CYII=';

test('Mermaid uses an isolated render page and always closes its tab', async () => {
  const closed = [];
  const source = 'flowchart TD\nA[中文：标签] --> B';
  const browser = {
    async openTab(url) {
      assert.equal(new URL(url).protocol, 'data:');
      const page = Buffer.from(url.split(',')[1], 'base64').toString('utf8');
      assert.match(page, /mermaid@11\.12\.0/);
      assert.ok(page.includes(Buffer.from(source).toString('base64')));
      assert.match(page, /graph\.style\.removeProperty\('max-width'\);[\s\S]*serializeToString\(graph\)/);
      return 'render-tab';
    },
    async evaluate() { return { png: pixel }; },
    async closeTab(handle) { closed.push(handle); },
  };
  assert.equal(await renderMermaid(source, browser), pixel);
  assert.deepEqual(closed, ['render-tab']);
});

test('Mermaid renderer refuses invalid PNG output and closes its tab', async () => {
  const closed = [];
  await assert.rejects(renderMermaid('flowchart TD\nA --> B', {
    async openTab() { return 'render-tab'; },
    async evaluate() { return { png: 'not-a-png' }; },
    async closeTab(handle) { closed.push(handle); },
  }), /PNG/);
  assert.deepEqual(closed, ['render-tab']);
});
