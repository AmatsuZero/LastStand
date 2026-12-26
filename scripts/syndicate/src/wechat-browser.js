// 微信公众号后台（mp.weixin.qq.com）浏览器适配器。
// 所有 DOM 选择器集中定义在顶部 SELECTORS 常量中，便于真机验收时单点调整。
// 会话 token= 严格仅驻留内存，绝不写入 DraftSnapshot、磁盘或状态文件。

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { CliError, parseWechatAppMsgId } from './args.js';

export const WECHAT_ORIGIN = 'https://mp.weixin.qq.com';

// 单点集中维护 mp.weixin.qq.com 全部 DOM 选择器。
export const SELECTORS = {
  editor: '#js_editor .ProseMirror, .ProseMirror[contenteditable="true"], [contenteditable="true"].edui-body-container, #js_editor [contenteditable="true"]',
  title: '#title, input[name="title"], textarea[name="title"], input[placeholder*="请在这里输入标题"], textarea[placeholder*="请在这里输入标题"]',
  author: '#author, input[name="author"], input[placeholder*="请输入作者"]',
  digest: '#js_description, textarea[name="digest"], textarea[placeholder*="选填"]',
  coverInput: '.js_cover_btn_area input[type="file"], #js_cover_area input[type="file"]',
  coverPreview: '.js_cover_preview_new img, .appmsg_cover_preview img, #js_cover_preview img, .js_cover_preview[style*="background-image"], .appmsg_cover_preview[style*="background-image"]',
  imageInput: '#js_editor input[type="file"][accept*="image"], .edui-for-insertimage input[type="file"]',
  saveButton: '#js_submit button, #js_submit, button.js_submit',
  draftItem: '.weui-desktop-card__inner, .appmsg_item, .js_draft_item',
  draftLink: 'a[href*="appmsgid="]',
  draftTitle: '.weui-desktop-mass-appmsg__title, .appmsg_title, .js_title',
  notices: '.weui-desktop-dialog, .weui-desktop-toast, .dialog_bd, .weui-desktop-msg, [role="alert"], [role="dialog"], .page_error',
  securityDialog: '.verify_box, #verifycode, .captcha, img[src*="verifycode"]',
};

const EDIT_PATH = '/cgi-bin/appmsg';
const DRAFT_LIST_TYPE = '77';
const DEFAULT_TIMEOUT = 90_000;
const DEFAULT_INTERVAL = 1_000;

const BLOCK_CODES = new Set(['WECHAT_RATE_LIMIT', 'WECHAT_SECURITY_CHECK']);
const RATE_LIMIT_RE = /\b429\b|操作(?:过于|太)?频繁|请求(?:过于|太)?频繁|保存(?:过于|太)?频繁|频率(?:过高|限制)|系统繁忙|rate limit/i;
const SECURITY_CHECK_RE = /安全验证|验证码|身份验证|请完成验证|滑动验证|扫码验证|环境异常|账号.{0,12}(?:异常|受限|封禁)|风险提示|captcha/i;
const MISSING_DRAFT_RE = /该草稿不存在|内容已删除|参数错误|文章不存在|找不到该内容|draft not found/i;
const SAVED_CONFIRM_RE = /已保存|保存成功|草稿已保存/;
const ASSET_MARKER_RE = /SYNDICATE_ASSET_\d+/g;
const LOGIN_PATHS = new Set(['/', '/cgi-bin/loginpage']);

const HTML_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function normalizeText(value) {
  return String(value ?? '').replace(/[\s\u200b\u200c\u200d\ufeff]/g, '');
}

function redactToken(text) {
  return String(text ?? '').replace(/([?&]token=)[^&\s"'#]+/gi, '$1[REDACTED]');
}

function stripImageQuery(url) {
  if (typeof url !== 'string' || !url) return '';
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/)[0];
  }
}

function isWechatImageUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'mmbiz.qpic.cn';
  } catch {
    return false;
  }
}

function isLoadedWechatImage(img) {
  return Boolean(img && img.loaded === true && isWechatImageUrl(img.url));
}

