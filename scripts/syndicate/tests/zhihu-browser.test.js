import assert from 'node:assert/strict';
import test from 'node:test';
import { createZhihuClient, fingerprint } from '../src/zhihu-browser.js';

const origin = 'https://zhuanlan.zhihu.com';
const shape = {text: '正文429', markers: 0, links: ['https://example.com/'], references: [], headings: [], tables: [], code: [], images: []};
const article = {title: '标题', html: '<p>正文 429 <a href="https://example.com/">链接</a></p>', assets: []};
const editor = {id: '12', url: `${origin}/p/12/edit`, editor: true, visible: true, published: false, saved: true, title: article.title, shape};
const published = {...editor, url: `${origin}/p/12`, editor: false, published: true};

function fakeTransport(pages, { parsedShape = shape, reject } = {}) {
  const calls = [];
  return {
    calls,
    notify(method) { calls.push({ method }); },
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'initialize') return { protocolVersion: '2024-11-05' };
      const { name, arguments: args } = params;
      if (reject) return { isError: true, content: [{ type: 'text', text: reject }] };
      if (name === 'create_tab') return { structuredContent: { handle: `tab-${calls.length}` } };
      if (name === 'evaluate_javascript') {
        assert.equal(typeof args.expression, 'string');
        if (args.expression.includes('const notices =')) return { structuredContent: pages.shift() };
        if (args.expression.startsWith('function contentShape')) return { structuredContent: parsedShape };
        return { structuredContent: true };
      }
      return {};
    },
    close() {},
  };
}

const client = (transport) => createZhihuClient({ transport, timeout: 0, interval: 0, notify() {} });

test('Safari MCP uses the real browser tool arguments and returns the assigned draft ID', async () => {
  const transport = fakeTransport([
    {...editor, id: null, url: `${origin}/write`, title: '', shape: {...shape, text: ''}},
    editor,
  ]);
  assert.equal(await client(transport).createDraft(article.title), '12');
  assert.deepEqual(transport.calls.slice(0, 3).map((call) => call.method), ['initialize', 'notifications/initialized', 'tools/call']);
  assert.deepEqual(transport.calls[2].params, {name: 'create_tab', arguments: {url: `${origin}/write`}});
});

test('public inspection requires a real reader or a confirmed missing page and fingerprints body only', async () => {
  const snapshot = await client(fakeTransport([published])).inspect('12', { publicOnly: true });
  assert.equal(snapshot.fingerprint, fingerprint(snapshot));
  assert.equal(snapshot.published, true);
  assert.equal(await client(fakeTransport([{ missing: true }])).inspect('12', { publicOnly: true }), null);
  await assert.rejects(client(fakeTransport([{ login: true }])).inspect('12', { publicOnly: true }), /正式页未能回读/);
});

test('public inspection waits for the rendered article body after its title appears', async () => {
  const loading = { ...published, shape: { ...shape, text: '', links: [] } };
  const adapter = createZhihuClient({ transport: fakeTransport([loading, published]), timeout: 100, interval: 0 });
  const current = await adapter.inspect('12', { publicOnly: true });
  assert.equal(current.shape.text, shape.text);
  assert.deepEqual(current.links, shape.links);
});

test('explicit rate-limit messages become a machine-readable rejection', async () => {
  const blocked = client(fakeTransport([{ notices: ['操作过于频繁，请稍后再试'] }]));
  await assert.rejects(blocked.inspect('12'), { code: 'ZHIHU_RATE_LIMIT' });
});

test('writeDraft requires a persisted editor and refuses to proceed while it is saving', async () => {
  const saving = {...editor, saved: false};
  await assert.rejects(client(fakeTransport([saving, saving])).writeDraft('12', article), /尚未显示草稿已保存/);
});

test('image paste replaces the editor selection without directly deleting draft DOM text', async () => {
  const image = { marker: 'SYNDICATE_ASSET_1', kind: 'image', filename: 'sample.png', mime: 'image/png', base64: 'AQID' };
  const uploaded = { ...editor, shape: { ...shape, images: [{ url: 'https://pic1.zhimg.com/v2-sample.png', loaded: true }] } };
  const transport = fakeTransport([editor, editor, uploaded, uploaded, uploaded]);
  await client(transport).writeDraft('12', { ...article, assets: [image] });

  const expressions = transport.calls.map((entry) => entry.params?.arguments?.expression ?? '');
  const selection = expressions.findIndex((value) => value.includes('return getSelection().toString() === marker'));
  const clipboard = expressions.findIndex((value) => value.includes('transfer.items.add(file)'));
  assert.ok(selection >= 0 && selection < clipboard);
  assert.ok(expressions[clipboard].includes('getSelection().toString() !== marker'));
  assert.ok(expressions.every((value) => !value.includes('execCommand')));
});

test('retries one failed image upload after the editor restores its placeholder', async () => {
  const image = { marker: 'SYNDICATE_ASSET_1', kind: 'image', filename: 'sample.png', mime: 'image/png', base64: 'AQID' };
  const pending = { ...editor, shape: { ...shape, markers: 1 } };
  const failed = { ...editor, failedUpload: true, shape: { ...shape, images: [{ url: 'blob:https://zhuanlan.zhihu.com/sample', loaded: true }] } };
  const uploaded = { ...editor, shape: { ...shape, images: [{ url: 'https://pic1.zhimg.com/v2-sample.png', loaded: true }] } };
  const transport = fakeTransport([editor, pending, failed, pending, pending, uploaded, uploaded, uploaded]);
  await client(transport).writeDraft('12', { ...article, assets: [image] });

  const expressions = transport.calls.map((entry) => entry.params?.arguments?.expression ?? '');
  assert.equal(expressions.filter((value) => value.includes('undo[0].click()')).length, 1);
  assert.equal(expressions.filter((value) => value.includes('transfer.items.add(file)')).length, 2);
});

test('verification compares whole text, links, native footnotes and attachment count', async () => {
  const adapter = client(fakeTransport([]));
  assert.equal(await adapter.matches(editor, article), true);
  assert.equal(await adapter.matches({...editor, shape: {...shape, text: '别的正文'}}, article), false);
  assert.equal(await adapter.matches({...editor, shape: {...shape, links: []}}, article), false);
  assert.equal(await adapter.matches({...editor, shape: {...shape, references: [['1', '其他附注', '']]}}, article), false);
  assert.equal(await adapter.matches({...editor, shape: {...shape, markers: 1}}, article), false);
  assert.equal(await adapter.matches(editor, {...article, assets: [{ marker: 'SYNDICATE_ASSET_1' }]}), false);
});

test('publishing waits on the editor operation and independently rereads the same public ID', async () => {
  const transport = fakeTransport([editor, editor, published, published]);
  const result = await client(transport).publish('12', article);
  assert.equal(result.id, '12');
  const expressions = transport.calls.map((entry) => entry.params?.arguments?.expression ?? '');
  assert.equal(expressions.filter((expression) => expression.includes('buttons[0].click()')).length, 1);
  assert.ok(transport.calls.some((entry) => entry.params?.name === 'create_tab' && entry.params.arguments.url === published.url));
});

test('publishing checks the public URL when Zhihu keeps the editor open', async () => {
  const transport = fakeTransport([editor, editor, editor, published]);
  assert.equal((await client(transport).publish('12', article)).url, published.url);
  const expressions = transport.calls.map((entry) => entry.params?.arguments?.expression ?? '');
  assert.equal(expressions.filter((expression) => expression.includes('buttons[0].click()')).length, 1);
});
