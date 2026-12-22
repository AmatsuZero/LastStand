// 通用能力：把 Markdown 里"标记 class 的 HTML 块"（手写架构图/流程图卡片）渲染成 PNG，
// 上传到可替换的图床适配器，再把块替换成图片引用。纯产物层操作，不碰 content/posts/**。
//
// 为什么需要：掘金为防 XSS 过滤 <style>/内联样式，靠 CSS 着色的手写 div 图表在掘金只剩
// 裸文本节点，层级/颜色/箭头全丢。Markdown 降级保真度不够（横向流程被压成竖排 bullet），
// 渲染成图片可 100% 保真。
//
// 三个可替换抽象（通用性关键，新文章按约定 class 即可复用，不改代码）：
//   1. 识别器：可配置 class/选择器列表（默认 arch-diagram / pc-helper-diagram）
//   2. 渲染器：Chrome headless 把 HTML 片段渲染成 PNG（可注入以便测试）
//   3. 上传器：upload(localPath, sha) → publicUrl 的适配器（可替换图床）
//
// 接线：transform 阶段用 extractHtmlBlocks 把命中的块换成占位符、存进 collected，
// 让同步降级跳过它们；renderArticle（async）在 transform 之后 await renderAndReplace。

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

// 默认识别的 class。新文章用这些 class 包裹 HTML 块即可自动图片化。
export const DEFAULT_HTML_BLOCK_CLASSES = ['arch-diagram', 'pc-helper-diagram'];

// 渲染版本：参与图片 sha 计算。渲染逻辑/CSS 变化后递增此值 → 所有图片 URL 变化 →
// jsDelivr CDN 缓存失效（@main/<sha>.png 是 immutable 缓存，覆盖同名文件不刷新）。
// v2：注入博客扩展 CSS，修复 arch-diagram 浅色主题图在深色背景上变黑底黑字。
export const RENDER_VERSION = '2';

const PLACEHOLDER = (i) => `\u0000HTMLBLOCK${i}\u0000`;
const PLACEHOLDER_RE = /\u0000HTMLBLOCK(\d+)\u0000/g;

// Chrome 路径：优先环境变量，其次 macOS 默认安装位置。
function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
}

// 按 class 列表构造块起始行匹配：任意顺序的 class 属性中出现即可。
function startMatcher(classes) {
  const alts = classes.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`<div\\b[^>]*class\\s*=\\s*["'][^"']*\\b(?:${alts})\\b[^"']*["']`);
}

// 从 lines[start] 起按 <div>/</div> 配平找到块结束行。
function findBlockEnd(lines, start) {
  let depth = 0;
  for (let i = start; i < lines.length; i++) {
    depth += (lines[i].match(/<div\b/g) || []).length;
    depth -= (lines[i].match(/<\/div>/g) || []).length;
    if (depth <= 0) return i;
  }
  return lines.length - 1;
}

/**
 * transform 阶段调用：把命中的 HTML 块换成占位符，原块存入 collected。
 * 未命中时原样返回（默认行为不变）。
 */
export function extractHtmlBlocks(text, classes = DEFAULT_HTML_BLOCK_CLASSES, collected = []) {
  if (typeof text !== 'string' || !classes.length) return text;
  const start = startMatcher(classes);
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (start.test(lines[i])) {
      const end = findBlockEnd(lines, i);
      const block = lines.slice(i, end + 1).join('\n');
      collected.push({ sha: sha256(block + '|render-v' + RENDER_VERSION), html: block });
      out.push(PLACEHOLDER(collected.length - 1));
      i = end + 1;
    } else {
      out.push(lines[i]);
      i++;
    }
  }
  return out.join('\n');
}

function sha256(s) {
  return createHash('sha256').update(s).digest('hex');
}

