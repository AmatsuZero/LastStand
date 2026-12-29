// 轻量级 Chrome CDP 客户端与无头渲染辅助工具。
// 使用 Node 24 原生 globalThis.WebSocket 与 globalThis.fetch（可注入用于单元测试），零新增依赖。

import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { renderMermaid } from './zhihu-mermaid.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DEFAULT_TIMEOUT = 15_000;

export function defaultChromePath() {
  return process.env.CHROME_PATH || DEFAULT_CHROME_PATH;
}

export async function readActivePort(profileDir) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  let content;
  try {
    content = await readFile(portFile, 'utf8');
  } catch {
    return null;
  }
  const lines = content.split(/\r?\n/);
  const rawPort = (lines[0] ?? '').trim();
  if (!/^\d+$/.test(rawPort)) return null;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return null;
  const wsPath = (lines[1] ?? '').trim();
  return wsPath ? { port, wsPath } : { port };
}

function assertLoopbackWsUrl(wsUrl) {
  let parsed;
  try {
    parsed = new URL(wsUrl);
  } catch {
    throw new Error(`无效的 Chrome CDP WebSocket 地址：${wsUrl}`);
  }
  if ((parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') || parsed.hostname !== '127.0.0.1') {
    throw new Error(`Chrome CDP 仅允许连接 127.0.0.1，收到：${wsUrl}`);
  }
  return wsUrl;
}

function assertPngBuffer(buf, label) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw new Error(`${label}渲染返回空 PNG`);
  }
  if (buf.length < PNG_SIGNATURE.length || !buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error(`${label}未生成有效 PNG`);
  }
  return buf;
}

async function probeVersion(port, fetchImpl, timeout = DEFAULT_TIMEOUT) {
  const res = await fetchImpl(`http://127.0.0.1:${port}/json/version`, {
    signal: AbortSignal.timeout(Math.min(timeout, 2_000)),
  });
  if (!res?.ok) {
    throw new Error(`Chrome CDP /json/version 返回异常状态：${res?.status}`);
  }
  return res.json();
}

async function connectWebSocket(wsUrl, WebSocketImpl, timeout) {
  const ws = new WebSocketImpl(wsUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`Chrome CDP WebSocket 连接超时（${timeout}ms）`));
    }, timeout);
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (err) => {
      cleanup();
      reject(err instanceof Error ? err : new Error('Chrome CDP WebSocket 连接失败'));
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Chrome CDP WebSocket 连接已关闭'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
    };
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('error', onError, { once: true });
    ws.addEventListener('close', onClose, { once: true });
  });
  return ws;
}

async function cleanupDir(dir) {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    // Chrome 退出时临时目录可能存在短暂竞态，失败不影响结果。
  }
}