function decodeHtmlEntities(input) {
  return String(input ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (Object.hasOwn(HTML_ENTITIES, lower)) return HTML_ENTITIES[lower];
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

function stripTags(html) {
  return decodeHtmlEntities(String(html ?? '').replace(/<[^>]+>/g, ''));
}

function extractHtmlShape(html) {
  const cleaned = String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

  const headings = [...cleaned.matchAll(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi)]
    .map((m) => normalizeText(stripTags(m[1])));

  const tables = [...cleaned.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)].map((t) =>
    [...t[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) =>
      [...r[1].matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)].map((c) =>
        normalizeText(stripTags(c[1])),
      ),
    ),
  );

  const code = [...cleaned.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi)]
    .map((m) => normalizeText(stripTags(m[1])));

  const images = [...cleaned.matchAll(/<img\b([^>]*)>/gi)].map((m) => {
    const attrs = m[1];
    const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const dataSrcMatch = attrs.match(/\bdata-src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const src = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '') : '';
    const dataSrc = dataSrcMatch ? (dataSrcMatch[1] ?? dataSrcMatch[2] ?? dataSrcMatch[3] ?? '') : '';
    const url = /^https?:\/\//.test(src) ? src : (dataSrc || src);
    return { url: stripImageQuery(url), loaded: true };
  });

  const rawText = stripTags(cleaned);
  const markers = (rawText.match(ASSET_MARKER_RE) ?? []).length;
  const text = normalizeText(rawText).replace(ASSET_MARKER_RE, '');

  return {
    text,
    markers,
    links: [],
    headings,
    tables,
    code,
    images,
  };
}

function projectDomShape(root) {
  const normalized = (value) => String(value ?? '').replace(/[\s\u200b\u200c\u200d\ufeff]/g, '');
  const stripQuery = (url) => {
    if (typeof url !== 'string' || !url) return '';
    try {
      const parsed = new URL(url);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return url.split(/[?#]/)[0];
    }
  };
  const clone = typeof root.cloneNode === 'function' ? root.cloneNode(true) : root;
  const findImages = (node) => [...node.querySelectorAll('img')];
  const images = findImages(root).map((node) => {
    if (node.loading === 'lazy') node.loading = 'eager';
    const src = node.currentSrc || node.getAttribute?.('src') || '';
    const dataSrc = node.getAttribute?.('data-src') || '';
    const url = /^https?:\/\//.test(src) ? src : (dataSrc || src);
    return {
      url: stripQuery(url),
      loaded: Boolean(node.complete && node.naturalWidth > 0),
      width: Number(node.getAttribute?.('width') || node.naturalWidth || 0),
      height: Number(node.getAttribute?.('height') || node.naturalHeight || 0),
    };
  });
  const links = [...clone.querySelectorAll('a[href]')].map((node) => {
    try {
      return new URL(node.getAttribute?.('href') || node.href, location.href).href;
    } catch {
      return node.getAttribute?.('href') || '';
    }
  }).filter(Boolean);
  const rawText = clone.textContent ?? '';
  const markers = (rawText.match(/SYNDICATE_ASSET_\d+/g) ?? []).length;
  const positionedText = normalized(rawText);
  return {
    text: positionedText.replace(/SYNDICATE_ASSET_\d+/g, ''),
    markers,
    links,
    headings: [...clone.querySelectorAll('h1,h2,h3,h4,h5,h6')].map((node) => normalized(node.textContent)),
    tables: [...clone.querySelectorAll('table')].map((table) =>
      [...(table.rows ?? [])].map((row) =>
        [...(row.cells ?? [])].map((cell) => normalized(cell.textContent)),
      ),
    ),
    code: [...clone.querySelectorAll('pre')]
      .filter((node) => !node.parentElement?.closest?.('pre'))
      .map((node) => normalized(node.textContent)),
    images,
  };
}

/** 从已登录的微信公众号后台 URL 中提取会话 token（仅驻留内存），登录页或非微信域返回 null。 */
export function extractToken(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin !== WECHAT_ORIGIN) return null;
  if (LOGIN_PATHS.has(parsed.pathname)) return null;
  const token = (parsed.searchParams.get('token') ?? '').trim();
  return token || null;
}

/** 在内存中构造微信公众号图文编辑页 URL（禁止写入磁盘、日志或 DraftSnapshot）。 */
export function buildEditUrl(token, appmsgid) {
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!cleanToken) {
    throw new CliError('缺少微信公众号会话 token');
  }
  const params = new URLSearchParams({
    t: 'media/appmsg_edit_v2',
    action: 'edit',
    isNew: appmsgid !== undefined && appmsgid !== null && appmsgid !== '' ? '0' : '1',
    type: '10',
    createType: '0',
  });
  if (appmsgid !== undefined && appmsgid !== null && appmsgid !== '') {
    params.set('appmsgid', parseWechatAppMsgId(String(appmsgid)));
  }
  params.set('token', cleanToken);
  params.set('lang', 'zh_CN');
  return `${WECHAT_ORIGIN}${EDIT_PATH}?${params.toString()}`;
}

