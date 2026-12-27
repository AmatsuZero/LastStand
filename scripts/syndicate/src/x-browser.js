// X Articles（x.com/compose/articles）Chrome CDP 适配器。
// 所有 DOM 选择器集中定义在顶部 SELECTORS，已于 2026-12 在 X 新版 Lexical 编辑器实测验证。

import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { CliError, parseXArticleId, xEditUrl } from './args.js';

export const X_ORIGIN = 'https://x.com';
export const X_ARTICLES_URL = `${X_ORIGIN}/compose/articles`;

export const SELECTORS = {
  editor: '.x-article-editor[contenteditable="true"]',
  title: 'textarea[placeholder="添加标题"], textarea[placeholder*="title" i]',
  coverInput: 'input.sr-only[type="file"][accept*="image/png"]',
  inlineMediaInput: '.relative.pt-8.pb-24 > input.hidden[type="file"]',
};

const sha256 = (value) => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');

export function parseDraftIdFromUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  try {
    return parseXArticleId(url);
  } catch {
    return null;
  }
}

export function createXClient({ session, onWaitLogin, pollIntervalMs = 500, timeoutMs = 45_000 } = {}) {
  if (!session) throw new Error('createXClient 需要 Chrome session');
  let tabId = null;

  async function ensureTab() {
    if (tabId) return tabId;
    tabId = await session.openTab(X_ARTICLES_URL);
    return tabId;
  }

  async function waitUntil(checkFn, message, limitMs = timeoutMs) {
    const deadline = Date.now() + limitMs;
    while (Date.now() < deadline) {
      const result = await checkFn();
      if (result) return result;
      await pause(pollIntervalMs);
    }
    throw new CliError(message);
  }

  async function waitUploadsAndSave(tab) {
    await waitUntil(async () => {
      const state = await session.evaluate(`(() => {
        const text = document.body?.innerText || '';
        return {
          uploading: text.includes('正在上传') || text.includes('Uploading'),
          saving: text.includes('正在保存') || text.includes('Saving'),
          saved: text.includes('已保存') || text.includes('Saved'),
        };
      })()`, tab);
      return state && !state.uploading && !state.saving;
    }, '等待 X Articles 上传或保存超时');
  }

  async function setTitle(tab, title) {
    await session.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(SELECTORS.title)});
      if (!el) throw new Error('未找到 X Articles 标题输入框');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter ? setter.call(el, ${JSON.stringify(title)}) : (el.value = ${JSON.stringify(title)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`, tab);
  }

  async function clearEditor(tab) {
    await session.evaluate(`(() => {
      const ed = document.querySelector(${JSON.stringify(SELECTORS.editor)});
      if (!ed) throw new Error('未找到 X Articles 正文编辑器');
      ed.focus();
      const r = document.createRange();
      r.selectNodeContents(ed);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
      document.execCommand('delete', false, null);
      return true;
    })()`, tab);
  }

  async function pasteHtmlChunk(tab, html) {
    const b64 = Buffer.from(html, 'utf8').toString('base64');
    await session.evaluate(`(() => {
      const ed = document.querySelector(${JSON.stringify(SELECTORS.editor)});
      if (!ed) throw new Error('未找到 X Articles 正文编辑器');
      ed.focus();
      const last = ed.lastElementChild || ed;
      const r = document.createRange();
      r.selectNodeContents(last);
      r.collapse(false);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
      const raw = new TextDecoder().decode(Uint8Array.from(atob(${JSON.stringify(b64)}), (c) => c.charCodeAt(0)));
      const dt = new DataTransfer();
      dt.setData('text/html', raw);
      dt.setData('text/plain', raw.replace(/<[^>]+>/g, ''));
      ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      return true;
    })()`, tab);
    await pause(400);
  }

  async function writeContent(tab, bundle) {
    await setTitle(tab, bundle.title);
    if (bundle.coverFile) {
      await session.setFileInputFiles(SELECTORS.coverInput, [bundle.coverFile], tab);
      await waitUploadsAndSave(tab);
    }
    await clearEditor(tab);
    const assetFiles = new Map((bundle.assets ?? []).map((a) => [a.marker, a.filePath]));
    const chunks = bundle.chunks ?? [{ type: 'html', html: bundle.html ?? '' }];
    for (const chunk of chunks) {
      if (chunk.type === 'html' && chunk.html) {
        await pasteHtmlChunk(tab, chunk.html);
      } else if (chunk.type === 'asset') {
        const filePath = assetFiles.get(chunk.marker);
        if (!filePath) throw new CliError(`缺少待上传资产文件: ${chunk.marker}`);
        await session.setFileInputFiles(SELECTORS.inlineMediaInput, [filePath], tab);
        await pause(1200);
        await waitUploadsAndSave(tab);
      }
    }
    await waitUploadsAndSave(tab);
  }

  return {
    async ensureLogin() {
      const tab = await ensureTab();
      await session.navigate(X_ARTICLES_URL, tab);
      const needsLogin = await session.evaluate(`(() => {
        const href = location.href || '';
        return href.includes('/login') || href.includes('/onboarding') || href.includes('/i/flow/login');
      })()`, tab);
      if (needsLogin) {
        onWaitLogin?.();
        await waitUntil(async () => session.evaluate(`(() => {
          const href = location.href || '';
          return href.includes('/compose/articles') && !href.includes('/login') && !href.includes('/onboarding');
        })()`, tab), '等待 X 登录超时', 180_000);
      }
    },

    async createDraft(bundle) {
      const tab = await ensureTab();
      await session.navigate(`${X_ARTICLES_URL}?action=create`, tab);
      const draftId = await waitUntil(async () => {
        const href = await session.evaluate('location.href', tab);
        return parseDraftIdFromUrl(href);
      }, '创建 X Articles 草稿后未跳转至编辑页');
      await waitUntil(() => session.evaluate(`Boolean(document.querySelector(${JSON.stringify(SELECTORS.editor)}))`, tab), '等待 X Articles 编辑器加载超时');
      await writeContent(tab, bundle);
      return { draft_id: draftId, url: xEditUrl(draftId), fingerprint: sha256(bundle.title + '\n' + (bundle.html ?? '')) };
    },

    async updateDraft(draftId, bundle) {
      const id = parseXArticleId(draftId);
      const tab = await ensureTab();
      await session.navigate(xEditUrl(id), tab);
      await waitUntil(() => session.evaluate(`Boolean(document.querySelector(${JSON.stringify(SELECTORS.editor)}))`, tab), '等待 X Articles 编辑器加载超时');
      await writeContent(tab, bundle);
      return { draft_id: id, url: xEditUrl(id), fingerprint: sha256(bundle.title + '\n' + (bundle.html ?? '')) };
    },

    async inspect(draftId) {
      const id = parseXArticleId(draftId);
      const tab = await ensureTab();
      await session.navigate(xEditUrl(id), tab);
      await pause(1500);
      const info = await session.evaluate(`(() => {
        const title = document.querySelector(${JSON.stringify(SELECTORS.title)})?.value || '';
        const ed = document.querySelector(${JSON.stringify(SELECTORS.editor)});
        const text = ed?.innerText || '';
        const tableCount = ed?.querySelectorAll('table').length || 0;
        const imgCount = ed?.querySelectorAll('img').length || 0;
        const href = location.href || '';
        return { title, textLen: text.length, tableCount, imgCount, href, hasEditor: Boolean(ed) };
      })()`, tab);
      if (!info?.hasEditor) {
        return { id, url: info?.href || xEditUrl(id), published: false, missing: true, fingerprint: null };
      }
      return {
        id,
        url: xEditUrl(id),
        published: false,
        title: info.title,
        tableCount: info.tableCount,
        imgCount: info.imgCount,
        fingerprint: sha256(JSON.stringify({ title: info.title, textLen: info.textLen, tableCount: info.tableCount, imgCount: info.imgCount })),
      };
    },

    async close() {
      await session.close();
    },
  };
}