export async function createChromeSession({
  profileDir,
  chromePath = defaultChromePath(),
  headless = false,
  spawnProcess = spawn,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  timeout = DEFAULT_TIMEOUT,
  disconnectOnly: explicitDisconnectOnly,
} = {}) {
  if (!profileDir) {
    throw new Error('createChromeSession 需要指定 profileDir');
  }

  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(profileDir, 0o700);
  }

  const portFile = path.join(profileDir, 'DevToolsActivePort');
  let active = await readActivePort(profileDir);
  let version = null;
  let reused = false;

  if (active) {
    try {
      version = await probeVersion(active.port, fetchImpl, timeout);
      reused = true;
    } catch {
      await rm(portFile, { force: true });
      active = null;
    }
  } else {
    await rm(portFile, { force: true });
  }

  let child = null;
  if (!reused) {
    const args = [
      `--user-data-dir=${profileDir}`,
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      '--no-first-run',
      '--no-default-browser-check',
    ];
    if (headless) {
      args.push('--headless=new', '--disable-gpu', '--hide-scrollbars');
    }
    const proxyServer = (
      process.env.SYNDICATE_CHROME_PROXY
      || process.env.https_proxy
      || process.env.HTTPS_PROXY
      || ''
    ).trim();
    if (proxyServer) {
      args.push(`--proxy-server=${proxyServer}`);
      args.push('--proxy-bypass-list=127.0.0.1;localhost;::1');
    }
    args.push('about:blank');

    child = spawnProcess(chromePath, args, { stdio: 'ignore' });
    let earlyError = null;
    const onError = (err) => { earlyError = err; };
    const onExit = (code, signal) => {
      earlyError = new Error(`Chrome 进程提前退出（code=${code}, signal=${signal}）`);
    };
    child?.once?.('error', onError);
    child?.once?.('exit', onExit);
    try {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (earlyError) throw earlyError;
        const candidate = await readActivePort(profileDir);
        if (candidate) {
          try {
            version = await probeVersion(candidate.port, fetchImpl, timeout);
            active = candidate;
            break;
          } catch {
            // 进程刚写完端口文件时 HTTP 服务可能尚未就绪。
          }
        }
        await pause(50);
      }
      if (!active || !version) {
        throw earlyError || new Error(`Chrome CDP 启动超时（${timeout}ms）`);
      }
    } catch (err) {
      try { child?.kill?.('SIGTERM'); } catch { /* ignore */ }
      throw err;
    } finally {
      child?.off?.('error', onError);
      child?.off?.('exit', onExit);
    }
  }

  const wsUrl = version?.webSocketDebuggerUrl
    || (active.wsPath ? `ws://127.0.0.1:${active.port}${active.wsPath}` : '');
  if (!wsUrl) {
    if (child) { try { child.kill('SIGTERM'); } catch { /* ignore */ } }
    throw new Error('Chrome CDP 未返回 webSocketDebuggerUrl');
  }
  try {
    assertLoopbackWsUrl(wsUrl);
  } catch (err) {
    if (child) { try { child.kill('SIGTERM'); } catch { /* ignore */ } }
    throw err;
  }

  let ws;
  try {
    ws = await connectWebSocket(wsUrl, WebSocketImpl, timeout);
  } catch (err) {
    if (child) { try { child.kill('SIGTERM'); } catch { /* ignore */ } }
    throw err;
  }

  const disconnectOnly = reused || Boolean(explicitDisconnectOnly);
  const pending = new Map();
  const eventListeners = new Set();
  const tabs = new Map();
  let currentTargetId = null;
  let seq = 0;
  let closed = false;

  const rejectAllPending = (err) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(`CDP 错误：${msg.error.message || JSON.stringify(msg.error)}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'Target.detachedFromTarget') {
      const detachedSessionId = msg.params?.sessionId;
      for (const [id, tab] of tabs.entries()) {
        if (tab.sessionId === detachedSessionId) tabs.delete(id);
      }
    }
    for (const listener of eventListeners) {
      listener(msg);
    }
  });

  ws.addEventListener('close', () => {
    closed = true;
    rejectAllPending(new Error('Chrome CDP 连接已关闭'));
  });

  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (closed) {
      reject(new Error('Chrome CDP 连接已关闭'));
      return;
    }
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP 命令超时：${method}（${timeout}ms）`));
    }, timeout);
    pending.set(id, { resolve, reject, timer });
    const payload = sessionId ? { id, sessionId, method, params } : { id, method, params };
    try {
      ws.send(JSON.stringify(payload));
    } catch (err) {
      clearTimeout(timer);
      pending.delete(id);
      reject(err);
    }
  });

  const ensureTab = async (targetId = currentTargetId) => {
    if (!targetId) {
      throw new Error('没有可用的标签页，请先调用 openTab');
    }
    let tab = tabs.get(targetId);
    if (!tab) {
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      tab = { targetId, sessionId, pageEnabled: false };
      tabs.set(targetId, tab);
    }
    return tab;
  };

  return {
    port: active.port,
    profileDir,
    disconnectOnly,

    async openTab(url = 'about:blank', { background = false } = {}) {
      const { targetId } = await send('Target.createTarget', background ? { url, background: true } : { url });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      tabs.set(targetId, { targetId, sessionId, pageEnabled: false });
      currentTargetId = targetId;
      return targetId;
    },

    async selectTab(targetId) {
      await ensureTab(targetId);
      currentTargetId = targetId;
    },

    async closeTab(targetId = currentTargetId) {
      if (!targetId) return;
      try {
        await send('Target.closeTarget', { targetId });
      } finally {
        tabs.delete(targetId);
        if (currentTargetId === targetId) {
          currentTargetId = tabs.keys().next().value ?? null;
        }
      }
    },

    async navigate(url, targetId) {
      const tab = await ensureTab(targetId);
      if (!tab.pageEnabled) {
        await send('Page.enable', {}, tab.sessionId);
        tab.pageEnabled = true;
      }
      let resolveLoad;
      const loaded = new Promise((resolve) => { resolveLoad = resolve; });
      const onEvent = (msg) => {
        if (msg.method === 'Page.loadEventFired' && msg.sessionId === tab.sessionId) {
          resolveLoad();
        }
      };
      eventListeners.add(onEvent);
      let timer;
      try {
        const res = await send('Page.navigate', { url }, tab.sessionId);
        if (res?.errorText) {
          throw new Error(`页面导航失败：${res.errorText}`);
        }
        const timedOut = new Promise((resolve) => {
          timer = setTimeout(resolve, timeout);
        });
        await Promise.race([loaded, timedOut]);
      } finally {
        clearTimeout(timer);
        eventListeners.delete(onEvent);
      }
    },

    async evaluate(expression, targetId) {
      const tab = await ensureTab(targetId);
      const res = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      }, tab.sessionId);
      if (res?.exceptionDetails) {
        const detail = res.exceptionDetails.exception?.description
          || res.exceptionDetails.text
          || 'Runtime.evaluate 执行失败';
        throw new Error(detail);
      }
      return res?.result?.value;
    },

    async setFileInputFiles(selector, files, targetId) {
      const tab = await ensureTab(targetId);
      const doc = await send('DOM.getDocument', { depth: 0 }, tab.sessionId);
      const { nodeId } = await send('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector,
      }, tab.sessionId);
      if (!nodeId) {
        throw new Error(`未找到文件上传控件：${selector}`);
      }
      await send('DOM.setFileInputFiles', { nodeId, files }, tab.sessionId);
    },

    async captureScreenshot({ width, height, scale = 1, captureBeyondViewport = true, clip } = {}, targetId) {
      const tab = await ensureTab(targetId);
      if (width > 0 && height > 0) {
        await send('Emulation.setDeviceMetricsOverride', {
          width: Math.ceil(width),
          height: Math.ceil(height),
          deviceScaleFactor: scale,
          mobile: false,
        }, tab.sessionId);
      }
      const params = {
        format: 'png',
        captureBeyondViewport,
      };
      if (clip) {
        params.clip = clip;
      }
      const { data } = await send('Page.captureScreenshot', params, tab.sessionId);
      if (!data) {
        throw new Error('Page.captureScreenshot 未返回图片数据');
      }
      return Buffer.from(data, 'base64');
    },

    async listTabs() {
      const res = await fetchImpl(`http://127.0.0.1:${active.port}/json/list`, {
        signal: AbortSignal.timeout(Math.min(timeout, 2_000)),
      });
      if (!res.ok) return [];
      const list = await res.json();
      return Array.isArray(list)
        ? list.filter((t) => t && t.type === 'page' && t.id && t.webSocketDebuggerUrl)
        : [];
    },

    async bringToFront(targetId) {
      const tab = await ensureTab(targetId);
      await send('Page.bringToFront', {}, tab.sessionId);
    },

    async clickAt(x, y, targetId) {
      const tab = await ensureTab(targetId);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, tab.sessionId);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, tab.sessionId);
    },

    async close() {
      if (closed) return;
      closed = true;
      rejectAllPending(new Error('Chrome CDP 连接已关闭'));
      try { ws.close(); } catch { /* ignore */ }
      if (!disconnectOnly && child) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
    },
  };
}