function buildDraftListUrl(token) {
  const params = new URLSearchParams({
    begin: '0',
    count: '20',
    type: DRAFT_LIST_TYPE,
    action: 'list_card',
    token,
    lang: 'zh_CN',
  });
  return `${WECHAT_ORIGIN}${EDIT_PATH}?${params.toString()}`;
}

function buildPublicDraftRefUrl(appmsgid) {
  const params = new URLSearchParams({
    t: 'media/appmsg_edit_v2',
    action: 'edit',
    appmsgid: parseWechatAppMsgId(String(appmsgid)),
  });
  return `${WECHAT_ORIGIN}${EDIT_PATH}?${params.toString()}`;
}

/** 规范化 DOM 根节点、shape 对象或 DraftSnapshot 的内容投影，剥离零宽字符与图片查询参数。 */
export function wechatContentShape(rootOrSnapshot) {
  if (!rootOrSnapshot || typeof rootOrSnapshot !== 'object') {
    return { text: '', markers: 0, links: [], headings: [], tables: [], code: [], images: [] };
  }
  if (typeof rootOrSnapshot.querySelectorAll === 'function') {
    return projectDomShape(rootOrSnapshot);
  }
  const raw = rootOrSnapshot.shape && typeof rootOrSnapshot.shape === 'object'
    ? rootOrSnapshot.shape
    : rootOrSnapshot;
  const rawText = String(raw.text ?? '');
  const markerMatches = rawText.match(ASSET_MARKER_RE) ?? [];
  const markers = Math.max(Number(raw.markers ?? 0) || 0, markerMatches.length);
  return {
    text: normalizeText(rawText).replace(ASSET_MARKER_RE, ''),
    markers,
    links: Array.isArray(raw.links) ? raw.links.map((item) => String(item)) : [],
    headings: Array.isArray(raw.headings) ? raw.headings.map(normalizeText) : [],
    tables: Array.isArray(raw.tables)
      ? raw.tables.map((rows) =>
          Array.isArray(rows)
            ? rows.map((cells) => (Array.isArray(cells) ? cells.map(normalizeText) : []))
            : [],
        )
      : [],
    code: Array.isArray(raw.code) ? raw.code.map(normalizeText) : [],
    images: Array.isArray(raw.images)
      ? raw.images.map((img) => {
          if (typeof img === 'string') return { url: stripImageQuery(img), loaded: true };
          return {
            url: stripImageQuery(img?.url ?? ''),
            loaded: Boolean(img?.loaded),
            ...(img?.width !== undefined ? { width: Number(img.width) || 0 } : {}),
            ...(img?.height !== undefined ? { height: Number(img.height) || 0 } : {}),
          };
        })
      : [],
  };
}

