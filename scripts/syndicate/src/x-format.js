// X Articles 格式化与预览/封面 HTML 生成（基于 2026-12 实测 X 新版 Lexical 编辑器）。
//
// 已验证的 X Articles Lexical 行为：
//   - 原生支持 table / tr / th / td（无需把表格渲染成 PNG）；
//   - <h1> 映射为 X 大节标题（h2, 19px），<h2> 映射为子标题（h3, 17px）；
//   - 代码块必须使用裸 <pre>（不嵌套 <code>），否则 Lexical 会生成双层 x-article-code-panel；
//   - 单个代码块上限 4,000 字符，超限会提示警告；
//   - 行内 <code> 会被 Lexical 粘贴剥离为纯文本，这里直接输出纯文本；
//   - 不支持原生脚注 / Mermaid / <details> / <video>，分别做文末列表 / 图片占位符 / 展开 / 链接降级。

import { createHash } from 'node:crypto';
import path from 'node:path';
import { readFile, realpath } from 'node:fs/promises';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { sanitizeCorporate, isAnglePlaceholder } from './transform.js';
import { sanitizeSensitiveTopics } from './sanitizeSensitive.js';
import { unwrapDetailsTags, WECHAT_HTML_BLOCK_CLASSES } from './wechat-format.js';
import { extractHtmlBlocks, RENDER_VERSION } from './htmlBlockToImage.js';

export const X_FORMAT_VERSION = '1';
export const X_COVER_WIDTH = 1200;
export const X_COVER_HEIGHT = 480;
export const X_MAX_CODE_BLOCK_CHARS = 4000;
export const X_MAX_TITLE_CHARS = 100;

const parser = unified().use(remarkParse).use(remarkGfm);
const MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.svg', 'image/svg+xml'],
]);
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ESCAPE[ch]);