async function withChromeSession(existingSession, fn) {
  if (existingSession) {
    return fn(existingSession);
  }
  const tmpProfile = await mkdtemp(path.join(os.tmpdir(), 'syndicate-chrome-'));
  const session = await createChromeSession({ profileDir: tmpProfile, headless: true });
  try {
    return await fn(session);
  } finally {
    try { await session.close(); } catch { /* ignore */ }
    await cleanupDir(tmpProfile);
  }
}

async function withTempHtmlFile(html, fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syndicate-render-'));
  const htmlFile = path.join(dir, 'page.html');
  await writeFile(htmlFile, html, 'utf8');
  try {
    return await fn(pathToFileURL(htmlFile).href);
  } finally {
    await cleanupDir(dir);
  }
}

const WAIT_ASSETS_EXPR = `(async () => {
  if (document.readyState !== 'complete') {
    await new Promise((resolve) => window.addEventListener('load', resolve, { once: true }));
  }
  if (document.fonts?.ready) {
    await document.fonts.ready.catch(() => {});
  }
  const images = Array.from(document.images || []);
  await Promise.all(images.map((img) => {
    if (img.complete) {
      return img.decode ? img.decode().catch(() => {}) : Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => (img.decode ? img.decode().catch(() => {}) : Promise.resolve()).then(resolve);
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', resolve, { once: true });
    });
  }));
  return true;
})()`;

