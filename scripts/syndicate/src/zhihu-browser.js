import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import { CliError } from './args.js';
import { zhihuUrl } from './zhihu-publish.js';

const ZHIHU = 'https://zhuanlan.zhihu.com';
const RATE_LIMIT = /\b429\b|操作(?:过于|太)?频繁|发布(?:过于|太)?频繁|账号.{0,16}受限|账户.{0,16}受到限制|rate limit exceeded/i;
const requestTimeout = 75_000;

export function createSafariMcpTransport({ spawnProcess = spawn, timeout = requestTimeout } = {}) {
  const child = spawnProcess('/usr/bin/safaridriver', ['--mcp'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const pending = new Map();
  let sequence = 0;
  let stopped;

  function fail(error) {
    stopped = error;
    for (const { reject } of pending.values()) reject(error);
  }

  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    if (message.error) waiter.reject(new CliError(message.error.message ?? 'Safari MCP 调用失败'));
    else waiter.resolve(message.result);
  });
  child.once('error', fail);
  child.stdin.on('error', fail);
  child.once('exit', (code) => fail(new CliError(`Safari MCP 已退出（${code ?? 'signal'}）`)));

  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

  return {
    notify(method) {
      if (stopped) throw stopped;
      send({ method });
    },
    request(method, params = {}) {
      if (stopped) return Promise.reject(stopped);
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const done = (callback) => (value) => {
          clearTimeout(timer);
          pending.delete(id);
          callback(value);
        };
        const timer = setTimeout(() => pending.get(id)?.reject(new CliError(`Safari MCP ${method} 超时`)), timeout);
        pending.set(id, { resolve: done(resolve), reject: done(reject) });
        try { send({ id, method, params }); } catch (error) { pending.get(id)?.reject(error); }
      });
    },
    close() {
      lines.close();
      child.stdin.end();
      child.kill();
    },
  };
}

function toolFailure(message) {
  const detail = String(message ?? '未知错误').slice(0, 300);
  const error = new CliError(detail);
  if (RATE_LIMIT.test(detail)) error.code = 'ZHIHU_RATE_LIMIT';
  return error;
}

function unwrapResult(result) {
  if (result?.isError) throw toolFailure(result.content?.[0]?.text);
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const text = result?.content?.find((item) => item.type === 'text')?.text;
  if (text === undefined) return null;
  try { return JSON.parse(text); } catch { return text; }
}

// Run the same content projection in the editor, the public reader and the expected HTML.
// DraftJS adds zero-width characters and the reader may wrap original links.
function contentShape(root) {
  const normalized = (value) => (value ?? '').replace(/[\s\u200b\u200c\u200d\ufeff]/g, '');
  const clone = root.cloneNode(true);
  const findImages = (node) => [...node.querySelectorAll('img')].filter((img) => !img.closest('a') || img.classList.contains('origin_image'));
  clone.querySelectorAll('figcaption.Image-caption.is-placeholder').forEach((node) => node.remove());
  const references = [...clone.querySelectorAll('sup[data-draft-type="reference"]')].map((node) => {
    const ref = [node.dataset.numero, node.dataset.text, node.dataset.url ?? ''];
    node.remove();
    return ref;
  });
  const links = [...clone.querySelectorAll('a[href]')].flatMap((node) => {
    const url = new URL(node.href, location.href);
    if (url.hostname === 'zhida.zhihu.com' && url.searchParams.has('zhida_source')) return [];
    const target = url.hostname === 'link.zhihu.com' ? url.searchParams.get('target') : null;
    return [target ? new URL(target).href : url.href];
  });
  const images = findImages(root).map((node) => {
    if (node.loading === 'lazy') node.loading = 'eager';
    return { url: node.currentSrc || node.getAttribute('src'), loaded: node.complete && node.naturalWidth > 0,
      width: Number(node.dataset.rawwidth || node.getAttribute('width') || node.naturalWidth),
      height: Number(node.dataset.rawheight || node.getAttribute('height') || node.naturalHeight) };
  });
  const markers = (clone.textContent?.match(/SYNDICATE_ASSET_\d+/g) ?? []).length;
  findImages(clone).forEach((node, index) => node.before(`SYNDICATE_ASSET_${index + 1}`));
  const positionedText = normalized(clone.textContent);
  const imagePositions = [...positionedText.matchAll(/SYNDICATE_ASSET_\d+/g)].map((match) => match.index);
  return {
    text: positionedText.replace(/SYNDICATE_ASSET_\d+/g, ''),
    markers,
    ...(imagePositions.length ? { imagePositions } : {}),
    links,
    references,
    headings: [...clone.querySelectorAll('h1,h2,h3,h4,h5,h6')].map((node) => normalized(node.textContent)),
    tables: [...clone.querySelectorAll('table')].map((table) => [...table.rows].map((row) => [...row.cells].map((cell) => normalized(cell.textContent)))),
    code: [...clone.querySelectorAll('pre')].filter((node) => !node.parentElement.closest('pre')).map((node) => normalized(node.textContent)),
    images,
  };
}