/** 计算微信公众号草稿内容指纹；mmbiz.qpic.cn 图片 URL 在哈希前剥离 query 与 fragment。 */
export function wechatFingerprint({ title = '', digest = '', author = '', shape, hasCover = false } = {}) {
  const normalized = wechatContentShape(shape);
  const payload = {
    title: normalizeText(title),
    digest: normalizeText(digest),
    author: normalizeText(author),
    hasCover: Boolean(hasCover),
    text: normalized.text,
    markers: normalized.markers,
    headings: normalized.headings,
    tables: normalized.tables,
    code: normalized.code,
    images: normalized.images.map((img) => stripImageQuery(img.url)),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function assertNoBlock(page) {
  if (!page || typeof page !== 'object') return;
  const notices = Array.isArray(page.notices) ? page.notices : [];
  for (const notice of notices) {
    const text = String(notice ?? '').trim();
    if (!text) continue;
    if (RATE_LIMIT_RE.test(text)) {
      const err = new CliError(`微信公众号触发限流：${redactToken(text).slice(0, 200)}`);
      err.code = 'WECHAT_RATE_LIMIT';
      throw err;
    }
    if (SECURITY_CHECK_RE.test(text)) {
      const err = new CliError(`微信公众号触发安全验证：${redactToken(text).slice(0, 200)}`);
      err.code = 'WECHAT_SECURITY_CHECK';
      throw err;
    }
  }
  if (page.securityCheck === true) {
    const err = new CliError('微信公众号触发安全验证或验证码弹窗');
    err.code = 'WECHAT_SECURITY_CHECK';
    throw err;
  }
}

function toSnapshot(page, id) {
  const cleanId = parseWechatAppMsgId(String(id));
  const title = String(page?.title ?? '');
  const digest = String(page?.digest ?? '');
  const author = String(page?.author ?? '');
  const hasCover = Boolean(page?.hasCover);
  const shape = wechatContentShape(page?.shape);
  const snapshot = {
    id: cleanId,
    url: buildPublicDraftRefUrl(cleanId),
    title,
    digest,
    author,
    hasCover,
    shape,
  };
  return { ...snapshot, fingerprint: wechatFingerprint(snapshot) };
}

function buildReadPageExpr() {
  return `(() => {
  // __WECHAT_READ_PAGE__
  const S = ${JSON.stringify(SELECTORS)};
  const project = ${projectDomShape.toString()};
  const isVisible = (el) => Boolean(el && el.getClientRects && el.getClientRects().length > 0);
  const editor = document.querySelector(S.editor);
  const titleEl = document.querySelector(S.title);
  const authorEl = document.querySelector(S.author);
  const digestEl = document.querySelector(S.digest);
  const params = new URLSearchParams(location.search);
  const appmsgid = params.get('appmsgid') || null;
  const pathname = location.pathname;
  const isLogin = location.origin === ${JSON.stringify(WECHAT_ORIGIN)} && (pathname === '/' || pathname === '/cgi-bin/loginpage');
  const isHome = pathname === '/cgi-bin/home';
  const isDraftList = pathname === ${JSON.stringify(EDIT_PATH)} && params.get('type') === ${JSON.stringify(DRAFT_LIST_TYPE)};
  const isEditor = location.origin === ${JSON.stringify(WECHAT_ORIGIN)} && pathname === ${JSON.stringify(EDIT_PATH)} && !isDraftList && Boolean(editor);
  const coverNode = document.querySelector(S.coverPreview);
  const hasCover = Boolean(
    coverNode && (
      (coverNode.tagName === 'IMG' && (coverNode.currentSrc || coverNode.getAttribute('src')) && coverNode.naturalWidth !== 0) ||
      /url\\(/i.test(coverNode.getAttribute('style') || '')
    )
  );
  const notices = [...document.querySelectorAll(S.notices)]
    .filter((node) => isVisible(node))
    .map((node) => (node.innerText || node.textContent || '').trim())
    .filter(Boolean);
  const securityCheck = [...document.querySelectorAll(S.securityDialog)].some((node) => isVisible(node));
  const bodySnippet = (document.body?.innerText || '').slice(0, 600);
  const missing = location.origin === ${JSON.stringify(WECHAT_ORIGIN)} && !isLogin && !isEditor && !isDraftList
    && ${MISSING_DRAFT_RE.toString()}.test(document.title + '\\n' + bodySnippet);
  const saveBtn = document.querySelector(S.saveButton);
  const saving = Boolean(saveBtn && /保存中|提交中/.test((saveBtn.innerText || '').trim()));
  const saveConfirmed = notices.some((t) => ${SAVED_CONFIRM_RE.toString()}.test(t));
  const saved = !saving && !notices.some((t) => /保存失败/.test(t));
  const drafts = isDraftList
    ? [...document.querySelectorAll(S.draftItem)].map((item) => {
        const link = item.querySelector(S.draftLink);
        const href = link?.getAttribute('href') || '';
        const match = href.match(/[?&]appmsgid=([^&]+)/);
        const titleNode = item.querySelector(S.draftTitle);
        return {
          id: match ? decodeURIComponent(match[1]) : '',
          title: (titleNode?.innerText || titleNode?.textContent || '').trim(),
        };
      }).filter((d) => d.id)
    : [];
  return {
    url: location.origin + pathname,
    origin: location.origin,
    pathname,
    href: location.href,
    appmsgid,
    isLogin,
    isHome,
    isEditor,
    isDraftList,
    missing,
    hasCover,
    saved,
    saving,
    saveConfirmed,
    visible: document.visibilityState === 'visible',
    title: titleEl ? String(titleEl.value ?? '') : '',
    author: authorEl ? String(authorEl.value ?? '') : '',
    digest: digestEl ? String(digestEl.value ?? '') : '',
    notices,
    securityCheck,
    drafts,
    shape: editor ? project(editor) : null,
  };
})()`;
}

function buildFillMetadataExpr({ title, author, digest }) {
  return `(() => {
  const S = ${JSON.stringify(SELECTORS)};
  const setVal = (el, val) => {
    if (!el || val === undefined || val === null) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, String(val));
    else el.value = String(val);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  };
  const titleOk = setVal(document.querySelector(S.title), ${JSON.stringify(title)});
  if (${JSON.stringify(author !== undefined && author !== null)}) {
    setVal(document.querySelector(S.author), ${JSON.stringify(author)});
  }
  if (${JSON.stringify(digest !== undefined && digest !== null)}) {
    setVal(document.querySelector(S.digest), ${JSON.stringify(digest)});
  }
  return titleOk;
})()`;
}

function buildPasteHtmlExpr(html) {
  return `(() => {
  const S = ${JSON.stringify(SELECTORS)};
  const editor = document.querySelector(S.editor);
  if (!editor) return false;
  editor.focus();
  const range = document.createRange();
  range.selectNodeContents(editor);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  const html = ${JSON.stringify(html)};
  const plain = new DOMParser().parseFromString(html, 'text/html').body.textContent || '';
  const transfer = new DataTransfer();
  transfer.setData('text/html', html);
  transfer.setData('text/plain', plain);
  const event = new ClipboardEvent('paste', {
    clipboardData: transfer,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  editor.dispatchEvent(event);
  return event.defaultPrevented;
})()`;
}

function buildSelectMarkerExpr(marker) {
  return `(() => {
  const S = ${JSON.stringify(SELECTORS)};
  const editor = document.querySelector(S.editor);
  if (!editor) return false;
  const marker = ${JSON.stringify(marker)};
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const text = node.textContent || '';
    let from = 0;
    let idx;
    while ((idx = text.indexOf(marker, from)) >= 0) {
      const next = text[idx + marker.length] || '';
      if (!/^\\d$/.test(next)) {
        editor.focus();
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + marker.length);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return sel.toString() === marker;
      }
      from = idx + marker.length;
    }
  }
  return false;
})()`;
}

function buildPasteImageExpr({ marker, filename, mime, base64 }) {
  return `(() => {
  const S = ${JSON.stringify(SELECTORS)};
  const editor = document.querySelector(S.editor);
  if (!editor) return false;
  if (getSelection().toString() !== ${JSON.stringify(marker)}) return false;
  const bytes = Uint8Array.from(atob(${JSON.stringify(base64)}), (c) => c.charCodeAt(0));
  const file = new File([bytes], ${JSON.stringify(filename)}, { type: ${JSON.stringify(mime)} });
  const transfer = new DataTransfer();
  transfer.items.add(file);
  const event = new ClipboardEvent('paste', {
    clipboardData: transfer,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  editor.dispatchEvent(event);
  return event.defaultPrevented;
})()`;
}

function buildClickSaveExpr() {
  return `(() => {
  const S = ${JSON.stringify(SELECTORS)};
  const btn = document.querySelector(S.saveButton);
  if (!btn || btn.disabled) return false;
  btn.click();
  return true;
})()`;
}

function matchesExpected(snapshot, expected) {
  if (!snapshot || typeof snapshot !== 'object' || !expected || typeof expected !== 'object') {
    return false;
  }
  if (snapshot.hasCover !== true) return false;
  if (normalizeText(snapshot.title) !== normalizeText(expected.title)) return false;
  if (expected.digest !== undefined && normalizeText(snapshot.digest) !== normalizeText(expected.digest)) {
    return false;
  }
  if (expected.author !== undefined && normalizeText(snapshot.author) !== normalizeText(expected.author)) {
    return false;
  }

  const rawShape = snapshot.shape;
  if (!rawShape || typeof rawShape !== 'object') return false;
  if (Number(rawShape.markers ?? 0) > 0) return false;
  if (/SYNDICATE_ASSET_\d+/.test(String(rawShape.text ?? ''))) return false;

  const actual = wechatContentShape(rawShape);
  const exp = extractHtmlShape(expected.html);
  const assetCount = Number.isInteger(expected.assetCount) ? expected.assetCount : exp.markers;

  if (actual.markers !== 0) return false;
  if (actual.text !== exp.text) return false;
  if (JSON.stringify(actual.headings) !== JSON.stringify(exp.headings)) return false;
  if (JSON.stringify(actual.tables) !== JSON.stringify(exp.tables)) return false;
  if (JSON.stringify(actual.code) !== JSON.stringify(exp.code)) return false;
  if (actual.images.length !== exp.images.length + assetCount) return false;
  if (!actual.images.every(isLoadedWechatImage)) return false;

  return true;
}

export function createWechatClient({
  session,
  timeout = DEFAULT_TIMEOUT,
  interval = DEFAULT_INTERVAL,
  onWaitLogin,
} = {}) {
  if (!session) {
    throw new CliError('createWechatClient 需要提供 session');
  }

  let activeToken = null;
  let tabId = null;
  const readPageExpr = buildReadPageExpr();

  async function callTransport(fn) {
    try {
      return await fn();
    } catch (err) {
      const wrapped = new CliError(redactToken(err?.message ?? String(err)));
      if (err?.code) wrapped.code = err.code;
      throw wrapped;
    }
  }

  async function ensureTab(initialUrl = `${WECHAT_ORIGIN}/`) {
    if (!tabId) {
      tabId = await callTransport(() => session.openTab(initialUrl));
    } else {
      await session.selectTab(tabId);
    }
    return tabId;
  }

  async function readPage(targetTabId = tabId) {
    const raw = await callTransport(() => session.evaluate(readPageExpr, targetTabId));
    if (!raw || typeof raw !== 'object') return null;
    assertNoBlock(raw);
    const token = extractToken(raw.href);
    const { href: _href, ...sanitized } = raw;
    return { ...sanitized, _token: token };
  }

  async function waitFor(predicate, message, { duration = timeout, targetTabId = tabId, code } = {}) {
    const deadline = Date.now() + duration;
    do {
      const page = await readPage(targetTabId);
      if (page && predicate(page)) return page;
      if (Date.now() < deadline && interval > 0) {
        await pause(interval);
      }
    } while (Date.now() < deadline);
    const err = new CliError(redactToken(message));
    if (code) err.code = code;
    throw err;
  }

  async function ensureLogin() {
    if (activeToken) return activeToken;
    await ensureTab(`${WECHAT_ORIGIN}/`);
    const first = await readPage();
    if (first && !first.isLogin && first._token) {
      activeToken = first._token;
      return activeToken;
    }

    await session.bringToFront(tabId);
    await onWaitLogin?.();

    const loggedIn = await waitFor(
      (page) => !page.isLogin && Boolean(page._token),
      '等待微信公众号扫码登录超时',
      { code: 'WECHAT_LOGIN_TIMEOUT' },
    );
    activeToken = loggedIn._token;
    return activeToken;
  }

  async function listDrafts() {
    const token = await ensureLogin();
    await callTransport(() => session.navigate(buildDraftListUrl(token), tabId));
    const page = await waitFor(
      (p) => p.isDraftList,
      '微信公众号草稿箱页面未就绪',
    );
    const seen = new Set();
    const drafts = [];
    for (const item of page.drafts ?? []) {
      let cleanId;
      try {
        cleanId = parseWechatAppMsgId(String(item?.id ?? ''));
      } catch {
        continue;
      }
      if (seen.has(cleanId)) continue;
      seen.add(cleanId);
      drafts.push({ id: cleanId, title: String(item?.title ?? '').trim() });
    }
    return drafts;
  }

  async function createDraft(title) {
    let token;
    try {
      token = await ensureLogin();
      await callTransport(() => session.navigate(buildEditUrl(token), tabId));
      await waitFor(
        (page) => page.isEditor && !page.appmsgid,
        '微信公众号新建编辑页未就绪',
      );
      const filled = await callTransport(() => session.evaluate(buildFillMetadataExpr({ title }), tabId));
      if (!filled) {
        throw new CliError('未能填写微信公众号草稿标题');
      }
    } catch (err) {
      if (err instanceof CliError) {
        if (!BLOCK_CODES.has(err.code)) {
          err.code = 'WECHAT_BEFORE_CREATE';
        }
        throw err;
      }
      const wrapped = new CliError(redactToken(err?.message ?? '创建微信公众号草稿失败'));
      wrapped.code = 'WECHAT_BEFORE_CREATE';
      throw wrapped;
    }

    const clicked = await callTransport(() => session.evaluate(buildClickSaveExpr(), tabId));
    if (!clicked) {
      const err = new CliError('微信公众号保存按钮未就绪');
      err.code = 'WECHAT_BEFORE_CREATE';
      throw err;
    }

    const saved = await waitFor(
      (page) => page.isEditor && Boolean(page.appmsgid),
      '微信公众号新建草稿后未取得 appmsgid',
    );
    return parseWechatAppMsgId(String(saved.appmsgid));
  }

  async function writeDraft(appmsgid, bundle = {}) {
    const id = parseWechatAppMsgId(String(appmsgid));
    const {
      title = '',
      digest = '',
      author = '',
      html = '',
      coverFile,
      assets = [],
    } = bundle;

    const token = await ensureLogin();
    const editUrl = buildEditUrl(token, id);
    await callTransport(() => session.navigate(editUrl, tabId));
    await waitFor(
      (page) => page.isEditor && page.appmsgid === id,
      `微信公众号编辑页未就绪（appmsgid=${id}）`,
    );

    if (coverFile) {
      await session.setFileInputFiles(SELECTORS.coverInput, [coverFile], tabId);
      await waitFor(
        (page) => page.hasCover === true,
        '微信公众号封面图上传后未检测到预览',
      );
    }

    const metadataOk = await callTransport(() => session.evaluate(
      buildFillMetadataExpr({ title, author, digest }),
      tabId,
    ));
    if (!metadataOk) {
      throw new CliError('未能填写微信公众号标题/作者/摘要');
    }

    const pasted = await callTransport(() => session.evaluate(buildPasteHtmlExpr(html), tabId));
    if (!pasted) {
      throw new CliError('微信公众号编辑器未接收正文粘贴');
    }

    if (assets.length > 0) {
      let latestPage = await waitFor(
        (page) => page.isEditor && Number(page.shape?.markers ?? 0) >= assets.length,
        '微信公众号正文粘贴后未检测到全部图片占位符',
      );

      let uploaded = 0;
      for (const asset of assets) {
        const beforeCount = (latestPage?.shape?.images ?? []).filter(isLoadedWechatImage).length;
        const selected = await callTransport(() => session.evaluate(buildSelectMarkerExpr(asset.marker), tabId));
        if (!selected) {
          throw new CliError(`未能选中微信公众号图片占位符 ${asset.marker}`);
        }
        const bytes = asset.base64
          ? null
          : await readFile(asset.filePath);
        const base64 = asset.base64 ?? bytes.toString('base64');
        const filename = asset.filename || `${asset.marker}.png`;
        const mime = asset.mime || 'image/png';

        const imgPasted = await callTransport(() => session.evaluate(
          buildPasteImageExpr({ marker: asset.marker, filename, mime, base64 }),
          tabId,
        ));
        if (!imgPasted) {
          if (asset.filePath && typeof session.setFileInputFiles === 'function') {
            await session.setFileInputFiles(SELECTORS.imageInput, [asset.filePath], tabId);
          } else {
            throw new CliError(`微信公众号编辑器未接收图片 ${asset.marker}`);
          }
        }

        const expectedUploaded = uploaded + 1;
        const expectedCount = beforeCount + 1;
        const expectedRemaining = assets.length - expectedUploaded;
        latestPage = await waitFor(
          (page) => {
            const imgs = page.shape?.images ?? [];
            const okCount = imgs.filter(isLoadedWechatImage).length;
            return okCount >= expectedCount && Number(page.shape?.markers ?? 0) <= expectedRemaining;
          },
          `微信公众号图片 ${asset.marker} 上传未完成`,
        );
        uploaded = expectedUploaded;
      }
    }

    const savedClick = await callTransport(() => session.evaluate(buildClickSaveExpr(), tabId));
    if (!savedClick) {
      throw new CliError('微信公众号保存按钮未就绪');
    }

    if (interval > 0) await pause(interval);
    let sawSaving = false;
    let pollsAfterSave = 0;
    await waitFor(
      (page) => {
        pollsAfterSave += 1;
        if (!page.isEditor) return false;
        const confirmed = page.saveConfirmed === true
          || (Array.isArray(page.notices) && page.notices.some((t) => SAVED_CONFIRM_RE.test(String(t ?? ''))));
        if (page.saving) {
          sawSaving = true;
          return false;
        }
        if (confirmed && page.saved === true) return true;
        if (sawSaving && page.saved === true) return true;
        return pollsAfterSave >= 2 && page.saved === true;
      },
      '微信公众号草稿尚未完成保存',
    );

    const previousTab = tabId;
    const readbackTab = await callTransport(() => session.openTab(editUrl));
    try {
      const restored = await waitFor(
        (page) => page.isEditor && page.appmsgid === id && page.saved === true && !page.saving,
        `微信公众号草稿重新打开后未完成回读（appmsgid=${id}）`,
        { targetTabId: readbackTab },
      );
      const snapshot = toSnapshot(restored, id);
      if (!matchesExpected(snapshot, { title, digest, author, html, assetCount: assets.length })) {
        throw new CliError('微信公众号草稿回读校验失败，内容或封面与预期不一致');
      }
      tabId = readbackTab;
      await session.closeTab(previousTab);
      await session.selectTab(tabId);
      return snapshot;
    } catch (err) {
      try { await session.closeTab(readbackTab); } catch { /* ignore */ }
      try { await session.selectTab(previousTab); } catch { /* ignore */ }
      throw err;
    }
  }

  async function inspectDraft(appmsgid) {
    const id = parseWechatAppMsgId(String(appmsgid));
    const token = await ensureLogin();
    await callTransport(() => session.navigate(buildEditUrl(token, id), tabId));
    const page = await waitFor(
      (p) => p.missing === true || (p.isEditor && p.appmsgid === id),
      `微信公众号草稿回读超时（appmsgid=${id}）`,
    );
    if (page.missing === true) return null;
    return toSnapshot(page, id);
  }

  function matches(snapshot, expected) {
    return matchesExpected(snapshot, expected);
  }

  async function close() {
    await session.close?.();
  }

  return {
    ensureLogin,
    listDrafts,
    createDraft,
    writeDraft,
    inspectDraft,
    matches,
    close,
  };
}