export async function renderMermaidWithChrome(source, session, opts) {
  return withChromeSession(session, async (s) => {
    let tabId;
    const browserAdapter = {
      async openTab(url) {
        tabId = await s.openTab(url);
        return tabId;
      },
      async evaluate(expr) {
        // zhihu-mermaid.js 传入函数体语法（含顶层 return），需要包裹为异步 IIFE。
        return s.evaluate(`(async () => { ${expr} })()`, tabId);
      },
      async closeTab(handle) {
        await s.closeTab(handle);
      },
    };
    // Mermaid htmlLabels:false 下节点内的 <br/> 会变成换行符并触发 splitLineToFitWidth 报错，先归一化为空格。
    const normalized = String(source ?? '').replace(/<br\s*\/?>/gi, ' ');
    const base64 = await renderMermaid(normalized, browserAdapter, opts);
    return assertPngBuffer(Buffer.from(base64, 'base64'), 'Mermaid ');
  });
}

export async function renderSvgToPng(svgText, session, { maxWidth = 1600, scale = 2 } = {}) {
  if (typeof svgText !== 'string' || !svgText.trim()) {
    throw new Error('SVG 内容为空');
  }
  if (/<(?:[a-z0-9_-]+:)?script\b/i.test(svgText)) {
    throw new Error('SVG 不允许包含 <script> 标签');
  }
  const encodedSvg = Buffer.from(svgText, 'utf8').toString('base64');
  const html = `<!doctype html><html><head><meta charset="utf-8">`
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:">`
    + `<style>html,body{margin:0;padding:0;background:#ffffff;overflow:hidden}svg{display:block}</style>`
    + `</head><body></body></html>`;

  return withTempHtmlFile(html, (fileUrl) => withChromeSession(session, async (s) => {
    const tabId = await s.openTab('about:blank');
    try {
      await s.navigate(fileUrl, tabId);
      const dims = await s.evaluate(`(() => {
        const raw = new TextDecoder().decode(Uint8Array.from(atob(${JSON.stringify(encodedSvg)}), (c) => c.charCodeAt(0)));
        const doc = new DOMParser().parseFromString(raw, 'image/svg+xml');
        if (doc.querySelector('parsererror')) return { error: 'SVG 解析失败' };
        const svg = doc.documentElement;
        if (!svg || svg.localName !== 'svg') return { error: '根节点不是 SVG' };
        if (svg.querySelector('script, foreignObject')) return { error: 'SVG 含不安全元素' };
        const imported = document.importNode(svg, true);
        document.body.innerHTML = '';
        document.body.appendChild(imported);
        let w = 0, h = 0;
        const vb = imported.getAttribute('viewBox');
        if (vb) {
          const parts = vb.trim().split(/[\\s,]+/).map(Number);
          if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
            w = parts[2];
            h = parts[3];
          }
        }
        if (!(w > 0 && h > 0)) {
          const aw = parseFloat(imported.getAttribute('width') || '');
          const ah = parseFloat(imported.getAttribute('height') || '');
          if (aw > 0 && ah > 0) { w = aw; h = ah; }
        }
        if (!(w > 0 && h > 0)) {
          const rect = imported.getBoundingClientRect();
          w = rect.width;
          h = rect.height;
        }
        if (!(w > 0 && h > 0)) return { error: 'SVG 尺寸无效' };
        const ratio = w > ${Number(maxWidth)} ? ${Number(maxWidth)} / w : 1;
        const outW = Math.max(1, Math.ceil(w * ratio));
        const outH = Math.max(1, Math.ceil(h * ratio));
        imported.style.removeProperty('max-width');
        imported.setAttribute('width', String(outW));
        imported.setAttribute('height', String(outH));
        return { width: outW, height: outH };
      })()`, tabId);
      if (!dims || dims.error || !(dims.width > 0 && dims.height > 0)) {
        throw new Error(`SVG 渲染失败：${dims?.error || '尺寸无效'}`);
      }
      const png = await s.captureScreenshot({ width: dims.width, height: dims.height, scale }, tabId);
      return assertPngBuffer(png, 'SVG ');
    } finally {
      await s.closeTab(tabId);
    }
  }));
}