// 默认渲染器：Chrome headless + CDP 把 HTML 块渲染成 PNG。
// 用 CDP 读取内容真实高度再截图，避免 --screenshot 固定 viewport 产生的大片空白。
// 返回 PNG Buffer。可通过 opts.renderer 注入自定义实现以便测试。
export async function chromeRenderer(html, { width = 1000, scale = 2, port = 0, css = '', background = '#ffffff' } = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'syndicate-html2img-'));
  const htmlFile = path.join(tmp, 'block.html');
  // 背景默认白色、固定浅色配色：博客的架构图 CSS 都是浅色主题（深色文字），
  // 若这里设深色背景会变成黑底黑字。PC 开播助手的图自带内联深色背景样式，不受影响。
  // css 参数注入页面的扩展样式（如 assets/css/extended/cocostennis-diagrams.css），
  // 让靠 CSS 类着色的图（arch-diagram）也能正确渲染。
  const doc = `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light"><style>
    *{box-sizing:border-box}
    html,body{margin:0;padding:16px;background:${background};color:#222;
      font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
    body{width:${width}px}
  </style><style>${css}</style></head><body>${html}</body></html>`;
  await writeFile(htmlFile, doc, 'utf8');

  const debugPort = port || 9300 + Math.floor(Math.random() * 500);
  const chrome = spawn(chromePath(), [
    '--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${path.join(tmp, 'profile')}`,
    'about:blank',
  ], { stdio: 'ignore' });

  let ws;
  try {
    // 等 CDP 端口就绪。
    let version;
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
        if (res.ok) { version = await res.json(); break; }
      } catch { /* 还没起来 */ }
      await pause(100);
    }
    if (!version) throw new Error('Chrome CDP 启动超时');

    // 新建一个 target 并连它的 WebSocket。
    const targetRes = await fetch(`http://127.0.0.1:${debugPort}/json/new?file://${htmlFile}`, { method: 'PUT' });
    const target = await targetRes.json();
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let seq = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

    await send('Page.enable');
    // 等页面加载完成（load 事件）。
    const loaded = new Promise((resolve) => {
      const handler = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.method === 'Page.loadEventFired') { ws.removeEventListener('message', handler); resolve(); }
      };
      ws.addEventListener('message', handler);
    });
    await send('Page.navigate', { url: `file://${htmlFile}` });
    await Promise.race([loaded, pause(10_000)]);

    // 先给一个足够大的 viewport，让 body 按设定宽度完整排版。
    await send('Emulation.setDeviceMetricsOverride', {
      width: width + 64, height: 4000, deviceScaleFactor: 1, mobile: false,
    });
    await pause(200);
    // 读真实内容尺寸：scrollWidth/scrollHeight 才是内容边界，contentSize 是 viewport 尺寸。
    const dim = await send('Runtime.evaluate', {
      expression: 'JSON.stringify({w:document.body.scrollWidth,h:document.body.scrollHeight})',
      returnByValue: true,
    });
    const { w, h } = JSON.parse(dim.result.value);
    const cssW = Math.max(1, Math.ceil(w));
    const cssH = Math.max(1, Math.ceil(h));
    // 按真实内容尺寸 + 缩放截图，PNG 精确贴合内容、无空白。
    await send('Emulation.setDeviceMetricsOverride', {
      width: cssW, height: cssH, deviceScaleFactor: scale, mobile: false,
    });
    const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    return Buffer.from(data, 'base64');
  } finally {
    if (ws) { try { ws.close(); } catch { /* ignore */ } }
    chrome.kill('SIGKILL');
    // Chrome 被 kill 后 profile 子目录可能仍在写入，rm 会撞 ENOTEMPTY 竞态；
    // 临时目录由 OS 回收即可，清理失败不影响渲染结果。
    try { await rm(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); }
    catch { /* ignore: 临时目录无害 */ }
  }
}

/**
 * renderArticle 阶段调用：把占位符替换成上传后的图片引用。
 * collected 由 extractHtmlBlocks 填充；uploader 是 upload(localPath, sha) → publicUrl。
 * alt 用块的 SHA 前缀保证稳定、可追溯。
 */
export async function renderAndReplace(text, collected, uploader, { renderer = chromeRenderer, rendererOptions = {}, tmpDir } = {}) {
  if (!collected?.length || !PLACEHOLDER_RE.test(text)) return text;
  PLACEHOLDER_RE.lastIndex = 0; // 重置，避免 test 改变 lastIndex
  const dir = tmpDir ?? await mkdtemp(path.join(os.tmpdir(), 'syndicate-html2img-out-'));
  const replacements = new Map();
  try {
    for (let i = 0; i < collected.length; i++) {
      const { sha, html } = collected[i];
      const png = await renderer(html, rendererOptions);
      const localPath = path.join(dir, `${sha}.png`);
      await writeFile(localPath, png);
      const url = await uploader(localPath, sha);
      replacements.set(i, `![架构图 ${sha.slice(0, 8)}](${url})`);
    }
    return text.replace(PLACEHOLDER_RE, (_, i) => replacements.get(Number(i)) ?? '');
  } finally {
    if (!tmpDir) await rm(dir, { recursive: true, force: true });
  }
}