const FOOTNOTE_ASSET_RE = /^[ \t]*<(?:link\b[^>]*\bhref\s*=\s*["']?\.\/footnotes\.css["']?[^>]*>|script\b[^>]*\bsrc\s*=\s*["']?\.\/footnotes\.js["']?[^>]*>(?:<\/script>)?)[ \t]*$/gim;
const VIDEO_TAG_RE = /^<video\b[^>]*\bsrc\s*=\s*(["'])([^"']+)\1[^>]*>\s*<\/video>$/i;
const YOUTUBE_WRAPPED_RE = /<div\b[^>]*style\s*=\s*["'][^"']*padding-bottom[^"']*["'][^>]*>\s*<iframe\b[^>]*\bsrc\s*=\s*["']https:\/\/www\.youtube\.com\/embed\/([\w-]+)[^"']*["'][^>]*>\s*<\/iframe>\s*<\/div>/i;
const YOUTUBE_IFRAME_RE = /<iframe\b[^>]*\bsrc\s*=\s*["']https:\/\/www\.youtube\.com\/embed\/([\w-]+)[^"']*["'][^>]*>\s*<\/iframe>/i;
const ASSET_MARKER_RE = /SYNDICATE_ASSET_(\d+)/;
const HTMLBLOCK_PLACEHOLDER_RE = /\u0000HTMLBLOCK(\d+)\u0000/g;
const HTMLBLOCK_TOKEN_PREFIX = 'SYNDICATE_HTMLBLOCK_TOKEN_';
const HTMLBLOCK_TOKEN_RE = /SYNDICATE_HTMLBLOCK_TOKEN_(\d+)/g;
const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

function parseUrl(value, base) {
  try {
    return new URL(value, base);
  } catch {
    throw new Error(`无效 URL: ${value}`);
  }
}

function publicUrl(value, permalink) {
  const target = parseUrl(value, permalink);
  if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) {
    throw new Error(`不支持 URL: ${value}`);
  }
  return target.href;
}

function stripFootnoteAssets(markdown) {
  return markdown
    .split(/(```[\s\S]*?```)/)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(FOOTNOTE_ASSET_RE, '')))
    .join('');
}

async function resolveLocalImage(value, { permalink, baseURL, assetDir }) {
  const decoded = decodeURIComponent(value.split(/[?#]/, 1)[0]);
  if (/(^|\/)\.\.?($|\/)/.test(decoded)) throw new Error(`本地图片路径越界: ${value}`);
  const source = parseUrl(value, permalink);
  const base = parseUrl(baseURL, permalink);
  if (source.origin !== base.origin) {
    throw new Error(`不支持外部图片，请先下载到 Hugo 资源目录: ${value}`);
  }
  const prefix = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  if (!source.pathname.startsWith(prefix)) {
    throw new Error(`同源图片不在 baseURL 路径内: ${value}`);
  }
  const candidate = path.resolve(assetDir, decodeURIComponent(source.pathname.slice(prefix.length)));
  const root = await realpath(assetDir);
  let file;
  try {
    file = await realpath(candidate);
  } catch {
    throw new Error(`本地图片不存在或不可读: ${value}`);
  }
  if (file !== root && !file.startsWith(root + path.sep)) {
    throw new Error(`本地图片路径越界: ${value}`);
  }
  const mime = MIME.get(path.extname(file).toLowerCase());
  if (!mime) throw new Error(`不支持的图片格式: ${value}`);
  const data = await readFile(file);
  if (!data.length || data.length > MAX_IMAGE_BYTES) {
    throw new Error(`图片为空或超过 8 MiB: ${value}`);
  }
  return { filename: path.basename(file), mime, base64: data.toString('base64') };
}

function splitChunks(blocks, assets) {
  const assetByMarker = new Map(assets.map((a) => [a.marker, a]));
  const chunks = [];
  let htmlBuffer = '';
  const flush = () => {
    if (htmlBuffer) {
      chunks.push({ type: 'html', html: htmlBuffer });
      htmlBuffer = '';
    }
  };
  for (const block of blocks) {
    const markerOnly = /^<p>(SYNDICATE_ASSET_\d+)<\/p>\n?$/.exec(block);
    if (markerOnly && assetByMarker.has(markerOnly[1])) {
      flush();
      chunks.push({ type: 'asset', marker: markerOnly[1] });
    } else {
      htmlBuffer += block;
    }
  }
  flush();
  return chunks;
}

export async function prepareXArticle(markdown, {
  title,
  sourceTitle = title,
  permalink,
  baseURL,
  assetDir,
  sanitize = false,
} = {}) {
  if (!title?.trim() || !permalink || !baseURL) {
    throw new Error('title、permalink 和 baseURL 均为必填项');
  }
  const trimmedTitle = title.trim();
  if ([...trimmedTitle].length > X_MAX_TITLE_CHARS) {
    throw new Error(`X Articles 标题过长（超过 ${X_MAX_TITLE_CHARS} 字符）`);
  }
  if (ASSET_MARKER_RE.test(markdown ?? '')) {
    throw new Error('正文含保留的 SYNDICATE_ASSET_ 占位符');
  }

  const warnings = [];
  const htmlBlocks = [];
  let prepared = stripFootnoteAssets(String(markdown ?? ''));
  prepared = unwrapDetailsTags(prepared, warnings);
  prepared = extractHtmlBlocks(prepared, WECHAT_HTML_BLOCK_CLASSES, htmlBlocks)
    .replace(HTMLBLOCK_PLACEHOLDER_RE, (_, idx) => `\n\n${HTMLBLOCK_TOKEN_PREFIX}${idx}\n\n`);
  if (sanitize) {
    prepared = sanitizeCorporate(prepared);
    for (const block of htmlBlocks) {
      const nextHtml = sanitizeCorporate(block.html);
      if (nextHtml !== block.html) {
        block.html = nextHtml;
        block.sha = sha256(`${block.html}|render-v${RENDER_VERSION}`);
      }
    }
  }
  prepared = sanitizeSensitiveTopics(prepared, permalink);
  for (const block of htmlBlocks) {
    const nextHtml = sanitizeSensitiveTopics(block.html, permalink);
    if (nextHtml !== block.html) {
      block.html = nextHtml;
      block.sha = sha256(`${block.html}|render-v${RENDER_VERSION}`);
    }
  }

  const tree = parser.parse(prepared);
  const ctx = {
    permalink,
    baseURL,
    assetDir,
    assets: [],
    warnings,
    footnotes: new Map(),
    footnoteNumbers: new Map(),
    links: new Map(),
  };

  for (const node of tree.children) {
    if (node.type === 'footnoteDefinition') ctx.footnotes.set(node.identifier, node);
    if (node.type === 'definition' && !ctx.links.has(node.identifier)) ctx.links.set(node.identifier, node.url);
  }
  [...ctx.footnotes.keys()].forEach((id, i) => ctx.footnoteNumbers.set(id, i + 1));

  const blocks = [];
  const backlink = `<blockquote><p>本文首发于 <a href="${escapeHtml(publicUrl(permalink, baseURL))}">${escapeHtml(sourceTitle.trim())}</a></p></blockquote>\n`;
  blocks.push(backlink);

  const renderInline = async (nodes = []) => {
    let out = '';
    for (const node of nodes) {
      out += await renderNode(node);
    }
    return out;
  };

  const renderTable = async (node) => {
    const rows = node.children ?? [];
    if (!rows.length) return '';
    let thead = '';
    let tbody = '';
    for (const [ri, row] of rows.entries()) {
      const tag = ri === 0 ? 'th' : 'td';
      let cells = '';
      for (const cell of row.children ?? []) {
        cells += `<${tag}>${await renderInline(cell.children)}</${tag}>`;
      }
      if (ri === 0) thead = `<thead><tr>${cells}</tr></thead>`;
      else tbody += `<tr>${cells}</tr>`;
    }
    return `<table>${thead}<tbody>${tbody}</tbody></table>\n`;
  };

  const renderImage = async (rawUrl) => {
    if (!ctx.assetDir) {
      ctx.warnings.push(`未提供 assetDir，跳过本地图片解析: ${rawUrl}`);
      return escapeHtml(rawUrl);
    }
    const img = await resolveLocalImage(rawUrl, ctx);
    const marker = `SYNDICATE_ASSET_${ctx.assets.length + 1}`;
    const kind = img.mime === 'image/svg+xml' ? 'svg' : 'image';
    ctx.assets.push({ marker, kind, ...img });
    return marker;
  };

  const renderHtmlBlockAsset = (index) => {
    const block = htmlBlocks[index];
    if (!block) throw new Error(`找不到 HTML 图表块 #${index}`);
    const marker = `SYNDICATE_ASSET_${ctx.assets.length + 1}`;
    ctx.assets.push({
      marker,
      kind: 'html-block',
      filename: `html-block-${block.sha.slice(0, 12)}.png`,
      mime: 'image/png',
      html: block.html,
      sha: block.sha,
    });
    return marker;
  };

  const renderNode = async (node) => {
    switch (node.type) {
      case 'text':
        if (/\{\{[<%]/.test(node.value)) throw new Error(`未展开短代码: ${node.value}`);
        return node.value.includes(HTMLBLOCK_TOKEN_PREFIX)
          ? node.value.replace(HTMLBLOCK_TOKEN_RE, (_, idx) => renderHtmlBlockAsset(Number(idx)))
          : escapeHtml(node.value);
      case 'paragraph': {
        const inner = await renderInline(node.children);
        return `<p>${inner}</p>\n`;
      }
      case 'heading': {
        const inner = await renderInline(node.children);
        // X Lexical 映射：<h1> -> 大节标题 (h2/19px)，<h2> -> 小节标题 (h3/17px)。
        if (node.depth <= 2) return `<h1>${inner}</h1>\n`;
        if (node.depth === 3) return `<h2>${inner}</h2>\n`;
        return `<p><strong>${inner}</strong></p>\n`;
      }
      case 'strong': return `<strong>${await renderInline(node.children)}</strong>`;
      case 'emphasis': return `<em>${await renderInline(node.children)}</em>`;
      case 'delete': return `<del>${await renderInline(node.children)}</del>`;
      case 'inlineCode': return escapeHtml(node.value);
      case 'break': return '<br>\n';
      case 'thematicBreak': return '<hr>\n';
      case 'blockquote': return `<blockquote>${await renderInline(node.children)}</blockquote>\n`;
      case 'list': {
        const tag = node.ordered ? 'ol' : 'ul';
        return `<${tag}>${await renderInline(node.children)}</${tag}>\n`;
      }
      case 'listItem': return `<li>${await renderInline(node.children)}</li>\n`;
      case 'link': {
        const href = publicUrl(node.url, ctx.permalink);
        return `<a href="${escapeHtml(href)}">${await renderInline(node.children)}</a>`;
      }
      case 'linkReference': {
        const target = ctx.links.get(node.identifier);
        if (!target) return await renderInline(node.children);
        return `<a href="${escapeHtml(publicUrl(target, ctx.permalink))}">${await renderInline(node.children)}</a>`;
      }
      case 'image': return await renderImage(node.url);
      case 'imageReference': {
        const target = ctx.links.get(node.identifier);
        if (!target) return escapeHtml(node.alt ?? '');
        return await renderImage(target);
      }
      case 'code': {
        const value = node.value ?? '';
        if (node.lang === 'mermaid') {
          const marker = `SYNDICATE_ASSET_${ctx.assets.length + 1}`;
          ctx.assets.push({ marker, kind: 'mermaid', source: value, filename: `mermaid-${ctx.assets.length + 1}.png` });
          return `<p>${marker}</p>\n`;
        }
        const len = [...value].length;
        if (len > X_MAX_CODE_BLOCK_CHARS) {
          ctx.warnings.push(`代码块长度 ${len} 字符，超过 X Articles 单块 ${X_MAX_CODE_BLOCK_CHARS} 字符上限，建议拆分`);
        }
        // 裸 <pre>（不嵌套 <code>），避免 Lexical 生成双层 x-article-code-panel。
        return `<pre>${escapeHtml(value)}</pre>\n`;
      }
      case 'table': return await renderTable(node);
      case 'footnoteReference': {
        const num = ctx.footnoteNumbers.get(node.identifier);
        return num ? `[${num}]` : escapeHtml(node.label ?? node.identifier);
      }
      case 'html': {
        const raw = String(node.value ?? '').trim();
        if (isAnglePlaceholder(raw)) return escapeHtml(raw);
        const videoMatch = VIDEO_TAG_RE.exec(raw);
        if (videoMatch) {
          return `<p><a href="${escapeHtml(publicUrl(videoMatch[2], ctx.permalink))}">▶ 查看样片</a></p>\n`;
        }
        const ytMatch = YOUTUBE_WRAPPED_RE.exec(raw) || YOUTUBE_IFRAME_RE.exec(raw);
        if (ytMatch) {
          return `<p><a href="https://www.youtube.com/watch?v=${escapeHtml(ytMatch[1])}">▶ 观看视频</a></p>\n`;
        }
        ctx.warnings.push(`已跳过未适配原始 HTML 片段: ${raw.slice(0, 60)}`);
        return '';
      }
      default:
        return node.children ? await renderInline(node.children) : escapeHtml(node.value ?? '');
    }
  };

  const mainNodes = tree.children.filter((n) => !['footnoteDefinition', 'definition'].includes(n.type));
  for (const [index, node] of mainNodes.entries()) {
    if (node.type === 'html' && /^<video\b/i.test(node.value) && mainNodes[index + 1]?.value === '</video>') {
      blocks.push(await renderNode({ type: 'html', value: `${node.value}</video>` }));
      continue;
    }
    if (node.type === 'html' && node.value === '</video>' && /^<video\b/i.test(mainNodes[index - 1]?.value ?? '')) {
      continue;
    }
    blocks.push(await renderNode(node));
  }

  if (ctx.footnotes.size) {
    blocks.push('<hr>\n');
    blocks.push('<h1>参考资料</h1>\n');
    let items = '';
    for (const [id, def] of ctx.footnotes.entries()) {
      const num = ctx.footnoteNumbers.get(id);
      const text = await renderInline(def.children ?? []);
      items += `<li><strong>[${num}]</strong> ${text.replace(/^<p>|<\/p>\n?$/g, '')}</li>\n`;
    }
    blocks.push(`<ol>${items}</ol>\n`);
  }

  const html = blocks.join('');
  const chunks = splitChunks(blocks, ctx.assets);
  return {
    title: trimmedTitle,
    html,
    chunks,
    assets: ctx.assets,
    warnings: [...new Set(ctx.warnings)],
  };
}

export function buildXCoverHtml({ title, subtitle = '', tags = [] } = {}) {
  const pills = (Array.isArray(tags) ? tags : [])
    .filter((t) => t && t !== '原创')
    .slice(0, 3)
    .map((t) => `<span>${escapeHtml(t)}</span>`)
    .join('');
  const eyebrow = subtitle ? escapeHtml(subtitle) : 'ENGINEERING NOTE · LASTSTAND';
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}
    html,body{margin:0;padding:0;width:${X_COVER_WIDTH}px;height:${X_COVER_HEIGHT}px;overflow:hidden;background:#0b1120;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
    .cover{position:relative;width:${X_COVER_WIDTH}px;height:${X_COVER_HEIGHT}px;background:linear-gradient(135deg,#0b1120 0%,#111c33 55%,#0f172a 100%);display:flex;align-items:center;justify-content:center;overflow:hidden}
    .grid{position:absolute;inset:0;background-image:linear-gradient(rgba(148,163,184,0.08) 1px,transparent 1px),linear-gradient(90deg,rgba(148,163,184,0.08) 1px,transparent 1px);background-size:40px 40px;mask-image:radial-gradient(ellipse at center,rgba(0,0,0,0.85) 0%,transparent 78%)}
    .glow{position:absolute;border-radius:999px;filter:blur(70px);opacity:0.38}
    .glow-a{width:420px;height:420px;background:#2563eb;left:-80px;top:-120px}
    .glow-b{width:380px;height:380px;background:#0ea5e9;right:-60px;bottom:-140px}
    .safe{position:relative;z-index:2;text-align:center;padding:0 96px;max-width:1080px}
    .eyebrow{display:inline-block;font-size:13px;font-weight:700;letter-spacing:0.14em;color:#7dd3fc;background:rgba(14,165,233,0.12);border:1px solid rgba(125,211,252,0.28);padding:6px 16px;border-radius:999px;margin-bottom:18px}
    h1{margin:0 0 18px;font-size:44px;font-weight:800;line-height:1.2;color:#f8fafc}
    .pills{display:flex;gap:12px;justify-content:center;flex-wrap:wrap}
    .pills span{font-size:13.5px;font-weight:600;color:#e2e8f0;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.16);padding:6px 14px;border-radius:8px}
  </style></head><body>
    <div class="cover">
      <div class="glow glow-a"></div><div class="glow glow-b"></div><div class="grid"></div>
      <div class="safe">
        <div class="eyebrow">${eyebrow}</div>
        <h1>${escapeHtml(title)}</h1>
        ${pills ? `<div class="pills">${pills}</div>` : ''}
      </div>
    </div>
  </body></html>`;
}

export function buildXPreviewHtml(article, { coverDataUrl } = {}) {
  let body = article.html ?? '';
  for (const asset of article.assets ?? []) {
    if (asset.base64 && asset.mime) {
      body = body.replace(
        `<p>${asset.marker}</p>`,
        `<figure><img alt="${escapeHtml(asset.filename ?? asset.marker)}" src="data:${asset.mime};base64,${asset.base64}" style="max-width:100%;border-radius:8px;"></figure>`,
      );
    }
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>X Articles 预览 · ${escapeHtml(article.title)}</title>
<style>
  body{margin:0;background:#0f172a;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;line-height:1.7}
  .bar{position:sticky;top:0;background:#020617;border-bottom:1px solid #1e293b;padding:12px 24px;display:flex;justify-content:space-between;align-items:center}
  .bar button{background:#1d9bf0;color:#fff;border:none;border-radius:999px;padding:8px 16px;font-weight:700;cursor:pointer}
  .wrap{max-width:740px;margin:28px auto 64px;padding:0 24px}
  .cover{width:100%;border-radius:12px;margin-bottom:24px;display:block}
  h1.title{font-size:30px;color:#f8fafc;margin:0 0 24px;line-height:1.25}
  #article h1{font-size:21px;margin:30px 0 12px;color:#f8fafc}
  #article h2{font-size:18px;margin:22px 0 10px;color:#f1f5f9}
  #article blockquote{margin:16px 0;padding:8px 16px;border-left:2px solid #1d9bf0;color:#94a3b8;font-style:italic}
  #article pre{background:#1e293b;color:#e2e8f0;padding:14px 16px;border-radius:8px;overflow-x:auto;font-size:13px;line-height:1.55}
  #article table{width:100%;border-collapse:collapse;margin:18px 0;font-size:14px}
  #article th,#article td{border:1px solid #334155;padding:9px 12px;text-align:left;vertical-align:top}
  #article th{background:#1e293b;color:#f8fafc;font-weight:700}
  #article hr{border:none;border-top:1px solid #1e293b;margin:24px 0}
  #article a{color:#38bdf8}
</style>
</head>
<body>
  <div class="bar">
    <strong>X Articles 预览（原生表格）</strong>
    <button onclick="copyRich()">复制富文本正文</button>
  </div>
  <div class="wrap">
    ${coverDataUrl ? `<img class="cover" src="${coverDataUrl}" alt="cover">` : ''}
    <h1 class="title">${escapeHtml(article.title)}</h1>
    <article id="article">${body}</article>
  </div>
<script>
async function copyRich(){
  const el=document.getElementById('article');
  const r=document.createRange();r.selectNodeContents(el);
  const s=window.getSelection();s.removeAllRanges();s.addRange(r);
  document.execCommand('copy');
  alert('已复制原生富文本正文，直接 Cmd+V 粘贴进 X Articles 即可。');
}
</script>
</body>
</html>`;
}