export async function renderHtmlBlockToPng(html, session, { width = 1000, scale = 2, css = '', background = '#ffffff' } = {}) {
  const doc = `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light"><style>
    *{box-sizing:border-box}
    html,body{margin:0;padding:16px;background:${background};color:#222;
      font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
    body{width:${width}px}
  </style><style>${css}</style></head><body>${html}</body></html>`;

  return withTempHtmlFile(doc, (fileUrl) => withChromeSession(session, async (s) => {
    const tabId = await s.openTab('about:blank');
    try {
      await s.navigate(fileUrl, tabId);
      const dim = await s.evaluate(`(async () => {
        await ${WAIT_ASSETS_EXPR};
        return { w: document.body.scrollWidth, h: document.body.scrollHeight };
      })()`, tabId);
      const cssW = Math.max(1, Math.ceil(dim?.w || width));
      const cssH = Math.max(1, Math.ceil(dim?.h || 1));
      const png = await s.captureScreenshot({ width: cssW, height: cssH, scale }, tabId);
      return assertPngBuffer(png, 'HTML 块');
    } finally {
      await s.closeTab(tabId);
    }
  }));
}

export async function renderCoverOverlayToPng(html, session, { width = 900, height = 383, scale = 1 } = {}) {
  return withTempHtmlFile(html, (fileUrl) => withChromeSession(session, async (s) => {
    const tabId = await s.openTab('about:blank');
    try {
      await s.navigate(fileUrl, tabId);
      await s.evaluate(WAIT_ASSETS_EXPR, tabId);
      const png = await s.captureScreenshot({
        width,
        height,
        scale,
        captureBeyondViewport: false,
        clip: { x: 0, y: 0, width, height, scale: 1 },
      }, tabId);
      return assertPngBuffer(png, '封面图');
    } finally {
      await s.closeTab(tabId);
    }
  }));
}