export function fingerprint(snapshot) {
  const { images = [], imagePositions: _imagePositions, ...shape } = snapshot.shape ?? {};
  return createHash('sha256').update(JSON.stringify({ title: snapshot.title, ...shape,
    images: images.map(({ url }) => url?.split('?')[0]),
  })).digest('hex');
}

const EDITOR = '[contenteditable="true"][role="textbox"].public-DraftEditor-content';
const TITLE = 'textarea[placeholder*="请输入标题"]';

const readPage = `${contentShape.toString()}
const editor = document.querySelector(${JSON.stringify(EDITOR)});
const article = document.querySelector('article');
const bodyRoot = !editor && (article?.querySelector('.Post-RichTextContainer,.RichText') || article);
const root = editor || bodyRoot;
const id = location.pathname.match(/^\\/p\\/(\\d+)(?:\\/edit)?\\/?$/)?.[1] ?? null;
const title = document.querySelector(${JSON.stringify(TITLE)})?.value ?? article?.querySelector('h1')?.innerText ?? document.querySelector('h1')?.innerText ?? '';
const text = document.body?.innerText ?? '';
const buttons = [...document.querySelectorAll('button')].filter(button => button.getClientRects().length).map(button => button.innerText.trim());
const notices = [...document.querySelectorAll('[role="alert"],[role="dialog"],.Toast,.Modal')].map(node => node.innerText.trim()).filter(Boolean);
const expectedZhihu = location.origin === ${JSON.stringify(ZHIHU)};
return {
  url: location.origin + location.pathname, id, editor: expectedZhihu && !!editor,
  bodyRoot: expectedZhihu && !!bodyRoot, title,
  visible: document.visibilityState === 'visible', login: location.hostname === 'www.zhihu.com' && location.pathname === '/signin',
  published: !!(expectedZhihu && (article && id && !location.pathname.endsWith('/edit') || editor && buttons.includes('更新'))),
  missing: expectedZhihu && /没有知识存在的荒原|内容已被删除|页面不存在/.test(document.title + '\\n' + text.slice(0, 300)),
  saved: /·\\s*草稿/.test(text) && !/草稿保存中|图片上传中/.test(text.split('创作助手').at(-1)),
  busy: buttons.includes('发布中...') || buttons.includes('更新中...'),
  failedUpload: !!editor?.querySelector('.Editable-imageUploader-status.is-error'),
  notices, shape: root ? contentShape(root) : null,
};`;

function pageError(page) {
  const notice = (page?.notices ?? []).find((text) => RATE_LIMIT.test(text) || /发布失败|更新失败|草稿保存失败/.test(text));
  if (notice) throw toolFailure(notice);
}

function projected(page, id, owned = page.editor) {
  if (page.id !== id || !page.shape) throw new CliError(`知乎回读未找到文章 ${id}`);
  const snapshot = { id, url: page.url, published: page.published, owned, title: page.title, links: page.shape.links, shape: page.shape };
  return { ...snapshot, fingerprint: fingerprint(snapshot) };
}

// 正式页判定复用 readPage 已有的 url / id / editor / bodyRoot，不引入新框架。
// missing 短路要求归属到目标（同 origin 与同 ID），错标签的 missing 不算目标已删除。
export function publicPageEvidence(value, id) {
  if (!value || typeof value !== 'object') return { kind: 'incomplete', reason: '采样为空' };
  const expected = `${ZHIHU}/p/${id}`;
  const url = typeof value.url === 'string' ? value.url.replace(/\/$/, '') : '';
  if (url !== expected) return { kind: 'other', reason: `url=${url || '无'} 不是 ${expected}` };
  if (value.missing) return { kind: 'missing', reason: null };
  if (value.id !== id) return { kind: 'other', reason: `id=${value.id ?? '无'} 不是 ${id}` };
  const unmet = [];
  if (value.editor !== false) unmet.push(`editor=${value.editor}`);
  if (value.bodyRoot !== true) unmet.push(`bodyRoot=${value.bodyRoot}`);
  if (value.published !== true) unmet.push(`published=${value.published}`);
  if (!value.title) unmet.push('标题为空');
  if (!value.shape?.text) unmet.push('正文为空');
  const images = value.shape?.images ?? [];
  if (!images.every((image) => image.loaded)) unmet.push(`图片 ${images.filter((image) => image.loaded).length}/${images.length} 已加载`);
  return { kind: unmet.length ? 'incomplete' : 'ready', reason: unmet.join('、') || null };
}

