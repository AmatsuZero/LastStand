// 小红书创作者中心（creator.xiaohongshu.com）「写长文」Chrome CDP 适配器。
// 所有 DOM 选择器与关键文案集中定义在顶部常量，基于真机实测结果维护。
// 严禁打印或持久化 cookie、token、accountId 或带查询参数的会话 URL。

import { setTimeout as pause } from 'node:timers/promises';
import { CliError, XHS_DEFAULT_FONT, XHS_DEFAULT_THEME, parseXhsDraftUuid } from './args.js';
import { createChromeSession } from './chrome-cdp.js';
import { extractNewDraftUuid } from './xhs-publish.js';

export const XHS_ORIGIN = 'https://creator.xiaohongshu.com';
export const XHS_PUBLISH_URL = `${XHS_ORIGIN}/publish/publish?source=official&from=tab_switch`;
export const XHS_PUBLISH_SUCCESS_PATH = '/publish/success';
export const XHS_EDIT_SUCCESS_PATH = '/publish/editSuccess';
export const XHS_NOTE_MANAGER_PATH = '/new/note-manager';
export const XHS_UPLOAD_TIMEOUT_HINT = '图片生成或上传超时';
export const XHS_UPLOADING_HINT = '图片上传中，请稍后';
export const XHS_INDEXED_DB_NAME = 'new-article-drafts';

export const SELECTORS = {
  editor: '[role=textbox][aria-label=长文正文]',
  title: '[placeholder=输入标题]',
  urlInput: '[placeholder="在输入框内粘贴链接"]',
  coverInput: 'input[type="file"][accept*="image/png"]',
  coverInputMarked: 'input[data-syndicate-xhs-cover-input="1"]',
  riskNotices: '[role="dialog"], [role="alert"], .captcha, .verify-container, .d-modal, .toast, [class*="captcha"], [class*="verify"], [class*="modal"]',
};

const COVER_INPUT_MARKER_ATTR = 'data-syndicate-xhs-cover-input';
const INDEXED_DB_STORES = ['drafts', 'documents'];
const LOGIN_PATH_RE = /\/login\b|\/signin\b/i;
const RISK_TEXT_RE = /验证码|操作(?:过于|太)?频繁|安全验证|滑块验证|人机验证|行为异常|风险提示|captcha/i;

const DEFAULT_TIMEOUT = 90_000;
const DEFAULT_LOGIN_TIMEOUT = 300_000;
const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_COVER_INPUT_WAIT_MS = 5_000;
const DEFAULT_INDEXED_DB_FLUSH_MS = 5_000;

