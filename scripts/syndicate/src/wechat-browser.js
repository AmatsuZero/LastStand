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
  // 禁止在逗号列表里回退到 #js_editor .ProseMirror：querySelector 按 DOM 顺序返回，会误命中标题输入框。
  editor: '.rich_media_content .ProseMirror[contenteditable="true"], .rich_media_content .ProseMirror, [contenteditable="true"].edui-body-container',
  title: '#title, input[name="title"], textarea[name="title"], input[placeholder*="请在这里输入标题"], textarea[placeholder*="请在这里输入标题"]',
  author: '#author, input[name="author"], input[placeholder*="请输入作者"]',
  digest: '#js_description, textarea[name="digest"], textarea[placeholder*="选填"]',
  coverInput: '.js_cover_btn_area input[type="file"], #js_cover_area input[type="file"]',
  coverDialogInput: '.weui-desktop-dialog__bd .js_upload_btn_container input[type="file"], .weui-desktop-dialog input[type="file"]',
  coverTrigger: '#js_cover_area .js_cover_btn_area',
  coverLibraryOption: '#js_cover_null a.js_imagedialog, #js_cover_area a.js_imagedialog',
  coverPreview: '.js_cover_preview_new[style*="background-image"], .js_cover_preview_new img, .appmsg_cover_preview img, #js_cover_preview img, .js_cover_preview[style*="background-image"], .appmsg_cover_preview[style*="background-image"]',
  imageInput: '.js_img_dropdown_menu input[type="file"], #js_editor input[type="file"][accept*="image"], .edui-for-insertimage input[type="file"]',
  saveButton: '#js_submit button, #js_submit, button.js_submit',
  originalTrigger: '.js_original_apply',
  originalStatus: '.js_unset_original_title',
  originalAuthor: '.weui-desktop-dialog input.js_author[placeholder*="请输入作者"]',
  originalAgree: '.weui-desktop-dialog input.weui-desktop-form__checkbox',
  urlRowTrigger: '.js_article_url_allow_click',
  urlCheckbox: 'input.js_url_checkbox',
  urlInput: 'input.js_url[name="source_url"], input[name="source_url"]',
  claimDescTrigger: '.js_claim_source_desc',
  albumTrigger: '.js_article_tags_label',
  rewardTrigger: '.js_reward_open',
  rewardTips: '.js_reward_setting_tips',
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
  // 先剥离占位符再压平空白，避免紧随其后的数字标题（如 `2.2`）被 \d+ 贪婪吞掉。
  const text = normalizeText(rawText.replace(ASSET_MARKER_RE, ''));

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
  const findImages = (node) => [...node.querySelectorAll('img')].filter((img) => {
    const src = img.currentSrc || img.getAttribute?.('src') || img.getAttribute?.('data-src') || '';
    const nw = Number(img.naturalWidth || 0);
    return Boolean(src) || nw > 0;
  });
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
  const positionedText = normalized(rawText.replace(/SYNDICATE_ASSET_\d+/g, ''));
  return {
    text: positionedText,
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
    type: DRAFT_LIST_TYPE,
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
    text: normalizeText(rawText.replace(ASSET_MARKER_RE, '')),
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
    if (/内容结构检测/.test(text)) {
      const err = new CliError(`微信公众号内容结构检测拦截粘贴：${redactToken(text).slice(0, 260)}`);
      err.code = 'WECHAT_CONTENT_STRUCTURE_WARNING';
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
  const cgiAppId = window.wx?.cgiData?.app_id ?? window.wx?.cgiData?.appmsgid ?? null;
  const rawAppMsgId = params.get('appmsgid') || (cgiAppId && String(cgiAppId) !== '0' ? String(cgiAppId) : null);
  const appmsgid = rawAppMsgId || null;
  const pathname = location.pathname;
  const isLogin = location.origin === ${JSON.stringify(WECHAT_ORIGIN)} && (pathname === '/' || pathname === '/cgi-bin/loginpage');
  const isHome = pathname === '/cgi-bin/home';
  const action = params.get('action') || '';
  const isDraftList = pathname === ${JSON.stringify(EDIT_PATH)} && (action === 'list_card' || action === 'list_ex' || (params.get('type') === ${JSON.stringify(DRAFT_LIST_TYPE)} && action !== 'edit'));
  const isEditor = location.origin === ${JSON.stringify(WECHAT_ORIGIN)} && pathname === ${JSON.stringify(EDIT_PATH)} && !isDraftList && Boolean(editor);
  const coverNode = document.querySelector(S.coverPreview);
  const extractCoverUrl = (node) => {
    if (!node) return '';
    if (node.tagName === 'IMG') return node.currentSrc || node.getAttribute('src') || '';
    const style = node.getAttribute('style') || '';
    const match = style.match(/url\\(\\s*["']?([^"')]+)["']?\\s*\\)/i);
    return match ? match[1] : '';
  };
  const rawCoverUrl = extractCoverUrl(coverNode);
  const coverUrl = rawCoverUrl ? rawCoverUrl.split(/[?#]/)[0] : '';
  const hasCover = Boolean(
    coverNode && (
      (coverNode.tagName === 'IMG' && rawCoverUrl && coverNode.naturalWidth !== 0) ||
      Boolean(rawCoverUrl)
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
  const saveBtn = document.querySelector(S.saveButton)
    || [...document.querySelectorAll('button')].find((b) => /保存为草稿/.test((b.innerText || '').trim()));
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
    coverUrl,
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
  const html = ${JSON.stringify(html)};
  const transfer = new DataTransfer();
  transfer.setData('text/html', html);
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

function buildDeleteSelectionExpr(marker) {
  return `(() => {
  const S = ${JSON.stringify(SELECTORS)};
  const editor = document.querySelector(S.editor);
  if (!editor) return false;
  if (getSelection().toString() !== ${JSON.stringify(marker)}) return false;
  return document.execCommand('delete', false);
})()`;
}

function buildPasteImageExpr({ marker, filename, mime, base64, requireSelection = true }) {
  return `(() => {
  const S = ${JSON.stringify(SELECTORS)};
  const editor = document.querySelector(S.editor);
  if (!editor) return false;
  if (${JSON.stringify(requireSelection)} && getSelection().toString() !== ${JSON.stringify(marker)}) return false;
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
  const btn = document.querySelector(S.saveButton)
    || [...document.querySelectorAll('button')].find((b) => /保存为草稿/.test((b.innerText || '').trim()));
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
    if (!tabId && typeof session.listTabs === 'function') {
      try {
        const tabs = await session.listTabs();
        const reuse = tabs.find((t) => typeof t.url === 'string' && t.url.startsWith(WECHAT_ORIGIN))
          || tabs.find((t) => t.url === 'about:blank' || String(t.url || '').startsWith('chrome://newtab'))
          || tabs[0];
        if (reuse?.id) {
          tabId = reuse.id;
          await session.selectTab(tabId);
          await callTransport(() => session.navigate(initialUrl, tabId));
          return tabId;
        }
      } catch { /* fall through to openTab */ }
    }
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
    // 给已保存登录态的首页留最多 3 秒自动跳转，避免免扫码场景误打印提示。
    const graceDeadline = Date.now() + Math.min(timeout, 3_000);
    while (true) {
      const page = await readPage();
      if (page && !page.isLogin && page._token) {
        activeToken = page._token;
        return activeToken;
      }
      if (Date.now() >= graceDeadline || page?.isLogin) break;
      await pause(Math.min(interval, 400));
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
    const apiItems = await callTransport(() => session.evaluate(`(async () => {
      try {
        const res = await fetch('/cgi-bin/appmsg?begin=0&count=20&type=77&action=list_card&f=json&ajax=1&token=${token}');
        if (!res.ok) return null;
        const data = await res.json();
        const items = data?.app_msg_info?.item;
        if (!Array.isArray(items)) return null;
        return items.map((it) => ({
          id: String(it?.app_id ?? ''),
          title: String(it?.multi_item?.[0]?.title ?? it?.title ?? '').trim(),
        }));
      } catch {
        return null;
      }
    })()`, tabId));
    let rawItems = Array.isArray(apiItems) ? apiItems : null;
    if (!rawItems) {
      await callTransport(() => session.navigate(buildDraftListUrl(token), tabId));
      const page = await waitFor(
        (p) => p.isDraftList,
        '微信公众号草稿箱页面未就绪',
      );
      rawItems = page.drafts ?? [];
    }
    const seen = new Set();
    const drafts = [];
    for (const item of rawItems) {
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
      original = false,
      sourceUrl = '',
      reward = false,
      rewardAccount = '',
      claimSource = null,
      collection = '',
    } = bundle;

    // 不调 bringToFront，避免后台同步时抢占用户焦点；仅扫码登录时前置窗口。
    const token = await ensureLogin();
    let finalHtml = html;
    let directUploadedCount = 0;
    if (assets.length > 0) {
      const uploadedBySha = new Map();
      const markerToUrl = new Map();
      let allDirect = true;
      for (const asset of assets) {
        const key = asset.sha256 || asset.sha || null;
        if (key && uploadedBySha.has(key)) {
          markerToUrl.set(asset.marker, uploadedBySha.get(key));
          directUploadedCount += 1;
          continue;
        }
        const bytes = asset.base64 ? null : await readFile(asset.filePath);
        const base64 = asset.base64 ?? bytes.toString('base64');
        const filename = asset.filename || `${asset.marker}.png`;
        const mime = asset.mime || 'image/png';
        const uploadRes = await callTransport(() => session.evaluate(`(async () => {
          try {
            if (typeof FormData !== 'function' || typeof fetch !== 'function') return null;
            const bytes = Uint8Array.from(atob(${JSON.stringify(base64)}), (c) => c.charCodeAt(0));
            const fd = new FormData();
            fd.append('file', new Blob([bytes], { type: ${JSON.stringify(mime)} }), ${JSON.stringify(filename)});
            fd.append('id', 'WU_FILE_0');
            fd.append('name', ${JSON.stringify(filename)});
            fd.append('type', ${JSON.stringify(mime)});
            fd.append('size', String(bytes.length));
            const res = await fetch('/cgi-bin/filetransfer?action=upload_material&f=json&scene=8&writetype=doublewrite&groupid=1&token=${token}&lang=zh_CN', {
              method: 'POST',
              body: fd,
            });
            if (!res.ok) return { error: 'http_' + res.status };
            const data = await res.json();
            return {
              ret: data?.base_resp?.ret ?? -1,
              err: data?.base_resp?.err_msg ?? '',
              cdn_url: data?.cdn_url ?? '',
            };
          } catch (e) {
            return null;
          }
        })()`, tabId));
        const cdnUrl = uploadRes?.ret === 0 && typeof uploadRes?.cdn_url === 'string' && isWechatImageUrl(uploadRes.cdn_url)
          ? uploadRes.cdn_url
          : null;
        if (!cdnUrl) {
          allDirect = false;
          break;
        }
        if (key) uploadedBySha.set(key, cdnUrl);
        markerToUrl.set(asset.marker, cdnUrl);
        directUploadedCount += 1;
        console.log(`  已上传图片 ${directUploadedCount}/${assets.length}: ${asset.marker}`);
      }
      if (allDirect && markerToUrl.size === assets.length) {
        for (const [marker, cdnUrl] of markerToUrl) {
          const safeUrl = cdnUrl.replace(/"/g, '&quot;');
          const imgTag = `<img src="${safeUrl}" style="max-width:100%;height:auto;display:block;margin:12px auto;" />`;
          const re = new RegExp(`(<p\\b[^>]*>\\s*)${marker}(\\s*</p>)`, 'g');
          const next = finalHtml.replace(re, `<p style="text-align:center;margin:16px 0;">${imgTag}</p>`);
          finalHtml = next !== finalHtml ? next : finalHtml.replaceAll(marker, imgTag);
        }
      } else {
        directUploadedCount = 0;
        finalHtml = html;
      }
    }

    const editUrl = buildEditUrl(token, id);
    await callTransport(() => session.navigate(editUrl, tabId));
    const initialEditorPage = await waitFor(
      (page) => page.isEditor && page.appmsgid === id,
      `微信公众号编辑页未就绪（appmsgid=${id}）`,
    );
    const beforeCoverUrl = initialEditorPage.coverUrl || '';
    const readDraftMeta = async () => {
      const res = await callTransport(() => session.evaluate(`(async () => {
        try {
          if (typeof fetch !== 'function') return null;
          const r = await fetch('/cgi-bin/appmsg?begin=0&count=20&type=77&action=list_card&f=json&ajax=1&token=${token}');
          if (!r.ok) return null;
          const d = await r.json();
          const items = d?.app_msg_info?.item;
          if (!Array.isArray(items)) return null;
          const hit = items.find((it) => String(it?.app_id ?? '') === ${JSON.stringify(id)});
          if (!hit) return null;
          const rawCover = String(hit?.multi_item?.[0]?.cover ?? '');
          return {
            updateTime: Number(hit?.update_time ?? 0) || 0,
            coverUrl: rawCover ? rawCover.split(/[?#]/)[0] : '',
          };
        } catch {
          return null;
        }
      })()`, tabId));
      return res && typeof res === 'object' && typeof res.updateTime === 'number' ? res : null;
    };
    const beforeMeta = await readDraftMeta();

    // 若编辑页已有旧正文，先在独立 tick 里清空，避免与 paste 同一事务冲突。
    if (interval > 0) await pause(Math.max(interval, 2_500));
    const hasExistingBody = await callTransport(() => session.evaluate(`(() => {
      const ed = document.querySelector(${JSON.stringify(SELECTORS.editor)});
      if (!ed) return false;
      const text = (ed.innerText || '').replace(/[\\s\\u200b\\u200c\\u200d\\ufeff]/g, '');
      const hasContent = (text.length > 0 && text !== '从这里开始写正文') || ed.querySelectorAll('img').length > 0;
      if (!hasContent) return false;
      ed.focus();
      if (typeof document.execCommand === 'function') {
        document.execCommand('selectAll', false);
        document.execCommand('delete', false);
        // 若原正文以 blockquote 开头，ProseMirror 第一次 delete 后光标仍停留在空 blockquote 内，再删一次跳出块级引用。
        for (let i = 0; i < 4 && ed.querySelector('blockquote'); i += 1) {
          document.execCommand('delete', false);
        }
      }
      return true;
    })()`, tabId));
    if (hasExistingBody) await pause(Math.min(interval, 500));
    const pasted = await callTransport(() => session.evaluate(buildPasteHtmlExpr(finalHtml), tabId));
    if (!pasted) {
      throw new CliError('微信公众号编辑器未接收正文粘贴');
    }
    await pause(Math.min(interval, 1_500));

    if (assets.length > 0 && directUploadedCount === assets.length) {
      let lastDirectState = null;
      await waitFor(
        (page) => {
          const allImgs = page.shape?.images ?? [];
          const imgs = allImgs.filter(isLoadedWechatImage);
          const curMarkers = Number(page.shape?.markers ?? 0);
          lastDirectState = { loadedCount: imgs.length, expected: assets.length, totalImgs: allImgs.length, curMarkers, textLen: (page.shape?.text || '').length };
          return page.isEditor && imgs.length >= assets.length && curMarkers === 0;
        },
        '微信公众号正文粘贴后图片未全部加载',
        { duration: Math.min(timeout, 45_000) },
      ).catch((err) => {
        err.message = `${err.message} (${JSON.stringify(lastDirectState)})`;
        throw err;
      });
    } else if (assets.length > 0) {
      let latestPage = await waitFor(
        (page) => page.isEditor && Number(page.shape?.markers ?? 0) >= assets.length,
        '微信公众号正文粘贴后未检测到全部图片占位符',
      );

      let uploaded = 0;
      for (const asset of assets) {
        const beforeCount = (latestPage?.shape?.images ?? []).filter(isLoadedWechatImage).length;
        const bytes = asset.base64
          ? null
          : await readFile(asset.filePath);
        const base64 = asset.base64 ?? bytes.toString('base64');
        const filename = asset.filename || `${asset.marker}.png`;
        const mime = asset.mime || 'image/png';

        // 确保在同步事件内完成：focus -> 选区 -> delete -> paste（不二次 click/focus，与实机验证的 ProseMirror 行为一致）。
        const replaced = await callTransport(() => session.evaluate(`(() => {
          const S = ${JSON.stringify(SELECTORS)};
          const editor = document.querySelector(S.editor);
          if (!editor) return false;
          const marker = ${JSON.stringify(asset.marker)};
          const w = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
          let n, found = false;
          while ((n = w.nextNode())) {
            const text = n.textContent || '';
            let from = 0, idx;
            while ((idx = text.indexOf(marker, from)) >= 0) {
              if (!/^\\d$/.test(text[idx + marker.length] || '')) {
                editor.focus();
                const r = document.createRange();
                r.setStart(n, idx);
                r.setEnd(n, idx + marker.length);
                getSelection().removeAllRanges();
                getSelection().addRange(r);
                found = true;
                break;
              }
              from = idx + marker.length;
            }
            if (found) break;
          }
          if (!found) return false;
          document.execCommand?.('delete', false);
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
        })()`, tabId));
        const imgPasted = replaced === true;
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
        let lastUploadState = null;
        latestPage = await waitFor(
          (page) => {
            const imgs = page.shape?.images ?? [];
            const okCount = imgs.filter(isLoadedWechatImage).length;
            const curMarkers = Number(page.shape?.markers ?? 0);
            lastUploadState = { okCount, expectedCount, curMarkers, expectedRemaining, imgCount: imgs.length, sample: imgs.slice(-2) };
            return okCount >= expectedCount && curMarkers <= expectedRemaining;
          },
          `微信公众号图片 ${asset.marker} 上传未完成`,
          { duration: Math.min(timeout, 30_000) },
        ).catch((err) => {
          err.message = `${err.message} (${JSON.stringify(lastUploadState)})`;
          throw err;
        });
        uploaded = expectedUploaded;
        console.log(`  已上传图片 ${uploaded}/${assets.length}: ${asset.marker}`);
      }
    }

    const metadataOk = await callTransport(() => session.evaluate(
      buildFillMetadataExpr({ title, author, digest }),
      tabId,
    ));
    if (!metadataOk) {
      throw new CliError('未能填写微信公众号标题/作者/摘要');
    }
    await pause(Math.min(interval, 500));

    if (coverFile) {
      let directCover = false;
      try {
        await session.setFileInputFiles(SELECTORS.coverInput, [coverFile], tabId);
        directCover = true;
      } catch {
        directCover = false;
      }
      if (!directCover) {
        await callTransport(() => session.evaluate(`(() => {
          const trigger = document.querySelector(${JSON.stringify(SELECTORS.coverTrigger)});
          if (trigger) trigger.click();
          const btn = document.querySelector(${JSON.stringify(SELECTORS.coverLibraryOption)});
          if (!btn) return false;
          btn.click();
          return true;
        })()`, tabId));
        await pause(Math.min(interval, 1500));
        const beforeDialogFirstImg = await callTransport(() => session.evaluate(`(() => {
          const dlg = document.querySelector('.weui-desktop-dialog');
          if (!dlg) return '';
          const first = dlg.querySelector('.weui-desktop-img-picker__img-thumb, .img_item .pic, .js_img_item img');
          if (!first) return '';
          if (first.tagName === 'IMG') return first.currentSrc || first.getAttribute('src') || '';
          return first.getAttribute('style') || '';
        })()`, tabId));
        await session.setFileInputFiles(SELECTORS.coverDialogInput, [coverFile], tabId);
        // 等待新上传的封面图落入图片库并完成选中，避免误点「下一步」复用了旧封面。
        if (beforeDialogFirstImg) {
          const uploadDeadline = Date.now() + 30_000;
          while (Date.now() < uploadDeadline) {
            const state = await callTransport(() => session.evaluate(`(() => {
              const dlg = document.querySelector('.weui-desktop-dialog');
              if (!dlg) return { ready: false };
              const loading = [...dlg.querySelectorAll('.weui-desktop-loading')].some((el) => el.getClientRects?.().length > 0);
              const first = dlg.querySelector('.weui-desktop-img-picker__img-thumb, .img_item .pic, .js_img_item img');
              const cur = first
                ? (first.tagName === 'IMG' ? (first.currentSrc || first.getAttribute('src') || '') : (first.getAttribute('style') || ''))
                : '';
              return { loading, cur };
            })()`, tabId));
            if (state && !state.loading && state.cur && state.cur !== beforeDialogFirstImg) break;
            await pause(500);
          }
        } else {
          await pause(Math.min(interval, 2_000));
        }
        // 等待图片上传完成，依次点击「下一步」→「确认」（裁剪弹窗异步渲染，必须等）。
        for (const stepText of ['下一步', '确认']) {
          const deadline = Date.now() + 30_000;
          let clicked = false;
          while (Date.now() < deadline) {
            const clickedStep = await callTransport(() => session.evaluate(`(() => {
              const btns = [...document.querySelectorAll('.weui-desktop-dialog button, .weui-desktop-dialog a.weui-desktop-btn')];
              const match = btns.find((b) => {
                if (!b.getClientRects || !b.getClientRects().length) return false;
                if (b.disabled || /_disabled/.test(String(b.className || ''))) return false;
                return (b.innerText || '').trim() === ${JSON.stringify(stepText)};
              });
              if (!match) return false;
              match.click();
              return true;
            })()`, tabId));
            if (clickedStep) {
              clicked = true;
              await pause(Math.min(interval, 1000));
              break;
            }
            await pause(500);
          }
          if (!clicked && stepText === '下一步') {
            throw new CliError('微信公众号封面上传弹窗未出现「下一步」按钮');
          }
        }
      }
      await waitFor(
        (page) => page.hasCover === true && (!beforeCoverUrl || !page.coverUrl || page.coverUrl !== beforeCoverUrl),
        '微信公众号封面图上传后未检测到预览更新',
      );
    }

    // 文章设置：声明原创（由文章 tags 中的「原创」触发）、原文链接、创作来源、合集。
    if (original === true) {
      const oriState = await callTransport(() => session.evaluate(`(() => {
        const status = document.querySelector(${JSON.stringify(SELECTORS.originalStatus)});
        if (!status) return { skipped: true, reason: 'no_status' };
        if (!status.getClientRects?.().length) return { skipped: true, reason: 'already_declared' };
        const txt = (status.innerText || '').trim();
        if (txt && txt !== '未声明') return { skipped: true, reason: 'already_declared', text: txt };
        const trigger = document.querySelector(${JSON.stringify(SELECTORS.originalTrigger)});
        if (!trigger) return { skipped: true, reason: 'no_trigger' };
        trigger.click();
        return { opened: true };
      })()`, tabId));
      if (oriState?.opened) {
        await pause(Math.min(interval, 800));
        const oriConfirmed = await callTransport(() => session.evaluate(`(() => {
          const dlg = [...document.querySelectorAll('.weui-desktop-dialog')].find((d) => d.getClientRects?.().length > 0 && /原创/.test(d.innerText || ''));
          if (!dlg) return { ok: false, reason: 'no_dialog' };
          const textRadio = dlg.querySelector('input.js_original_type_radio[value="0"]');
          if (textRadio && !textRadio.checked) textRadio.click();
          const authorInput = dlg.querySelector('input.js_author[placeholder*="请输入作者"]');
          const authorVal = ${JSON.stringify(String(author || '主线程之外').trim())};
          if (authorInput && authorVal) {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(authorInput, authorVal);
            else authorInput.value = authorVal;
            authorInput.dispatchEvent(new Event('input', { bubbles: true }));
            authorInput.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const agree = dlg.querySelector('input.weui-desktop-form__checkbox');
          if (agree && !agree.checked) (agree.closest('label') || agree).click();
          const okBtn = [...dlg.querySelectorAll('button.weui-desktop-btn_primary, a.weui-desktop-btn_primary')]
            .find((b) => (b.innerText || '').trim() === '确定' && !b.disabled);
          if (!okBtn) return { ok: false, reason: 'no_confirm' };
          okBtn.click();
          return { ok: true };
        })()`, tabId));
        if (oriConfirmed?.ok) {
          await pause(Math.min(interval, 800));
          console.log(`  已声明原创（作者：${String(author || '主线程之外').trim()}）`);
        } else if (oriConfirmed?.reason) {
          console.log(`  声明原创未完成：${oriConfirmed.reason}`);
        }
      }
    }

    if (typeof sourceUrl === 'string' && /^https?:\/\//.test(sourceUrl.trim())) {
      const cleanSourceUrl = sourceUrl.trim();
      const urlRes = await callTransport(() => session.evaluate(`(() => {
        const S = ${JSON.stringify(SELECTORS)};
        let inp = document.querySelector(S.urlInput);
        const visible = Boolean(inp && inp.getClientRects?.().length > 0);
        if (!visible) {
          const row = document.querySelector(S.urlRowTrigger);
          if (row) row.click();
          inp = document.querySelector(S.urlInput);
        }
        if (!inp) return { skipped: true, reason: 'no_input' };
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(inp, ${JSON.stringify(cleanSourceUrl)});
        else inp.value = ${JSON.stringify(cleanSourceUrl)};
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        const pop = inp.closest('.popover_inner');
        const okBtn = pop
          ? [...pop.querySelectorAll('a.jsPopoverBt, button.jsPopoverBt')].find((b) => (b.innerText || '').trim() === '确定')
          : null;
        if (okBtn) okBtn.click();
        else {
          const cb = document.querySelector(S.urlCheckbox);
          if (cb && !cb.checked) cb.click();
        }
        return { ok: true, value: inp.value, confirmed: Boolean(okBtn) };
      })()`, tabId));
      if (urlRes?.ok) {
        await pause(Math.min(interval, 400));
        console.log(`  已填写原文链接：${cleanSourceUrl}`);
      }
    }

    let rewardEnabled = false;
    // 赞赏（须在声明原创后解锁；未传 rewardAccount 时自动点选「最近绑定」首位账户）。
    if (reward === true) {
      const rewardState = await callTransport(() => session.evaluate(`(() => {
        const trigger = document.querySelector(${JSON.stringify(SELECTORS.rewardTrigger)});
        if (!trigger || !trigger.getClientRects?.().length) return { skipped: true, reason: 'locked_or_missing' };
        const tips = (document.querySelector(${JSON.stringify(SELECTORS.rewardTips)})?.innerText || '').trim();
        if (tips && !/不开启/.test(tips)) return { skipped: true, reason: 'already_enabled', tips };
        trigger.click();
        return { opened: true };
      })()`, tabId));
      if (rewardState?.reason === 'already_enabled') rewardEnabled = true;
      if (rewardState?.opened) {
        await pause(Math.min(interval, 800));
        const rewardPicked = await callTransport(() => session.evaluate(`(() => {
          const dlg = [...document.querySelectorAll('.weui-desktop-dialog')].find((d) => d.getClientRects?.().length > 0 && /赞赏类型/.test(d.innerText || ''));
          if (!dlg) return { ok: false, reason: 'no_dialog' };
          const authorRadio = dlg.querySelector('input.weui-desktop-form__radio[value="1"]');
          if (authorRadio && !authorRadio.checked) (authorRadio.closest('label') || authorRadio).click();
          const wantAccount = ${JSON.stringify(String(rewardAccount || '').trim())};
          const recentCandidates = [...dlg.querySelectorAll('span, div, a, li')].filter((el) => {
            if (!el.getClientRects?.().length || el.children.length > 0) return false;
            const t = (el.innerText || '').trim();
            return Boolean(wantAccount && t === wantAccount);
          });
          if (recentCandidates.length > 0) {
            recentCandidates[0].click();
          } else {
            const recentItem = dlg.querySelector('.recent-select div');
            recentItem?.click?.();
          }
          const agree = dlg.querySelector('input.weui-desktop-form__checkbox');
          if (agree && !agree.checked) (agree.closest('label') || agree).click();
          return { ok: true };
        })()`, tabId));
        if (rewardPicked?.ok) {
          await pause(Math.min(interval, 400));
          const rewardConfirmed = await callTransport(() => session.evaluate(`(() => {
            const dlg = [...document.querySelectorAll('.weui-desktop-dialog')].find((d) => d.getClientRects?.().length > 0 && /赞赏类型/.test(d.innerText || ''));
            if (!dlg) return { ok: false, reason: 'no_dialog' };
            const okBtn = [...dlg.querySelectorAll('button.weui-desktop-btn_primary, a.weui-desktop-btn_primary')]
              .find((b) => (b.innerText || '').trim() === '确定' && !b.disabled);
            if (!okBtn) return { ok: false, reason: 'no_confirm' };
            okBtn.click();
            return { ok: true };
          })()`, tabId));
          if (rewardConfirmed?.ok) {
            rewardEnabled = true;
            await pause(Math.min(interval, 700));
            console.log('  已开启赞赏');
          } else if (rewardConfirmed?.reason) {
            console.log(`  开启赞赏未完成：${rewardConfirmed.reason}`);
          }
        } else if (rewardPicked?.reason) {
          console.log(`  开启赞赏未完成：${rewardPicked.reason}`);
        }
      }
    }

    if (claimSource !== null && claimSource !== undefined && String(claimSource).trim() !== '') {
      const claimVal = String(claimSource).trim();
      const claimOpened = await callTransport(() => session.evaluate(`(() => {
        const trigger = document.querySelector(${JSON.stringify(SELECTORS.claimDescTrigger)});
        if (!trigger) return false;
        trigger.click();
        return true;
      })()`, tabId));
      if (claimOpened) {
        await pause(Math.min(interval, 600));
        const claimPicked = await callTransport(() => session.evaluate(`(() => {
          const dlg = [...document.querySelectorAll('.weui-desktop-dialog')].find((d) => d.getClientRects?.().length > 0 && /创作来源/.test(d.innerText || ''));
          if (!dlg) return false;
          const radio = dlg.querySelector('input[type="radio"][value=' + ${JSON.stringify(JSON.stringify(claimVal))} + ']');
          if (!radio) return false;
          (radio.closest('label') || radio).click();
          return true;
        })()`, tabId));
        if (claimPicked) {
          await pause(Math.min(interval, 400));
          const claimRes = await callTransport(() => session.evaluate(`(() => {
            const dlg = [...document.querySelectorAll('.weui-desktop-dialog')].find((d) => d.getClientRects?.().length > 0 && /创作来源/.test(d.innerText || ''));
            if (!dlg) return false;
            const okBtn = [...dlg.querySelectorAll('button.weui-desktop-btn_primary, a.weui-desktop-btn_primary')]
              .find((b) => (b.innerText || '').trim() === '确认' && !b.disabled);
            if (!okBtn) return false;
            okBtn.click();
            return true;
          })()`, tabId));
          if (claimRes) {
            await pause(Math.min(interval, 500));
            console.log(`  已设置创作来源：value=${claimVal}`);
          }
        }
      }
    }

    if (typeof collection === 'string' && collection.trim()) {
      const colName = collection.trim();
      const colOpened = await callTransport(() => session.evaluate(`(() => {
        const trigger = document.querySelector(${JSON.stringify(SELECTORS.albumTrigger)});
        if (!trigger) return false;
        trigger.click();
        return true;
      })()`, tabId));
      if (colOpened) {
        await pause(Math.min(interval, 600));
        const colRes = await callTransport(() => session.evaluate(`(() => {
          const dlg = [...document.querySelectorAll('.weui-desktop-dialog')].find((d) => d.getClientRects?.().length > 0 && /合集/.test(d.innerText || ''));
          if (!dlg) return { ok: false, reason: 'no_dialog' };
          const inp = dlg.querySelector('input.weui-desktop-form__input');
          if (!inp) return { ok: false, reason: 'no_input' };
          inp.focus();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(inp, ${JSON.stringify(colName)});
          else inp.value = ${JSON.stringify(colName)};
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          return { ok: true };
        })()`, tabId));
        if (colRes?.ok) {
          const colDeadline = Date.now() + 8_000;
          let picked = { ok: false, reason: 'timeout' };
          await pause(Math.min(interval, 400));
          while (Date.now() < colDeadline) {
            picked = await callTransport(() => session.evaluate(`(() => {
              const dlg = [...document.querySelectorAll('.weui-desktop-dialog')].find((d) => d.getClientRects?.().length > 0 && /合集/.test(d.innerText || ''));
              if (!dlg) return { ok: false, reason: 'no_dialog' };
              const con = dlg.querySelector('.select-opts-con');
              if (!con || /加载中/.test(con.innerText || '')) return { pending: true };
              const items = [...con.querySelectorAll('li.select-opt-li, li, div, span, p')]
                .filter((el) => el.children.length === 0 && (el.innerText || '').trim().length > 0);
              if (items.length === 0) return { pending: true };
              const item = items.find((el) => (el.innerText || '').trim() === ${JSON.stringify(colName)});
              if (!item) return { ok: false, reason: 'not_found' };
              item.click();
              return { ok: true };
            })()`, tabId));
            if (!picked?.pending) break;
            await pause(400);
          }
          if (picked?.ok) {
            await pause(Math.min(interval, 400));
            await callTransport(() => session.evaluate(`(() => {
              const dlg = [...document.querySelectorAll('.weui-desktop-dialog')].find((d) => d.getClientRects?.().length > 0 && /合集/.test(d.innerText || ''));
              const okBtn = [...(dlg?.querySelectorAll('button.weui-desktop-btn_primary') || [])]
                .find((b) => (b.innerText || '').trim() === '确认' && !b.disabled);
              okBtn?.click();
            })()`, tabId));
            await pause(Math.min(interval, 500));
            console.log(`  已添加合集：${colName}`);
          } else {
            await callTransport(() => session.evaluate(`(() => {
              const dlg = [...document.querySelectorAll('.weui-desktop-dialog')].find((d) => d.getClientRects?.().length > 0 && /合集/.test(d.innerText || ''));
              const cancel = [...(dlg?.querySelectorAll('button') || [])].find((b) => (b.innerText || '').trim() === '取消');
              cancel?.click();
            })()`, tabId));
            console.log(`  未找到合集「${colName}」（${picked?.reason ?? 'unknown'}）`);
          }
        }
      }
    }

    const savedClick = await callTransport(() => session.evaluate(buildClickSaveExpr(), tabId));
    if (!savedClick) {
      throw new CliError('微信公众号保存按钮未就绪');
    }

    if (interval > 0) await pause(interval);
    if (beforeMeta && beforeMeta.updateTime > 0) {
      const saveDeadline = Date.now() + timeout;
      let persisted = false;
      while (Date.now() < saveDeadline) {
        const afterMeta = await readDraftMeta();
        if (afterMeta && afterMeta.updateTime > beforeMeta.updateTime) {
          persisted = true;
          break;
        }
        if (interval > 0) await pause(Math.min(interval, 1000));
      }
      if (!persisted) {
        const latest = await readPage(tabId).catch(() => null);
        const quoteNotice = (latest?.notices ?? []).find((t) => /引用字数/.test(String(t ?? '')));
        if (quoteNotice) {
          const err = new CliError(`微信公众号引用字数超限：${redactToken(quoteNotice).slice(0, 260)}`);
          err.code = 'WECHAT_QUOTE_LIMIT';
          throw err;
        }
        throw new CliError('微信公众号草稿保存后 update_time 未更新');
      }
    } else {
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
    }

    const previousTab = tabId;
    const readbackTab = await callTransport(() => session.openTab(editUrl, { background: true }));
    try {
      const restored = await waitFor(
        (page) => {
          if (!(page.isEditor && page.appmsgid === id && page.saved === true && !page.saving)) return false;
          if (assets.length > 0) {
            const imgs = page.shape?.images ?? [];
            const loaded = imgs.filter(isLoadedWechatImage).length;
            if (loaded < assets.length) return false;
          }
          return true;
        },
        `微信公众号草稿重新打开后未完成回读（appmsgid=${id}）`,
        { targetTabId: readbackTab },
      );
      if (coverFile && beforeCoverUrl && restored.coverUrl && restored.coverUrl === beforeCoverUrl) {
        throw new CliError('微信公众号草稿回读校验失败，封面图未更新');
      }
      const snapshot = toSnapshot(restored, id);
      // 开启赞赏后微信会自动把作者同步为赞赏账户名，回读校验不再强制要求作者等于默认值。
      const expectedAuthor = (rewardEnabled || reward === true) ? undefined : author;
      if (!matchesExpected(snapshot, { title, digest, author: expectedAuthor, html, assetCount: assets.length })) {
        const actual = wechatContentShape(snapshot.shape);
        const exp = extractHtmlShape(html);
        const diff = {
          hasCover: snapshot.hasCover,
          titleMatch: normalizeText(snapshot.title) === normalizeText(title),
          digestMatch: normalizeText(snapshot.digest) === normalizeText(digest),
          authorMatch: expectedAuthor === undefined || normalizeText(snapshot.author) === normalizeText(expectedAuthor),
          textLen: `${actual.text.length}/${exp.text.length}`,
          headings: `${actual.headings.length}/${exp.headings.length}`,
          tables: `${actual.tables.length}/${exp.tables.length}`,
          code: `${actual.code.length}/${exp.code.length}`,
          images: `${actual.images.filter(isLoadedWechatImage).length}/${actual.images.length} vs ${exp.images.length + assets.length}`,
          markers: actual.markers,
        };
        throw new CliError(`微信公众号草稿回读校验失败，内容或封面与预期不一致 (${JSON.stringify(diff)})`);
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
    const adjusted = expected?.reward === true ? { ...expected, author: undefined } : expected;
    return matchesExpected(snapshot, adjusted);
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