function sampleSummary(value, evidence) {
  if (!value || typeof value !== 'object') return `最后采样 ${JSON.stringify(value) ?? '无'}`;
  const url = typeof value.url === 'string' ? value.url.replace(/\/$/, '') : '无';
  const images = value.shape?.images ?? [];
  return `最后采样 url=${url} id=${value.id ?? '无'} login=${value.login === true} editor=${value.editor === true} `
    + `bodyRoot=${value.bodyRoot === true} text=${value.shape?.text ? '有' : '无'} `
    + `图片 ${images.filter((image) => image.loaded).length}/${images.length}${evidence?.reason ? ` 未满足 ${evidence.reason}` : ''}`;
}

function guardedEditor(id, requireVisible = true) {
  const target = id ? zhihuUrl(id, false) : `${ZHIHU}/write`;
  const visibilityCheck = requireVisible ? "document.visibilityState !== 'visible' || " : '';
  return `const editor = document.querySelector(${JSON.stringify(EDITOR)});
const title = document.querySelector(${JSON.stringify(TITLE)});
if (location.origin + location.pathname !== ${JSON.stringify(target)} || ${visibilityCheck}!editor || !title) return false;`;
}

function setTitle(value) {
  return `Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(title, ${JSON.stringify(value)});
title.dispatchEvent(new Event('input', { bubbles: true }));`;
}

function selectBody(id, article, requireVisible = true) {
  return `${guardedEditor(id, requireVisible)}
if (title.value !== ${JSON.stringify(article.title)}) { ${setTitle(article.title)} }
editor.focus();
const contents = editor.querySelector('[data-contents="true"]');
if (contents && (editor.querySelector('figure,img,table') || !${requireVisible})) {
  const range = document.createRange();
  range.selectNodeContents(contents);
  getSelection().removeAllRanges();
  getSelection().addRange(range);
} else {
  const leaves = [...editor.querySelectorAll('[data-text="true"]')].map(node => node.firstChild).filter(node => node?.nodeType === Node.TEXT_NODE);
  if (leaves.length) {
    const range = document.createRange();
    range.setStart(leaves[0], 0);
    range.setEnd(leaves.at(-1), leaves.at(-1).textContent.length);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }
}
return true;`;
}

function draftApiCheck(id, article, uploaded) {
  return `const res = await fetch(${JSON.stringify(`${ZHIHU}/api/articles/${id}/draft`)}, { credentials: 'include' });
if (!res.ok) return { ok: false, status: res.status };
const data = await res.json();
const content = typeof data.content === 'string' ? data.content : '';
const imgCount = (content.match(/<img\\b/gi) || []).length;
const hasMarker = /SYNDICATE_ASSET_\\d+/.test(content);
const titleOk = data.title === ${JSON.stringify(article.title)};
return { ok: titleOk && imgCount >= ${uploaded} && !hasMarker, status: res.status, updated: data.updated ?? 0, imgCount, hasMarker, titleOk };`;
}

function nudgeTitleAutosave(id, expectedTitle) {
  return `${guardedEditor(id, false)}
const current = ${JSON.stringify(expectedTitle)};
Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(title, current + ' ');
title.dispatchEvent(new Event('input', { bubbles: true }));
await new Promise((resolve) => setTimeout(resolve, 1200));
Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(title, current);
title.dispatchEvent(new Event('input', { bubbles: true }));
return true;`;
}
function clearSelection(id, requireVisible = true) {
  return `${guardedEditor(id, requireVisible)}
if (!editor.innerText.trim() && !editor.querySelector('figure,img,table')) return true;
const event = new ClipboardEvent('cut', { clipboardData: new DataTransfer(), bubbles: true, cancelable: true, composed: true });
editor.dispatchEvent(event);
return event.defaultPrevented;`;
}

function pasteHtml(id, article, requireVisible = true) {
  return `${guardedEditor(id, requireVisible)}
const html = ${JSON.stringify(article.html)};
const transfer = new DataTransfer();
transfer.setData('text/html', html);
transfer.setData('text/plain', new DOMParser().parseFromString(html, 'text/html').body.textContent);
const event = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true, composed: true });
editor.dispatchEvent(event);
return event.defaultPrevented;`;
}

function selectImage(id, marker, requireVisible = true) {
  return `${guardedEditor(id, requireVisible)}
const marker = ${JSON.stringify(marker)};
const leaves = [...editor.querySelectorAll('[data-text="true"]')].filter(node => node.textContent.match(/SYNDICATE_ASSET_\\d+/g)?.includes(marker));
if (leaves.length !== 1) return false;
const leaf = leaves[0].firstChild;
const offset = leaf?.textContent.indexOf(marker) ?? -1;
if (offset < 0 || leaf.nodeType !== Node.TEXT_NODE) return false;
editor.focus();
const range = document.createRange();
range.setStart(leaf, offset);
range.setEnd(leaf, offset + marker.length);
getSelection().removeAllRanges();
getSelection().addRange(range);
return getSelection().toString() === marker;`;
}

