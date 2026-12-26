import assert from 'node:assert/strict';
import test from 'node:test';
import { createChromeCdpMcpTransport, createZhihuClient, fingerprint, publicPageEvidence } from '../src/zhihu-browser.js';

const origin = 'https://zhuanlan.zhihu.com';
const shape = {text: '正文429', markers: 0, links: ['https://example.com/'], references: [], headings: [], tables: [], code: [], images: []};
const article = {title: '标题', html: '<p>正文 429 <a href="https://example.com/">链接</a></p>', assets: []};
const editor = {id: '12', url: `${origin}/p/12/edit`, pathname: '/p/12/edit', editor: true, bodyRoot: false, visible: true, published: false, saved: true, title: article.title, shape};
const published = {...editor, url: `${origin}/p/12`, pathname: '/p/12', editor: false, bodyRoot: true, published: true};

// 每个 handle 持有独立采样序列；switch_tab 切当前 handle，evaluate 读当前 handle。
// scripts: { create_tab 的 url -> 采样数组 }。这样"选错标签"在测试里会真实失败。
function fakeTransport(scripts, { parsedShape = shape, reject } = {}) {
  const calls = [];
  const tabs = new Map();
  const shared = Array.isArray(scripts) ? scripts : null; // 数组：全局共享队列（兼容旧用例的跨 tab 顺序消费）
  let current;
  let handleSeq = 0;
  return {
    calls,
    tabs,
    get current() { return current; },
    notify(method) { calls.push({ method }); },
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'initialize') return { protocolVersion: '2024-11-05' };
      const { name, arguments: args } = params;
      if (reject) return { isError: true, content: [{ type: 'text', text: reject }] };
      if (name === 'create_tab') {
        const handle = `tab-${++handleSeq}`;
        const queue = shared ?? [...(scripts[args.url] ?? scripts.default ?? [])];
        tabs.set(handle, { url: args.url, queue, shared: !!shared });
        current = handle;
        return { structuredContent: { handle } };
      }
      if (name === 'switch_tab') {
        assert.ok(tabs.has(args.handle), `switch_tab 到不存在的 handle ${args.handle}`);
        current = args.handle;
        return {};
      }
      if (name === 'close_tab') {
        assert.ok(tabs.delete(args.handle), `close_tab 不存在的 handle ${args.handle}`);
        if (current === args.handle) current = undefined;
        return {};
      }
      if (name === 'evaluate_javascript') {
        assert.equal(typeof args.expression, 'string');
        if (args.expression.includes('const notices =')) {
          assert.ok(current && tabs.has(current), 'evaluate_javascript 时没有选中的标签页');
          const tab = tabs.get(current);
          const queue = tab.shared ? shared : tab.queue;
          // 队列耗尽后重复最后一帧：真实浏览器页面状态持续存在，不会变成空采样。
          if (queue.length) { tab.last = queue.shift(); return { structuredContent: tab.last }; }
          return { structuredContent: tab.last ?? null };
        }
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
  assert.equal(await client(fakeTransport([{ missing: true, url: `${origin}/p/12` }])).inspect('12', { publicOnly: true }), null);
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

// ---- 页面类型判定与回链等待（修复 adopt 误收编辑页 / 缺现场）----

const sourceUrl = 'https://amatsuzero.github.io/LastStand/posts/a/';
const withLinks = (links) => ({ ...published, shape: { ...shape, links } });

test('publicPageEvidence 把同 ID 编辑页、错 origin、错 ID 判为不可用，缺页须归属目标', () => {
  assert.equal(publicPageEvidence(published, '12').kind, 'ready');
  // 同 ID 编辑页冒充正式页：editor=true / bodyRoot=false / 路径带 /edit
  assert.equal(publicPageEvidence(editor, '12').kind, 'other'); // 路径是 /p/12/edit，不是 /p/12
  assert.equal(publicPageEvidence({ ...published, url: 'https://evil.example/p/12' }, '12').kind, 'other');
  assert.equal(publicPageEvidence({ ...published, id: '99' }, '12').kind, 'other');
  // 缺页：同 origin + 同 ID 才算目标已删除；错标签的 missing 不算
  assert.equal(publicPageEvidence({ missing: true, url: `${origin}/p/12` }, '12').kind, 'missing');
  assert.equal(publicPageEvidence({ missing: true, url: `${origin}/p/99` }, '12').kind, 'other');
  // 图片未全加载 / 无正文 → incomplete，带可读原因
  const pending = publicPageEvidence({ ...published, shape: { ...shape, images: [
    { url: 'https://pic1.zhimg.com/v2-a.jpg', loaded: true },
    { url: 'https://pic1.zhimg.com/v2-b.jpg', loaded: false },
  ] } }, '12');
  assert.equal(pending.kind, 'incomplete');
  assert.match(pending.reason, /1\/2/);
});

test('adopt 等含原文回链的正文，回链迟到才成功，永久缺失给出专门原因', async () => {
  const noBacklink = withLinks([]);
  const withBacklink = withLinks([sourceUrl]);
  // 正文先出现、回链后出现：第一帧缺回链，第二帧有回链
  const transport = fakeTransport({ [published.url]: [noBacklink, withBacklink] });
  const adapter = createZhihuClient({ transport, timeout: 100, interval: 0 });
  const snapshot = await adapter.inspect('12', { publicOnly: true, sourceUrl });
  assert.deepEqual(snapshot.links, [sourceUrl]);

  // 永久缺回链：超时，且现场点明缺回链
  const stuck = fakeTransport({ [published.url]: [noBacklink] });
  await assert.rejects(
    createZhihuClient({ transport: stuck, timeout: 100, interval: 0 }).inspect('12', { publicOnly: true, sourceUrl }),
    /正文缺少原文回链/,
  );
});

test('reader 误读同 ID 编辑页不会被当成正式页，错误带出路径现场', async () => {
  // 多给几帧，避免轮询耗尽后 last=null；每帧都是编辑页采样。
  const transport = fakeTransport({ [published.url]: [editor, editor, editor, editor, editor] });
  await assert.rejects(
    createZhihuClient({ transport, timeout: 100, interval: 0 }).inspect('12', { publicOnly: true }),
    (err) => /正式页未能回读 12/.test(err.message)
      && /url=https:\/\/zhuanlan\.zhihu\.com\/p\/12\/edit/.test(err.message)
      && /editor=true/.test(err.message),
  );
});

// ---- Chrome CDP MCP 适配器 ----

function fakeChromeSession(samples = []) {
  const calls = [];
  const queue = [...samples];
  let seq = 0;
  let last = null;
  return {
    calls,
    async openTab(url, opts) {
      calls.push({ op: 'openTab', url, opts });
      return `target-${++seq}`;
    },
    async selectTab(handle) {
      calls.push({ op: 'selectTab', handle });
    },
    async closeTab(handle) {
      calls.push({ op: 'closeTab', handle });
    },
    async bringToFront(handle) {
      calls.push({ op: 'bringToFront', handle });
    },
    async evaluate(expr, handle) {
      calls.push({ op: 'evaluate', expr, handle });
      if (expr.includes('const notices =')) {
        if (queue.length) last = queue.shift();
        return last;
      }
      return true;
    },
    async close() {
      calls.push({ op: 'close' });
    },
  };
}

test('createChromeCdpMcpTransport 适配 MCP 协议并使用后台标签页与 async IIFE 包裹', async () => {
  assert.throws(() => createChromeCdpMcpTransport(), /session/);

  const session = fakeChromeSession([]);
  const transport = createChromeCdpMcpTransport({ session });
  assert.equal(transport.isChromeCdp, true);
  assert.deepEqual(await transport.request('initialize'), { protocolVersion: '2024-11-05' });

  const opened = await transport.request('tools/call', { name: 'create_tab', arguments: { url: `${origin}/write` } });
  assert.deepEqual(opened, { structuredContent: { handle: 'target-1' } });
  assert.deepEqual(session.calls[0], { op: 'openTab', url: `${origin}/write`, opts: { background: true } });

  await transport.request('tools/call', { name: 'evaluate_javascript', arguments: { expression: 'return 1 + 2;' } });
  const evalCall = session.calls[1];
  assert.equal(evalCall.op, 'evaluate');
  assert.equal(evalCall.handle, 'target-1');
  assert.equal(evalCall.expr, '(async () => { return 1 + 2; })()');

  await transport.request('tools/call', { name: 'switch_tab', arguments: { handle: 'target-2' } });
  await transport.request('tools/call', { name: 'close_tab', arguments: { handle: 'target-2' } });
  await transport.request('tools/call', { name: 'evaluate_javascript', arguments: { expression: 'return 3;' } });
  assert.equal(session.calls[4].handle, null);

  await assert.rejects(transport.request('resources/list'), /不支持的 MCP 方法/);
  await assert.rejects(transport.request('tools/call', { name: 'unknown_tool' }), /不支持的工具/);

  await transport.close();
  assert.equal(session.calls.at(-1).op, 'close');
});

test('Chrome CDP 模式下跳过前台可见性等待，仅在需要登录时置前并给出 Chrome 提示', async () => {
  const hiddenEditor = { ...editor, visible: false, id: null, url: `${origin}/write`, title: '', shape: { ...shape, text: '' } };
  const hiddenAssigned = { ...editor, visible: false };
  const bgSession = fakeChromeSession([hiddenEditor, hiddenAssigned]);
  const bgTransport = createChromeCdpMcpTransport({ session: bgSession });
  const notes = [];
  const bgClient = createZhihuClient({ transport: bgTransport, timeout: 100, interval: 0, notify: (m) => notes.push(m) });

  assert.equal(await bgClient.createDraft(article.title), '12');
  assert.equal(bgSession.calls.some((c) => c.op === 'bringToFront'), false);
  const titleWrite = bgSession.calls.find((c) => c.op === 'evaluate' && c.expr.includes('HTMLTextAreaElement.prototype'));
  assert.ok(titleWrite && !titleWrite.expr.includes("document.visibilityState !== 'visible'"));
  assert.deepEqual(notes, []);

  const loginSession = fakeChromeSession([{ login: true }]);
  const loginTransport = createChromeCdpMcpTransport({ session: loginSession });
  const loginNotes = [];
  const loginClient = createZhihuClient({ transport: loginTransport, timeout: 0, interval: 0, notify: (m) => loginNotes.push(m) });

  await assert.rejects(loginClient.createDraft(article.title), /独立 Chrome 登录态与文章归属/);
  assert.deepEqual(loginSession.calls.filter((c) => c.op === 'bringToFront'), [{ op: 'bringToFront', handle: 'target-1' }]);
  assert.deepEqual(loginNotes, ['请在独立 Chrome 窗口中登录知乎，命令会继续等待。']);
});

test('Chrome CDP writeDraft 先通过 clickAt+cut 清空旧稿，并以草稿接口确认保存与回读', async () => {
  const dirtyEditor = {
    ...editor,
    visible: false,
    saved: false,
    shape: { ...shape, text: '旧内容', images: [{ url: 'https://pic1.zhimg.com/v2-old.png', loaded: true }] },
  };
  const emptyEditor = { ...editor, visible: false, saved: false, shape: { ...shape, text: '', images: [] } };
  const savedEditor = { ...editor, visible: false, saved: false };
  const queue = [dirtyEditor, dirtyEditor, emptyEditor, savedEditor, savedEditor];
  const calls = [];
  let apiCalls = 0;
  let last = null;
  let seq = 0;
  const session = {
    async openTab(url, opts) { calls.push({ op: 'openTab', url, opts }); return `target-${++seq}`; },
    async selectTab(handle) { calls.push({ op: 'selectTab', handle }); },
    async closeTab(handle) { calls.push({ op: 'closeTab', handle }); },
    async clickAt(x, y, handle) { calls.push({ op: 'clickAt', x, y, handle }); },
    async evaluate(expr, handle) {
      calls.push({ op: 'evaluate', expr, handle });
      if (expr.includes('getBoundingClientRect()')) return { x: 42, y: 84 };
      if (expr.includes('/api/articles/12/draft')) {
        if (expr.includes('performance.getEntriesByType')) return true;
        apiCalls += 1;
        return { ok: apiCalls >= 2, status: 200, imgCount: 0, hasMarker: false, titleOk: true };
      }
      if (expr.includes('const notices =')) {
        if (queue.length) last = queue.shift();
        return last;
      }
      if (expr.includes('function contentShape')) return shape;
      return true;
    },
    async close() { calls.push({ op: 'close' }); },
  };
  const transport = createChromeCdpMcpTransport({ session });
  const c = createZhihuClient({ transport, timeout: 100, interval: 0, notify() {} });
  const snap = await c.writeDraft('12', article);
  assert.equal(snap.id, '12');
  assert.ok(calls.some((call) => call.op === 'clickAt' && call.x === 42 && call.y === 84));
  const exprs = calls.filter((call) => call.op === 'evaluate').map((call) => call.expr);
  assert.ok(exprs.some((expr) => expr.includes("new ClipboardEvent('cut'")));
  assert.ok(exprs.some((expr) => expr.includes('await fetch("https://zhuanlan.zhihu.com/api/articles/12/draft"')));
  assert.ok(exprs.every((expr) => !expr.includes('execCommand')));
  assert.ok(apiCalls >= 2);
});

test('Chrome CDP applySettings 幂等设置封面、AI声明、送礼物与精确话题匹配', async () => {
  const calls = [];
  let metaReads = 0;
  const session = {
    async openTab(url, opts) { calls.push({ op: 'openTab', url, opts }); return 'target-1'; },
    async selectTab(handle) { calls.push({ op: 'selectTab', handle }); },
    async closeTab(handle) { calls.push({ op: 'closeTab', handle }); },
    async setFileInputFiles(selector, files, handle) { calls.push({ op: 'setFileInputFiles', selector, files, handle }); },
    async evaluate(expr, handle) {
      calls.push({ op: 'evaluate', expr, handle });
      if (expr.includes('const notices =')) return editor;
      if (expr.includes('performance.getEntriesByType')) return true;
      if (expr.includes('data.title_image')) {
        metaReads += 1;
        return {
          title_image: metaReads >= 2 ? 'https://pic-private.zhihu.com/v2-cover.png' : '',
          can_reward: metaReads >= 3,
          topics: metaReads >= 4 ? ['Google Chrome', '博客', 'macOS'] : ['Google Chrome', '博客'],
        };
      }
      if (expr.includes('const candidates =')) {
        assert.ok(expr.includes('toLowerCase() === q.toLowerCase()'));
        return ['macOS'];
      }
      return true;
    },
    async close() {},
  };
  const transport = createChromeCdpMcpTransport({ session });
  const c = createZhihuClient({ transport, timeout: 100, interval: 0, notify() {} });
  const summary = await c.applySettings('12', {
    coverFile: '/tmp/cover.png',
    aiDeclaration: true,
    enableGift: true,
    topics: ['微信公众号', 'macOS', '原创'],
  });
  assert.deepEqual(summary, {
    cover: true,
    aiDeclaration: true,
    gift: true,
    topics: ['macOS'],
    finalTopics: ['Google Chrome', '博客', 'macOS'],
  });
  assert.deepEqual(calls.find((call) => call.op === 'setFileInputFiles'), {
    op: 'setFileInputFiles',
    selector: 'input.UploadPicture-input[type="file"]',
    files: ['/tmp/cover.png'],
    handle: 'target-1',
  });
  const topicExpr = calls.find((call) => call.op === 'evaluate' && call.expr.includes('const candidates =')).expr;
  assert.ok(!topicExpr.includes('原创'));
});