function redactUrl(text) {
  return String(text ?? '').replace(/https?:\/\/[^\s"'?#]+(?:\?[^\s"'#]*)?(?:#[^\s"']*)?/gi, (raw) => {
    try {
      const parsed = new URL(raw);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return raw.split(/[?#]/)[0];
    }
  });
}

function defaultSessionFactory(opts) {
  return createChromeSession({ ...opts, headless: false });
}

function validateBundle(bundle) {
  if (!bundle || typeof bundle !== 'object') {
    throw new CliError('小红书导入参数 bundle 无效');
  }
  if (typeof bundle.wechatUrl !== 'string' || !bundle.wechatUrl.trim()) {
    throw new CliError('小红书导入缺少 wechatUrl');
  }
  if (typeof bundle.title !== 'string' || !bundle.title.trim()) {
    throw new CliError('小红书导入缺少 title');
  }
  if (typeof bundle.coverFile !== 'string' || !bundle.coverFile.trim()) {
    throw new CliError('小红书导入缺少 coverFile');
  }
  if (typeof bundle.keepStyle !== 'boolean') {
    throw new CliError('小红书导入 keepStyle 须为布尔值');
  }
  if (typeof bundle.font !== 'string' || !bundle.font.trim()) {
    throw new CliError('小红书导入缺少 font');
  }
  if (typeof bundle.theme !== 'string' || !bundle.theme.trim()) {
    throw new CliError('小红书导入缺少 theme');
  }
}

function assertRiskSafe(state) {
  if (!state || typeof state !== 'object') return;
  if (state.riskText) {
    const err = new CliError(`小红书页面触发风控或验证：${redactUrl(String(state.riskText)).slice(0, 200)}`);
    err.code = 'XHS_RISK_CONTROL';
    throw err;
  }
}

function assertPageSafe(state, profileDir) {
  if (!state || typeof state !== 'object') return;
  assertRiskSafe(state);
  if (state.isLogin) {
    const where = profileDir ? `（Chrome Profile: ${profileDir}）` : '';
    const err = new CliError(`小红书创作者中心未登录或登录态已过期，请在独立 Chrome 窗口完成登录后重试${where}`);
    err.code = 'XHS_LOGIN_REQUIRED';
    throw err;
  }
}

function markBeforeFormat(error) {
  if (error && typeof error === 'object') {
    if (error.code && error.code !== 'XHS_BEFORE_FORMAT' && error.cause === undefined) {
      error.cause = error.code;
    }
    error.code = 'XHS_BEFORE_FORMAT';
  }
  return error;
}

function allImagesLoaded(state) {
  const images = Array.isArray(state?.images) ? state.images : [];
  return images.every((img) => img && img.complete === true && Number(img.naturalWidth) > 0);
}

/** 判断新发布或编辑更新是否已完成（编辑页会经 `/publish/editSuccess` 跳回笔记管理页）。 */
export function isXhsPublishSuccess({ pathname = '', text = '' } = {}) {
  const path = String(pathname ?? '');
  const body = String(text ?? '');
  return path.includes(XHS_PUBLISH_SUCCESS_PATH)
    || path.includes(XHS_EDIT_SUCCESS_PATH)
    || path.includes(XHS_NOTE_MANAGER_PATH)
    || body.includes('发布成功')
    || body.includes('更新成功')
    || body.includes('修改成功');
}

/** 读取当前页面登录态、风控提示、弹窗与编辑器状态（忽略文章正文中的风控关键词）。 */
export function buildReadStateExpr() {
  return `(() => {
  // __XHS_READ_STATE__
  const S = ${JSON.stringify(SELECTORS)};
  const RISK_RE = ${RISK_TEXT_RE.toString()};
  const LOGIN_RE = ${LOGIN_PATH_RE.toString()};
  const isVisible = (el) => Boolean(el && typeof el.getClientRects === 'function' && el.getClientRects().length > 0);
  const editor = document.querySelector(S.editor);
  const titleEl = document.querySelector(S.title);
  const urlInputEl = document.querySelector(S.urlInput);
  const origin = String(location.origin || '');
  const pathname = String(location.pathname || '');
  const isLogin = (origin && origin !== ${JSON.stringify(XHS_ORIGIN)}) || LOGIN_RE.test(pathname);
  const noticeNodes = [...(document.querySelectorAll(S.riskNotices) || [])];
  let riskText = '';
  for (const node of noticeNodes) {
    if (!isVisible(node)) continue;
    if (editor && (node === editor || (typeof node.contains === 'function' && node.contains(editor)) || (typeof editor.contains === 'function' && editor.contains(node)))) {
      continue;
    }
    const text = String(node.innerText || node.textContent || '').trim();
    if (text && RISK_RE.test(text)) {
      riskText = text.slice(0, 200);
      break;
    }
  }
  const buttons = [...(document.querySelectorAll('button') || [])];
  const hasImportButton = buttons.some((b) => String(b.innerText || b.textContent || '').trim() === '导入文章');
  const formatting = buttons.some((b) => String(b.innerText || b.textContent || '').trim() === '排版中');
  const hasWriteLongTab = [...(document.querySelectorAll('button, [role="tab"], [role="button"], div, span') || [])]
    .some((el) => isVisible(el) && el.children.length === 0 && String(el.innerText || el.textContent || '').trim() === '写长文');
  const pageReady = Boolean(isLogin || editor || urlInputEl || hasImportButton || hasWriteLongTab);
  const images = editor
    ? [...(editor.querySelectorAll('img') || [])].map((img) => ({
        complete: Boolean(img.complete),
        naturalWidth: Number(img.naturalWidth || 0),
      }))
    : [];
  const rawEditorText = editor ? String(editor.innerText || editor.textContent || '') : '';
  const wordCount = rawEditorText.replace(/\\s+/g, '').length;
  const bodyText = String(document.body?.innerText || document.body?.textContent || '');
  return {
    origin,
    pathname,
    visibilityState: String(document.visibilityState || ''),
    isLogin,
    riskText,
    hasEditor: Boolean(editor),
    hasUrlInput: Boolean(urlInputEl),
    hasImportButton,
    hasWriteLongTab,
    pageReady,
    formatting,
    title: titleEl ? String(titleEl.value ?? '') : '',
    images,
    wordCount,
    autoSaved: bodyText.includes('自动保存于'),
    hasUploadTimeout: bodyText.includes(${JSON.stringify(XHS_UPLOAD_TIMEOUT_HINT)}),
    isUploading: bodyText.includes(${JSON.stringify(XHS_UPLOADING_HINT)}),
    isEditSuccess: pathname.includes(${JSON.stringify(XHS_EDIT_SUCCESS_PATH)}),
  };
})()`;
}

/** 列出 IndexedDB `new-article-drafts` 中全部草稿 key（不存在时返回 []，不创建空库）。 */
export function buildListDraftKeysExpr() {
  return `(async () => {
  // __XHS_LIST_DRAFT_KEYS__
  const dbName = ${JSON.stringify(XHS_INDEXED_DB_NAME)};
  const storeCandidates = ${JSON.stringify(INDEXED_DB_STORES)};
  if (typeof indexedDB.databases === 'function') {
    const dbs = await indexedDB.databases();
    if (!Array.isArray(dbs) || !dbs.some((d) => d && d.name === dbName)) return [];
  }
  const db = await new Promise((resolve, reject) => {
    let aborted = false;
    const req = indexedDB.open(dbName);
    req.onupgradeneeded = () => {
      aborted = true;
      try { req.transaction?.abort(); } catch {}
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => (aborted ? resolve(null) : reject(req.error || new Error('打开 IndexedDB 失败')));
  });
  if (!db) return [];
  try {
    const names = storeCandidates.filter((n) => db.objectStoreNames.contains(n));
    if (names.length === 0) return [];
    const allKeys = new Set();
    for (const storeName of names) {
      const storeKeys = await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAllKeys();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => reject(req.error || new Error('读取 IndexedDB keys 失败'));
      });
      for (const k of storeKeys) {
        if (typeof k === 'string') allKeys.add(k);
      }
    }
    return [...allKeys];
  } finally {
    db.close();
  }
})()`;
}

/** 在 IndexedDB `new-article-drafts` 中按 UUID 后缀查找草稿，不返回 accountId 或完整 key。 */
export function buildInspectDraftExpr(uuid) {
  const cleanUuid = parseXhsDraftUuid(String(uuid ?? ''));
  return `(async () => {
  // __XHS_INSPECT_DRAFT__
  const dbName = ${JSON.stringify(XHS_INDEXED_DB_NAME)};
  const targetUuid = ${JSON.stringify(cleanUuid)};
  const suffix = ':' + targetUuid;
  const storeCandidates = ${JSON.stringify(INDEXED_DB_STORES)};
  if (typeof indexedDB.databases === 'function') {
    const dbs = await indexedDB.databases();
    if (!Array.isArray(dbs) || !dbs.some((d) => d && d.name === dbName)) return null;
  }
  const db = await new Promise((resolve, reject) => {
    let aborted = false;
    const req = indexedDB.open(dbName);
    req.onupgradeneeded = () => {
      aborted = true;
      try { req.transaction?.abort(); } catch {}
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => (aborted ? resolve(null) : reject(req.error || new Error('打开 IndexedDB 失败')));
  });
  if (!db) return null;
  try {
    for (const storeName of storeCandidates) {
      if (!db.objectStoreNames.contains(storeName)) continue;
      const keys = await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAllKeys();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => reject(req.error || new Error('读取 IndexedDB keys 失败'));
      });
      const matchedKey = keys.find((k) => typeof k === 'string' && k.endsWith(suffix));
      if (!matchedKey) continue;
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(matchedKey);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error || new Error('读取 IndexedDB 记录失败'));
      });
      return {
        uuid: targetUuid,
        updatedAt: record?.updatedAt ?? record?.updateTime ?? record?.mtime ?? null,
      };
    }
    return null;
  } finally {
    db.close();
  }
})()`;
}

/** 按可见文本精确点击按钮/Tab（如 `写长文`、`导入文章`、`添加封面`、`暂存离开`）。 */
export function buildClickButtonByTextExpr(label) {
  return `(() => {
  // __XHS_CLICK_TEXT__
  const target = ${JSON.stringify(String(label))};
  const isVisible = (el) => Boolean(el && typeof el.getClientRects === 'function' && el.getClientRects().length > 0);
  const candidates = [...(document.querySelectorAll('button, [role="tab"], [role="button"]') || [])];
  for (const el of candidates) {
    if (el.disabled) continue;
    if (!isVisible(el)) continue;
    const text = String(el.innerText || el.textContent || '').trim();
    if (text === target) {
      el.click();
      return true;
    }
  }
  const fallback = [...(document.querySelectorAll('div, span') || [])];
  for (const el of fallback) {
    if (!isVisible(el)) continue;
    if (el.children && el.children.length > 0) continue;
    const text = String(el.innerText || el.textContent || '').trim();
    if (text === target) {
      el.click();
      return true;
    }
  }
  return false;
})()`;
}

/** 在「导入文章」弹窗输入框填入公众号链接并触发 input/change 事件。 */
export function buildFillUrlExpr(url) {
  return `(() => {
  // __XHS_FILL_URL__
  const el = document.querySelector(${JSON.stringify(SELECTORS.urlInput)});
  if (!el) return false;
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, ${JSON.stringify(String(url))});
  else el.value = ${JSON.stringify(String(url))};
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`;
}

/** 仅当「保留原样式」复选框当前状态与 desired 不一致时才点击切换，防止弹窗记忆状态被误反转。 */
export function buildSyncKeepStyleExpr(desired) {
  const target = Boolean(desired);
  return `(() => {
  // __XHS_SYNC_KEEP_STYLE__
  const desired = ${JSON.stringify(target)};
  const containers = [...(document.querySelectorAll('label, .d-checkbox, [class*="checkbox"]') || [])];
  let checkbox = null;
  for (const container of containers) {
    const text = String(container.innerText || container.textContent || '').trim();
    if (!text.includes('保留原样式')) continue;
    const found = container.querySelector?.('input[type="checkbox"]')
      || container.querySelector?.('[role="checkbox"]');
    if (found) {
      checkbox = found;
      break;
    }
  }
  if (!checkbox) {
    const boxes = [...(document.querySelectorAll('input[type="checkbox"], [role="checkbox"]') || [])];
    for (const box of boxes) {
      const container = box.closest?.('label, .d-checkbox, [class*="checkbox"]') || box.parentElement?.parentElement;
      const text = String(container?.innerText || container?.textContent || '').trim();
      if (text.includes('保留原样式')) {
        checkbox = box;
        break;
      }
    }
  }
  if (!checkbox) return { found: false, before: null, after: null, clicked: false };
  const readChecked = () => (checkbox.type === 'checkbox'
    ? Boolean(checkbox.checked)
    : checkbox.getAttribute?.('aria-checked') === 'true');
  const before = readChecked();
  let clicked = false;
  if (before !== desired) {
    checkbox.click();
    clicked = true;
  }
  const after = readChecked();
  return { found: true, before, after, clicked };
})()`;
}

/** 单次点击「一键排版」按钮；若处于 disabled 或「排版中」状态则返回 false。 */
export function buildClickFormatButtonExpr() {
  return `(() => {
  // __XHS_CLICK_FORMAT__
  const buttons = [...(document.querySelectorAll('button') || [])];
  const btn = buttons.find((b) => String(b.innerText || b.textContent || '').trim() === '一键排版');
  if (!btn || btn.disabled) return false;
  btn.click();
  return true;
})()`;
}

/** 仅当编辑器标题输入框当前值与预期 title 不同时更新并派发 input/change 事件。 */
export function buildSyncTitleExpr(title) {
  return `(() => {
  // __XHS_SYNC_TITLE__
  const el = document.querySelector(${JSON.stringify(SELECTORS.title)});
  if (!el) return { found: false, before: null, after: null, updated: false };
  const desired = ${JSON.stringify(String(title))};
  const before = String(el.value ?? '');
  if (before === desired) {
    return { found: true, before, after: before, updated: false };
  }
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, desired);
  else el.value = desired;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { found: true, before, after: String(el.value ?? ''), updated: true };
})()`;
}

/** 点击匹配 `button[aria-label="<ariaLabel>"]` 的按钮（用于字体与配色切换）。 */
export function buildClickAriaButtonExpr(ariaLabel) {
  return `(() => {
  // __XHS_CLICK_ARIA__
  const sel = 'button[aria-label=' + ${JSON.stringify(JSON.stringify(String(ariaLabel)))} + ']';
  const btn = document.querySelector(sel);
  if (!btn || btn.disabled) return false;
  btn.click();
  return true;
})()`;
}

/** 定位封面上传 file input：优先拦截「自定义封面」按钮同步触发的 file input，否则回退 scoped 容器/通用 selector。 */
export function buildResolveCoverInputSelectorExpr() {
  return `(() => {
  // __XHS_RESOLVE_COVER_INPUT__
  const attr = ${JSON.stringify(COVER_INPUT_MARKER_ATTR)};
  const fallback = ${JSON.stringify(SELECTORS.coverInput)};
  for (const prev of [...(document.querySelectorAll('input[' + attr + ']') || [])]) {
    prev.removeAttribute?.(attr);
  }
  const customBtn = document.querySelector?.('button.custom-cover-button')
    || [...(document.querySelectorAll('button') || [])].find((b) => String(b.innerText || b.textContent || '').trim() === '自定义封面');
  if (customBtn && typeof customBtn.click === 'function' && typeof HTMLInputElement !== 'undefined' && HTMLInputElement.prototype?.click) {
    const origClick = HTMLInputElement.prototype.click;
    let captured = null;
    HTMLInputElement.prototype.click = function () {
      if (this && this.type === 'file') {
        captured = this;
        return;
      }
      return origClick.apply(this, arguments);
    };
    try {
      customBtn.click();
    } finally {
      HTMLInputElement.prototype.click = origClick;
    }
    if (captured && typeof captured.setAttribute === 'function') {
      captured.setAttribute(attr, '1');
      return 'input[' + attr + '="1"]';
    }
  }
  const containers = [...(document.querySelectorAll('div, section, label, form, aside') || [])]
    .filter((el) => {
      const text = String(el.innerText || el.textContent || '');
      if (!text.includes('自定义封面')) return false;
      const input = el.querySelector?.(fallback);
      return Boolean(input);
    });
  if (containers.length > 0) {
    containers.sort((a, b) => String(a.innerText || a.textContent || '').length - String(b.innerText || b.textContent || '').length);
    const scoped = containers[0].querySelector(fallback);
    if (scoped && typeof scoped.setAttribute === 'function') {
      scoped.setAttribute(attr, '1');
      return 'input[' + attr + '="1"]';
    }
  }
  return document.querySelector?.(fallback) ? fallback : null;
})()`;
}

/** 点击「封面裁剪」弹窗里的「确定」按钮以提交自定义封面。 */
export function buildConfirmCoverCropExpr() {
  return `(() => {
  // __XHS_CONFIRM_COVER_CROP__
  const isVisible = (el) => Boolean(el && typeof el.getClientRects === 'function' && el.getClientRects().length > 0);
  const buttons = [...(document.querySelectorAll('button') || [])];
  for (const btn of buttons) {
    if (btn.disabled) continue;
    if (!isVisible(btn)) continue;
    const text = String(btn.innerText || btn.textContent || '').trim();
    if (text !== '确定') continue;
    const hasCropHint = String(document.body?.innerText || '').includes('封面裁剪');
    const inDialog = Boolean(btn.closest?.('[role="dialog"], .d-modal, .modal'));
    if (hasCropHint || inDialog) {
      btn.click();
      return { clicked: true };
    }
  }
  const hasCropDialog = String(document.body?.innerText || '').includes('封面裁剪');
  return { clicked: false, hasCropDialog };
})()`;
}

/** 将新导入草稿在 IndexedDB 中的 `text-align: justify`（微信外层默认样式）替换为左对齐，避免长行内代码被拉出大空隙。 */
export function buildPatchDraftAlignLeftExpr(uuid) {
  const cleanUuid = parseXhsDraftUuid(String(uuid ?? ''));
  return `new Promise((resolve, reject) => {
  // __XHS_PATCH_ALIGN_LEFT__
  const targetSuffix = ${JSON.stringify(`:${cleanUuid}`)};
  const dbName = ${JSON.stringify(XHS_INDEXED_DB_NAME)};
  const req = indexedDB.open(dbName);
  req.onupgradeneeded = () => {
    try { req.transaction?.abort?.(); } catch { /* ignore */ }
  };
  req.onerror = () => resolve({ replaced: 0 });
  req.onsuccess = () => {
    const db = req.result;
    if (![...(db.objectStoreNames || [])].includes('documents')) {
      db.close();
      resolve({ replaced: 0 });
      return;
    }
    const tx = db.transaction(['documents'], 'readwrite');
    const st = tx.objectStore('documents');
    let replaced = 0;
    const patchNode = (node) => {
      if (!node || typeof node !== 'object') return;
      for (const [k, v] of Object.entries(node)) {
        if (typeof v === 'string' && (k === 'style' || k === 'css' || k === 'data-long-note-source-css' || k === 'html') && /text-align\\s*:\\s*justify/i.test(v)) {
          node[k] = v.replace(/text-align\\s*:\\s*justify/gi, () => {
            replaced++;
            return 'text-align: left';
          });
        } else if (v && typeof v === 'object') {
          patchNode(v);
        }
      }
    };
    const allReq = st.getAll();
    allReq.onsuccess = () => {
      for (const doc of allReq.result || []) {
        if (!String(doc?.draftId || '').endsWith(targetSuffix)) continue;
        const before = replaced;
        patchNode(doc.content);
        if (replaced > before) st.put(doc);
      }
    };
    tx.oncomplete = () => { db.close(); resolve({ replaced }); };
    tx.onerror = () => { db.close(); resolve({ replaced: 0 }); };
  };
})`;
}

/** 创建小红书「写长文」Chrome CDP 客户端。 */
export function createXhsClient({
  profileDir,
  sessionFactory = defaultSessionFactory,
  timeout = DEFAULT_TIMEOUT,
  loginTimeout = DEFAULT_LOGIN_TIMEOUT,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  sleep = (ms) => pause(ms),
  onLoginRequired,
} = {}) {
  let session = null;
  let tabId = null;
  let loggedIn = false;

  const readStateExpr = buildReadStateExpr();
  const listDraftKeysExpr = buildListDraftKeysExpr();

  async function ensureSession() {
    if (!session) {
      session = await sessionFactory({ profileDir, headless: false });
    }
    if (!tabId) {
      tabId = await session.openTab('about:blank');
      await session.navigate(XHS_PUBLISH_URL, tabId);
    }
    return session;
  }

  async function readState() {
    const s = await ensureSession();
    const state = await s.evaluate(readStateExpr, tabId);
    assertPageSafe(state, profileDir);
    // 后台/失焦标签页会被 Chromium 节流，导致长文分页与图片上传触发「图片生成或上传超时」。
    if (state?.visibilityState === 'hidden') {
      try {
        await s.bringToFront?.(tabId);
      } catch { /* ignore focus errors */ }
    }
    return state;
  }

  async function pollUntil(check, timeoutMessage, { limitMs = timeout, code } = {}) {
    const deadline = Date.now() + limitMs;
    while (true) {
      const result = await check();
      if (result) return result;
      if (Date.now() >= deadline) {
        const err = new CliError(timeoutMessage);
        if (code) err.code = code;
        throw err;
      }
      await sleep(pollIntervalMs);
    }
  }

  async function ensureLoggedIn() {
    const s = await ensureSession();
    let initial = await s.evaluate(readStateExpr, tabId);
    assertRiskSafe(initial);
    // SPA 首帧可能停在 /publish/publish，尚未重定向至 /login 或挂载创作 Tab；先短暂等待稳定状态。
    if (initial && initial.pageReady === false && !initial.isLogin) {
      const mountDeadline = Date.now() + timeout;
      while (Date.now() < mountDeadline) {
        await sleep(pollIntervalMs);
        initial = await s.evaluate(readStateExpr, tabId);
        assertRiskSafe(initial);
        if (initial?.isLogin || initial?.pageReady !== false) break;
      }
    }
    if (!initial?.isLogin) {
      loggedIn = true;
      return initial;
    }

    try {
      await s.bringToFront?.(tabId);
    } catch { /* ignore focus errors */ }
    await onLoginRequired?.();

    const deadline = Date.now() + loginTimeout;
    while (true) {
      await sleep(pollIntervalMs);
      const state = await s.evaluate(readStateExpr, tabId);
      assertRiskSafe(state);
      if (!state?.isLogin && state?.pageReady !== false) {
        loggedIn = true;
        return state;
      }
      if (Date.now() >= deadline) {
        const where = profileDir ? `（Chrome Profile: ${profileDir}）` : '';
        const err = new CliError(`小红书创作者中心未登录或登录态已过期，请在独立 Chrome 窗口完成登录后重试${where}`);
        err.code = 'XHS_LOGIN_REQUIRED';
        throw err;
      }
    }
  }

  async function readDraftKeys() {
    const s = await ensureSession();
    const keys = await s.evaluate(listDraftKeysExpr, tabId);
    if (!Array.isArray(keys)) {
      throw new CliError('读取小红书 IndexedDB 草稿 key 列表失败');
    }
    return keys;
  }

  async function importArticle(bundle) {
    let s;
    let beforeKeys;
    let formatClickAttempted = false;
    try {
      validateBundle(bundle);
      s = await ensureSession();
      if (!loggedIn) {
        await ensureLoggedIn();
      } else {
        await readState();
      }

      beforeKeys = await readDraftKeys();

      const tabClicked = await s.evaluate(buildClickButtonByTextExpr('写长文'), tabId);
      if (!tabClicked) {
        throw new CliError('未找到小红书「写长文」Tab 按钮');
      }

      await pollUntil(async () => {
        const state = await readState();
        return state?.hasImportButton ? true : null;
      }, '等待「导入文章」按钮超时');

      const importClicked = await s.evaluate(buildClickButtonByTextExpr('导入文章'), tabId);
      if (!importClicked) {
        throw new CliError('未找到小红书「导入文章」按钮');
      }

      await pollUntil(async () => {
        const state = await readState();
        return state?.hasUrlInput ? true : null;
      }, '等待「导入文章」链接输入框超时');

      const urlFilled = await s.evaluate(buildFillUrlExpr(bundle.wechatUrl), tabId);
      if (!urlFilled) {
        throw new CliError('未能填入微信公众号链接到导入弹窗');
      }

      const keepStyleResult = await s.evaluate(buildSyncKeepStyleExpr(bundle.keepStyle), tabId);
      if (!keepStyleResult?.found) {
        throw new CliError('未找到「保留原样式」复选框');
      }
      if (keepStyleResult.after !== bundle.keepStyle) {
        throw new CliError(`「保留原样式」状态同步失败：期望 ${bundle.keepStyle}，实际 ${keepStyleResult.after}`);
      }

      // 「一键排版」仅允许单次点击；一旦发起点击，超时或异常绝不重试或回退，防止重复创建草稿或触发风控。
      formatClickAttempted = true;
      const formatClicked = await s.evaluate(buildClickFormatButtonExpr(), tabId);
      if (!formatClicked) {
        formatClickAttempted = false;
        throw new CliError('未找到可点击的「一键排版」按钮');
      }
    } catch (error) {
      if (!formatClickAttempted) {
        markBeforeFormat(error);
      }
      throw error;
    }

    await pollUntil(async () => {
      const state = await readState();
      return state?.hasEditor ? state : null;
    }, '等待「长文正文」编辑器超时（未重试点击「一键排版」）');

    const titleResult = await s.evaluate(buildSyncTitleExpr(bundle.title), tabId);
    if (!titleResult?.found) {
      throw new CliError('未找到小红书「输入标题」输入框');
    }
    if (titleResult.after !== bundle.title) {
      throw new CliError(`小红书标题同步失败：期望「${bundle.title}」，实际「${titleResult.after ?? ''}」`);
    }

    if (bundle.font && bundle.font !== XHS_DEFAULT_FONT) {
      const fontLabel = `字体-${bundle.font}`;
      const fontClicked = await s.evaluate(buildClickAriaButtonExpr(fontLabel), tabId);
      if (!fontClicked) {
        throw new CliError(`未找到字体按钮：${fontLabel}`);
      }
    }

    if (!bundle.keepStyle && bundle.theme && bundle.theme !== XHS_DEFAULT_THEME) {
      const themeLabel = `配色-${bundle.theme}`;
      const themeClicked = await s.evaluate(buildClickAriaButtonExpr(themeLabel), tabId);
      if (!themeClicked) {
        throw new CliError(`未找到配色按钮：${themeLabel}`);
      }
    }

    const coverBtnClicked = await s.evaluate(buildClickButtonByTextExpr('添加封面'), tabId);
    if (!coverBtnClicked) {
      throw new CliError('未找到「添加封面」按钮');
    }

    const coverDeadline = Date.now() + Math.min(timeout, DEFAULT_COVER_INPUT_WAIT_MS);
    let coverSelector = null;
    let fallbackCoverSelector = null;
    while (true) {
      const resolved = await s.evaluate(buildResolveCoverInputSelectorExpr(), tabId);
      const candidate = typeof resolved === 'string' && resolved.trim() ? resolved.trim() : null;
      if (candidate === SELECTORS.coverInputMarked) {
        coverSelector = candidate;
        break;
      }
      fallbackCoverSelector = candidate;
      if (Date.now() >= coverDeadline) break;
      await sleep(pollIntervalMs);
    }
    if (!coverSelector) {
      coverSelector = fallbackCoverSelector;
    }
    if (!coverSelector) {
      throw new CliError('等待封面上传控件挂载超时');
    }
    await s.setFileInputFiles(coverSelector, [bundle.coverFile], tabId);

    const cropConfirmExpr = buildConfirmCoverCropExpr();
    const cropDeadline = Date.now() + Math.min(timeout, DEFAULT_COVER_INPUT_WAIT_MS);
    while (true) {
      const confirmRes = await s.evaluate(cropConfirmExpr, tabId);
      if (confirmRes?.clicked) break;
      if (Date.now() >= cropDeadline) {
        if (confirmRes?.hasCropDialog) {
          throw new CliError('等待「封面裁剪」弹窗确认按钮超时');
        }
        break;
      }
      await sleep(pollIntervalMs);
    }

    await pollUntil(async () => {
      const state = await readState();
      if (!state?.hasEditor) return null;
      return allImagesLoaded(state) ? state : null;
    }, '等待正文图片加载完成超时，已中止暂存离开', { code: 'XHS_BROKEN_IMAGE' });

    const finalState = await pollUntil(async () => {
      const state = await readState();
      if (!state?.hasEditor) return null;
      if (!allImagesLoaded(state)) return null;
      return state.autoSaved ? state : null;
    }, '等待「自动保存于」状态超时，未点击暂存离开');

    const saveClicked = await s.evaluate(buildClickButtonByTextExpr('暂存离开'), tabId);
    if (!saveClicked) {
      throw new CliError('未找到「暂存离开」按钮');
    }

    const beforeSet = new Set(beforeKeys);
    const flushDeadline = Date.now() + Math.min(timeout, DEFAULT_INDEXED_DB_FLUSH_MS);
    let afterKeys = await readDraftKeys();
    while (
      afterKeys.every((k) => beforeSet.has(k)) &&
      Date.now() < flushDeadline
    ) {
      await sleep(pollIntervalMs);
      afterKeys = await readDraftKeys();
    }

    const draftId = extractNewDraftUuid(beforeKeys, afterKeys);
    // 微信公开页外层容器自带 `text-align: justify`，保留原样式导入时会把长行内代码行拉出大空隙。
    await s.evaluate(buildPatchDraftAlignLeftExpr(draftId), tabId);
    const imageCount = Array.isArray(finalState?.images) ? finalState.images.length : 0;
    const wordCount = Number(finalState?.wordCount ?? 0) || 0;
    return {
      draftId,
      title: bundle.title,
      imageCount,
      wordCount,
    };
  }

  async function inspectDraft(uuid) {
    const cleanUuid = parseXhsDraftUuid(String(uuid ?? ''));
    const s = await ensureSession();
    if (!loggedIn) {
      await ensureLoggedIn();
    }
    const result = await s.evaluate(buildInspectDraftExpr(cleanUuid), tabId);
    if (!result) return null;
    return {
      uuid: parseXhsDraftUuid(String(result.uuid ?? cleanUuid)),
      updatedAt: result.updatedAt ?? null,
    };
  }

  async function close() {
    if (!session) return;
    const s = session;
    session = null;
    tabId = null;
    loggedIn = false;
    await s.close?.();
  }

  return {
    ensureLoggedIn,
    importArticle,
    inspectDraft,
    close,
  };
}