function pasteImage(id, asset, requireVisible = true) {
  return `${guardedEditor(id, requireVisible)}
const marker = ${JSON.stringify(asset.marker)};
if (getSelection().toString() !== marker) return false;
const file = new File([Uint8Array.from(atob(${JSON.stringify(asset.base64)}), c => c.charCodeAt(0))],
  ${JSON.stringify(asset.filename)}, { type: ${JSON.stringify(asset.mime)} });
const transfer = new DataTransfer();
transfer.items.add(file);
const event = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true, composed: true });
editor.dispatchEvent(event);
return event.defaultPrevented;`;
}

function undoFailedUpload(id, uploaded, requireVisible = true) {
  return `${guardedEditor(id, requireVisible)}
const figures = [...editor.querySelectorAll('figure')].filter(figure => figure.querySelector('img'));
const failed = figures.at(-1);
const undo = [...document.querySelectorAll('button[aria-label="撤销"]')].filter(button => !button.disabled && button.getClientRects().length);
if (figures.length !== ${uploaded + 1} || undo.length !== 1 || !failed?.querySelector('img')?.src.startsWith('blob:') ||
    !failed.querySelector('.Editable-imageUploader-status.is-error')) return false;
undo[0].click();
return true;`;
}

const hostedImage = ({ url, loaded }) => loaded && /^https:\/\/(?:[^/]+\.zhimg\.com|pic(?:-private)?\.zhihu\.com)\//.test(url ?? '');

/** 将 chrome-cdp.js 的 session 适配为与 Safari MCP 同协议的传输层（后台标签页、零焦点抢占）。 */
export function createChromeCdpMcpTransport({ session } = {}) {
  if (!session) throw new CliError('createChromeCdpMcpTransport 需要提供 session');
  let activeTab = null;

  return {
    isChromeCdp: true,
    session,
    notify() {},
    async request(method, params = {}) {
      if (method === 'initialize') {
        return { protocolVersion: '2024-11-05' };
      }
      if (method !== 'tools/call') {
        throw new CliError(`Chrome CDP 适配器不支持的 MCP 方法：${method}`);
      }
      const { name, arguments: args = {} } = params;
      if (name === 'create_tab') {
        const handle = await session.openTab(args.url ?? 'about:blank', { background: true });
        activeTab = handle;
        return { structuredContent: { handle } };
      }
      if (name === 'switch_tab') {
        await session.selectTab(args.handle);
        activeTab = args.handle;
        return { structuredContent: {} };
      }
      if (name === 'close_tab') {
        if (args.handle) await session.closeTab(args.handle);
        if (activeTab === args.handle) activeTab = null;
        return { structuredContent: {} };
      }
      if (name === 'evaluate_javascript') {
        const expr = String(args.expression ?? '');
        // Safari MCP 允许顶层 return 语句；包裹为 async IIFE 以兼容 CDP Runtime.evaluate。
        const value = await session.evaluate(`(async () => { ${expr} })()`, activeTab);
        return { structuredContent: value };
      }
      throw new CliError(`Chrome CDP 适配器不支持的工具：${name}`);
    },
    async close() {
      await session.close?.();
    },
  };
}

export function createZhihuClient({ transport = createSafariMcpTransport(), renderMermaid, renderSvg, publishSettings = null, timeout = 180_000,
  interval = 900, notify = (message) => console.error(message) } = {}) {
  const isChromeCdp = Boolean(transport?.isChromeCdp);
  const requireVisible = !isChromeCdp;
  let initialized;
  let writer;
  let reader;
  const expected = new WeakMap();

  async function tool(name, args = {}) {
    initialized ??= (async () => {
      const result = await transport.request('initialize', { protocolVersion: '2024-11-05', capabilities: {},
        clientInfo: { name: 'laststand-syndicate', version: '0.1.0' } });
      if (result?.protocolVersion !== '2024-11-05') throw new CliError('Safari MCP 协议版本不兼容');
      await transport.notify('notifications/initialized');
    })();
    await initialized;
    return unwrapResult(await transport.request('tools/call', { name, arguments: args }));
  }

  const evaluate = (expression) => tool('evaluate_javascript', { expression });
  const page = () => evaluate(readPage);
  const selectTab = (handle) => tool('switch_tab', { handle });

  async function openTab(url) {
    const result = await tool('create_tab', { url });
    if (!result?.handle) throw new CliError('Safari MCP 未返回标签页 ID');
    await selectTab(result.handle);
    return result.handle;
  }

  async function closeTab(handle) {
    await tool('close_tab', { handle });
  }

  async function waitFor(test, message, { duration = timeout, login = false, foreground = false, allowTimeout = false, explain } = {}) {
    const requireForeground = foreground && !isChromeCdp;
    const end = Date.now() + duration;
    let prompted = false;
    let last;
    do {
      const value = await page();
      last = value;
      if (value && typeof value === 'object') {
        pageError(value);
        if (test(value) && (!requireForeground || value.visible)) return value;
        if (!prompted && (login && value.login || requireForeground && value.editor && !value.visible)) {
          if (value.login && isChromeCdp) {
            try { await transport.session.bringToFront?.(writer); } catch { /* ignore */ }
          }
          notify(value.login
            ? (isChromeCdp ? '请在独立 Chrome 窗口中登录知乎，命令会继续等待。' : '请在 Safari 中登录知乎，命令会继续等待。')
            : '请将当前知乎编辑页切到 Safari 前台。');
          prompted = true;
        }
      }
      if (Date.now() < end) await pause(interval);
    } while (Date.now() < end);
    if (allowTimeout) return null;
    const detail = explain ? sampleSummary(last, explain(last)) : '';
    throw new CliError(detail ? `${message}；${detail}` : message);
  }

  async function openEditor(id) {
    if (writer) await closeTab(writer);
    if (isChromeCdp && id && typeof transport.session?.listTabs === 'function') {
      const targetUrl = zhihuUrl(id, false);
      const staleTabs = (await transport.session.listTabs().catch(() => []))
        .filter((tab) => tab.url && tab.url.replace(/\/$/, '') === targetUrl.replace(/\/$/, ''));
      for (const tab of staleTabs) {
        try { await transport.session.closeTab(tab.id); } catch { /* ignore */ }
      }
    }
    writer = await openTab(id ? zhihuUrl(id, false) : `${ZHIHU}/write`);
    const ready = await waitFor((value) => value.editor && (id ? value.id === id : value.url === `${ZHIHU}/write`),
      isChromeCdp
        ? '知乎编辑页未就绪，请检查独立 Chrome 登录态与文章归属'
        : '知乎编辑页未就绪，请检查登录、文章归属和 Safari 前台状态',
      { login: true, foreground: true });
    if (isChromeCdp && id) {
      const hydrateEnd = Date.now() + Math.min(timeout, 8_000);
      while (Date.now() < hydrateEnd) {
        const hydrated = await evaluate(
          `return performance.getEntriesByType('resource').some((entry) => entry.name.includes(${JSON.stringify(`/api/articles/${id}/draft`)}));`,
        );
        if (hydrated) {
          await pause(Math.min(interval, 600));
          return await evaluate(readPage) ?? ready;
        }
        await pause(Math.min(interval, 300));
      }
    }
    return ready;
  }

  async function waitForDraftSavedViaApi(id, article, uploaded, { allowNudge = false } = {}) {
    const start = Date.now();
    const end = start + Math.min(timeout, 90_000);
    let nudged = false;
    let last = null;
    while (true) {
      const check = await evaluate(draftApiCheck(id, article, uploaded));
      last = check;
      if (check?.ok) return check;
      if (allowNudge && !nudged && Date.now() - start >= Math.min(interval * 5, 4_500)) {
        nudged = true;
        await evaluate(nudgeTitleAutosave(id, article.title));
      }
      if (Date.now() >= end) break;
      await pause(Math.max(Math.min(interval, 1_000), 250));
    }
    throw new CliError(`知乎草稿接口尚未确认保存（${JSON.stringify(last)}）`);
  }

  async function inspectPublic(id, { sourceUrl } = {}) {
    if (reader) await closeTab(reader);
    reader = await openTab(zhihuUrl(id));
    // 同一份采样同时给出就绪判定与失败原因，避免把编辑页误收为正式页。
    const check = (item) => {
      const evidence = publicPageEvidence(item, id);
      if (evidence.kind === 'missing') return { ok: true, evidence };
      if (evidence.kind === 'ready' && sourceUrl && !item.shape.links.includes(sourceUrl)) {
        return { ok: false, evidence: { ...evidence, kind: 'incomplete', reason: '正文缺少原文回链' } };
      }
      return { ok: evidence.kind === 'ready', evidence };
    };
    const value = await waitFor(
      (item) => check(item).ok,
      `知乎正式页未能回读 ${id}`,
      { duration: Math.min(timeout, 35_000), explain: (item) => check(item).evidence },
    );
    return publicPageEvidence(value, id).kind === 'missing' ? null : projected(value, id, false);
  }

  async function matches(snapshot, article) {
    if (!snapshot?.shape || snapshot.title !== article.title) return false;
    if (!expected.has(article)) {
      const shape = await evaluate(`${contentShape.toString()}
return contentShape(new DOMParser().parseFromString(${JSON.stringify(article.html)}, 'text/html').body);`);
      if (!shape) throw new CliError('无法核对知乎预览');
      expected.set(article, shape);
    }
    const { images, markers, ...actual } = snapshot.shape;
    const { images: direct, markers: _expectedMarkers, ...preview } = expected.get(article);
    return markers === 0 && JSON.stringify(actual) === JSON.stringify(preview)
      && images.length === direct.length + (article.assets?.length ?? 0) && images.every(hostedImage);
  }

  async function applySettingsOnTab(id, { coverFile, aiDeclaration = false, enableGift = false, topics = [] } = {}) {
    if (!isChromeCdp) return { skipped: true, reason: 'non-cdp' };
    const session = transport.session;
    if (!writer) await openEditor(id);
    await selectTab(writer);
    const summary = { cover: false, aiDeclaration: false, gift: false, topics: [] };

    const readMeta = () => evaluate(`const res = await fetch(${JSON.stringify(`${ZHIHU}/api/articles/${id}/draft`)}, { credentials: 'include' });
if (!res.ok) return null;
const data = await res.json();
return { title_image: data.title_image || '', can_reward: Boolean(data.can_reward), topics: (data.topics || []).map((t) => t.name) };`);

    let meta = await readMeta();

    // 1. 封面图（若尚未设置）
    if (coverFile && !meta?.title_image && typeof session?.setFileInputFiles === 'function') {
      await session.setFileInputFiles('input.UploadPicture-input[type="file"]', [coverFile], writer);
      await evaluate(`const inp = document.querySelector('input.UploadPicture-input[type="file"]');
if (!inp) return false;
inp.dispatchEvent(new Event('change', { bubbles: true }));
return true;`);
      const deadline = Date.now() + Math.min(timeout, 20_000);
      while (Date.now() < deadline) {
        meta = await readMeta();
        if (meta?.title_image) { summary.cover = true; break; }
        await pause(Math.max(Math.min(interval, 600), 200));
      }
    } else if (meta?.title_image) {
      summary.cover = true;
    }

    // 2. 创作声明（仅当当前为「无声明」且封面由 AI 生成时选择「包含 AI 辅助创作」）
    if (aiDeclaration) {
      summary.aiDeclaration = Boolean(await evaluate(`const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const row = [...document.querySelectorAll('label')].find((l) => l.innerText.includes('创作声明'))?.parentElement;
if (row?.innerText?.includes('包含 AI 辅助创作')) return true;
const btn = row?.querySelector('button[type="button"]') || [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '无声明');
if (!btn) return false;
btn.click();
await sleep(500);
const aiOpt = [...document.querySelectorAll('button.Select-option, [role=option], .Popover-content button')]
  .find((e) => /包含 AI 辅助创作/.test(e.innerText || ''));
if (!aiOpt) { btn.click(); return false; }
aiOpt.click();
await sleep(500);
return Boolean(row?.innerText?.includes('包含 AI 辅助创作') || document.body.innerText.includes('包含 AI 辅助创作'));`));
    }

    // 3. 送礼物设置（对应原创文章）
    if (enableGift) {
      if (meta?.can_reward) {
        summary.gift = true;
      } else {
        await evaluate(`const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const label = [...document.querySelectorAll('label')].find((l) => l.innerText.trim() === '开启送礼物');
if (!label) return false;
label.click();
await sleep(300);
const radio = label.parentElement?.querySelector('input[type="radio"]');
if (radio && !radio.checked) { radio.click(); await sleep(300); }
const modal = [...document.querySelectorAll('[role=dialog], .Modal')].find((m) => m.innerText.includes('开启送礼物'));
const confirmBtn = [...(modal?.querySelectorAll('button') || [])].find((b) => b.innerText.trim() === '确定');
if (confirmBtn) { confirmBtn.click(); await sleep(400); }
return true;`);
        const deadline = Date.now() + Math.min(timeout, 10_000);
        while (Date.now() < deadline) {
          meta = await readMeta();
          if (meta?.can_reward) { summary.gift = true; break; }
          await pause(Math.max(Math.min(interval, 500), 200));
        }
      }
    }

    // 4. 文章话题（保留知乎自动推荐的话题，按严格精确匹配补齐至上限 3 个，绝不误选书籍类）
    const existing = new Set((meta?.topics ?? []).map((t) => String(t).trim().toLowerCase()));
    const candidates = topics.map((t) => String(t).trim()).filter((t) => t && t !== '原创' && !existing.has(t.toLowerCase()));
    if (existing.size < 3 && candidates.length) {
      const added = await evaluate(`const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const existing = new Set(${JSON.stringify([...existing])});
const candidates = ${JSON.stringify(candidates)};
const added = [];
for (const q of candidates) {
  if (existing.size >= 3) break;
  const addBtn = [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === '添加话题');
  if (addBtn) { addBtn.click(); await sleep(200); }
  const search = document.querySelector('input[aria-label="搜索话题"]');
  if (!search) break;
  search.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, q);
  search.dispatchEvent(new Event('input', { bubbles: true }));
  await sleep(600);
  const exact = [...document.querySelectorAll('[role=option], .Popover-content button, .Popover-content li, [class*=Topic] button')]
    .find((e) => (e.innerText || '').trim().split('\\n')[0].trim().toLowerCase() === q.toLowerCase());
  if (exact) {
    exact.click();
    existing.add(q.toLowerCase());
    added.push(q);
    await sleep(400);
  }
}
return added;`);
      if (Array.isArray(added)) summary.topics = added;
      await pause(Math.min(interval, 1_000));
      meta = await readMeta();
    }
    summary.finalTopics = meta?.topics ?? [];
    return summary;
  }

  return {
    async createDraft(title) {
      let initial;
      try { initial = await openEditor(); }
      catch (error) { error.code ??= 'ZHIHU_BEFORE_CREATE'; throw error; }
      if (initial.id || initial.title || initial.shape?.text) {
        throw Object.assign(new CliError('知乎新建编辑页已有稿件，请先核对'), { code: 'ZHIHU_BEFORE_CREATE' });
      }
      const written = await evaluate(`${guardedEditor(null, requireVisible)}
if (title.value || editor.innerText.trim()) return false;
${setTitle(title)}
return true;`);
      if (!written) throw Object.assign(new CliError('知乎新建编辑页已变化'), { code: 'ZHIHU_BEFORE_CREATE' });
      const assigned = await waitFor((value) => value.editor && value.id && value.title === title,
        '知乎新建结果待核对，尚未取得草稿 ID');
      return assigned.id;
    },

    async writeDraft(id, article, { update = false } = {}) {
      const initial = await openEditor(id);
      if (initial.published !== update) throw new CliError('知乎编辑页发布状态与操作不匹配');
      if (isChromeCdp) {
        const hasExisting = (value) => Boolean(value?.shape?.text || value?.shape?.images?.length || value?.shape?.tables?.length);
        let cleared = !hasExisting(initial);
        for (let attempt = 0; !cleared && attempt < 2; attempt++) {
          const point = await evaluate(`${guardedEditor(id, requireVisible)}
editor.scrollIntoView({ block: 'center' });
const rect = editor.getBoundingClientRect();
return { x: Math.round(rect.left + Math.min(40, Math.max(rect.width / 2, 1))), y: Math.round(rect.top + Math.min(40, Math.max(rect.height / 2, 1))) };`);
          if (point && typeof point === 'object' && typeof transport.session?.clickAt === 'function') {
            await transport.session.clickAt(point.x, point.y, writer);
            await pause(Math.min(interval, 150));
          }
          if (!await evaluate(selectBody(id, article, requireVisible))) throw new CliError('无法选中知乎正文');
          // Draft.js updates its clipboard selection asynchronously through selectionchange.
          await pause(Math.min(interval, 450));
          await evaluate(clearSelection(id, requireVisible));
          cleared = Boolean(await waitFor(
            (value) => value.id === id && value.editor && !hasExisting(value),
            '知乎旧草稿未清空',
            { duration: Math.min(timeout, 4_000), allowTimeout: true },
          ));
        }
        if (!cleared) throw new CliError('知乎旧草稿清空失败，中止粘贴以免叠加旧图');
      } else {
        if (!await evaluate(selectBody(id, article, requireVisible))) throw new CliError('无法选中知乎正文');
        // Draft.js updates its clipboard selection asynchronously through selectionchange.
        await pause(Math.min(interval, 450));
      }
      if (!await evaluate(pasteHtml(id, article, requireVisible))) throw new CliError('知乎编辑器未接收正文');
      let uploaded = 0;
      for (const entry of article.assets ?? []) {
        let asset = entry;
        if (entry.kind === 'mermaid') {
          if (!renderMermaid) throw new CliError('知乎 Mermaid 渲染器不可用');
          try {
            asset = { ...entry, mime: 'image/png', filename: `${entry.marker}.png`,
              base64: await renderMermaid(entry.source, { openTab, evaluate, closeTab }) };
          } finally {
            await selectTab(writer);
          }
        } else if (entry.kind === 'svg') {
          if (!renderSvg) throw new CliError('知乎 SVG 渲染器不可用');
          try {
            asset = { ...entry, mime: 'image/png', filename: `${entry.marker}.png`,
              base64: await renderSvg(entry.source) };
          } finally {
            await selectTab(writer);
          }
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          await waitFor((value) => value.id === id && value.editor, '请切回知乎编辑页后再上传', { foreground: true });
          if (!await evaluate(selectImage(id, entry.marker, requireVisible))) throw new CliError(`无法选中知乎图片占位 ${entry.marker}`);
          await pause(Math.min(interval, 450));
          if (!await evaluate(pasteImage(id, asset, requireVisible))) throw new CliError(`知乎未接收图片 ${entry.marker}`);
          const result = await waitFor((value) => value.id === id && (value.failedUpload ||
            value.shape?.images.filter(hostedImage).length === uploaded + 1 && value.shape.markers === article.assets.length - uploaded - 1),
          `知乎图片 ${entry.marker} 上传未完成`);
          if (!result.failedUpload) break;
          if (attempt || !await evaluate(undoFailedUpload(id, uploaded, requireVisible))) throw new CliError(`知乎图片 ${entry.marker} 上传失败`);
          await waitFor((value) => value.id === id && value.shape?.images.length === uploaded
            && value.shape.markers === article.assets.length - uploaded,
          `知乎未恢复图片占位 ${entry.marker}`);
          // 知乎图片异步处理可能略晚于前端 8 次轮询超时完成，退避后再重试可命中去重后的 success 状态。
          await pause(Math.min(interval * 6, 6_000));
        }
        uploaded++;
      }
      let staged;
      if (isChromeCdp) {
        staged = await waitFor((value) => value.id === id && value.editor && value.title === article.title
          && value.shape?.images.filter(hostedImage).length >= uploaded && value.shape.markers === 0,
        '知乎编辑稿尚未就绪');
        await waitForDraftSavedViaApi(id, article, uploaded, { allowNudge: true });
      } else {
        staged = await waitFor((value) => value.id === id && value.editor && value.saved && value.title === article.title,
          '知乎尚未显示草稿已保存');
      }
      if (!await matches(projected(staged, id), article)) throw new CliError('知乎当前编辑稿与预览不一致');
      const previousTab = writer;
      const readbackTab = await openTab(zhihuUrl(id, false));
      const restored = await waitFor((value) => value.id === id && value.editor && value.title === article.title
        && (isChromeCdp || value.saved)
        && value.shape?.images.filter(hostedImage).length >= uploaded
        && value.shape?.text?.length > 0,
      '知乎草稿重新打开后未完成回读');
      const snapshot = projected(restored, id);
      if (!await matches(snapshot, article)) throw new CliError('知乎草稿重新打开后与预览不一致');
      writer = readbackTab;
      await closeTab(previousTab);
      await selectTab(writer);
      return snapshot;
    },

    async publish(id, article, { update = false, settings } = {}) {
      if (!writer) await openEditor(id);
      await selectTab(writer);
      const current = await waitFor((value) => value.id === id && value.editor && (isChromeCdp || value.saved) && !value.busy,
        '知乎编辑页尚未保存或提交仍在进行', { foreground: true });
      if (isChromeCdp) {
        await waitForDraftSavedViaApi(id, article, article.assets?.length ?? 0, { allowNudge: false });
      }
      if (current.published !== update || !await matches(projected(current, id), article)) {
        throw new CliError('知乎提交前的编辑稿与预览不一致');
      }
      if (isChromeCdp && (settings || publishSettings)) {
        // 知乎草稿页刷新后会重置「创作声明」，因此在点击发布/更新前再次确保设置处于选中态。
        await applySettingsOnTab(id, settings ?? publishSettings);
      }
      const label = update ? '更新' : '发布';
      if (!await evaluate(`${guardedEditor(id, requireVisible)}
const buttons = [...document.querySelectorAll('button')].filter(button => button.innerText.trim() === ${JSON.stringify(label)} && !button.disabled && button.getClientRects().length);
if (buttons.length !== 1) return false;
buttons[0].click();
return true;`)) throw new CliError(`知乎${label}按钮未就绪`);
      // 知乎可能留在编辑页。短暂等待提示后，独立检查文章地址。
      await waitFor((value) => value.id === id && value.published && !value.editor && value.shape,
        '知乎提交等待超时，请先回读正式页', { duration: Math.min(timeout, 12_000), allowTimeout: true });
      const verified = await inspectPublic(id);
      if (!await matches(verified, article)) throw new CliError('知乎正式页与预览不一致，提交待核对');
      return verified;
    },

    async inspect(id, { publicOnly = false, sourceUrl } = {}) {
      if (publicOnly) return inspectPublic(id, { sourceUrl });
      const editor = await openEditor(id);
      if (!editor.published) return projected(editor, id);
      const published = await inspectPublic(id, { sourceUrl });
      if (!published) throw new CliError('知乎已发布条目无法在正式页回读');
      return { ...published, owned: true };
    },
    async applySettings(id, settings) {
      return applySettingsOnTab(id, settings);
    },
    matches,
    async close() {
      if (isChromeCdp) {
        if (reader) { try { await closeTab(reader); } catch { /* ignore */ } reader = undefined; }
        if (writer) { try { await closeTab(writer); } catch { /* ignore */ } writer = undefined; }
      }
      await transport.close?.();
    },
  };
}
