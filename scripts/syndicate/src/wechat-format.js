import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { readFile, realpath } from 'node:fs/promises';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { sanitizeCorporate, isAnglePlaceholder } from './transform.js';
import { sanitizeSensitiveTopics } from './sanitizeSensitive.js';
import { extractHtmlBlocks, DEFAULT_HTML_BLOCK_CLASSES, RENDER_VERSION } from './htmlBlockToImage.js';
import { validateWechatOverrides, WECHAT_DEFAULT_AUTHOR } from './args.js';

export const WECHAT_FORMAT_VERSION = '1';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const parser = unified().use(remarkParse).use(remarkGfm);

const MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
]);

const ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => ESCAPE[ch]);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const FENCED_CODE_SPLIT = /(```[\s\S]*?```)/;
const INLINE_CODE_SPLIT = /(`[^`\r\n]*`)/;
const FOOTNOTE_ASSET_RE = /^[ \t]*<(?:link\b[^>]*\bhref\s*=\s*["']?\.\/footnotes\.css["']?[^>]*>|script\b[^>]*\bsrc\s*=\s*["']?\.\/footnotes\.js["']?[^>]*>(?:<\/script>)?)[ \t]*$/gim;
const VIDEO_TAG_RE = /<video\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>\s*<\/video>/gi;
const YOUTUBE_WRAPPED_RE = /<div\b[^>]*style\s*=\s*["'][^"']*padding-bottom[^"']*["'][^>]*>\s*<iframe\b[^>]*\bsrc\s*=\s*["']https:\/\/www\.youtube\.com\/embed\/([\w-]+)[^"']*["'][^>]*>\s*<\/iframe>\s*<\/div>/gi;
const YOUTUBE_IFRAME_RE = /<iframe\b[^>]*\bsrc\s*=\s*["']https:\/\/www\.youtube\.com\/embed\/([\w-]+)[^"']*["'][^>]*>\s*<\/iframe>/gi;
const SHORTCODE_RE = /\{\{[<%]\s*([\w-]+)/g;
const HTMLBLOCK_PLACEHOLDER_RE = /\u0000HTMLBLOCK(\d+)\u0000/g;

// WeChat inline CSS palette inspired by doocs/md (clean slate + blue accent, no <style> tag).
const STYLE = {
  section: "font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;font-size:15px;line-height:1.75;color:#334155;word-break:break-word;padding:0 2px;",
  backlinkBox: 'margin:0 0 20px;padding:12px 16px;border-left:4px solid #2563eb;background:#f8fafc;color:#475569;border-radius:0 6px 6px 0;font-size:13.5px;line-height:1.6;',
  backlinkP: 'margin:0;color:#475569;',
  h2: 'font-size:19px;font-weight:700;color:#0f172a;margin:28px 0 14px;padding-left:10px;border-left:4px solid #2563eb;line-height:1.4;',
  h3: 'font-size:16.5px;font-weight:700;color:#1e293b;margin:22px 0 10px;line-height:1.45;',
  h4: 'font-size:15.5px;font-weight:700;color:#1e293b;margin:18px 0 8px;line-height:1.5;',
  p: 'margin:0 0 14px;line-height:1.75;color:#334155;',
  listP: 'margin:0 0 6px;line-height:1.75;color:#334155;',
  blockquote: 'margin:16px 0;padding:12px 16px;border-left:4px solid #2563eb;background:#f8fafc;color:#475569;border-radius:0 6px 6px 0;',
  blockquoteP: 'margin:0 0 8px;line-height:1.7;color:#475569;',
  ul: 'margin:0 0 14px;padding-left:24px;color:#334155;',
  ol: 'margin:0 0 14px;padding-left:24px;color:#334155;',
  li: 'margin:4px 0;line-height:1.75;',
  strong: 'font-weight:700;color:#0f172a;',
  em: 'font-style:italic;',
  del: 'text-decoration:line-through;color:#64748b;',
  inlineCode: "font-family:'SFMono-Regular',Menlo,Monaco,Consolas,'Liberation Mono',monospace;font-size:13.5px;background:#f1f5f9;color:#0f172a;padding:2px 5px;border-radius:4px;",
  pre: 'margin:16px 0;padding:14px 16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;overflow-x:auto;-webkit-overflow-scrolling:touch;',
  codeBlock: "font-family:'SFMono-Regular',Menlo,Monaco,Consolas,'Liberation Mono',monospace;font-size:13px;line-height:1.6;color:#1e293b;white-space:pre;display:block;background:transparent;padding:0;",
  tableWrap: 'overflow-x:auto;margin:16px 0;',
  table: 'width:100%;border-collapse:collapse;font-size:14px;line-height:1.6;',
  th: 'border:1px solid #cbd5e1;padding:8px 10px;background:#f1f5f9;color:#0f172a;font-weight:700;',
  td: 'border:1px solid #cbd5e1;padding:8px 10px;color:#334155;vertical-align:top;',
  hr: 'border:none;border-top:1px solid #e2e8f0;margin:24px 0;',
  sup: 'font-size:11px;color:#2563eb;vertical-align:super;margin-left:2px;',
  asset: 'margin:16px 0;text-align:center;color:#64748b;font-size:13px;',
  refHeading: 'font-size:17px;font-weight:700;color:#0f172a;margin:32px 0 12px;padding-left:10px;border-left:4px solid #2563eb;line-height:1.4;',
  refItem: 'margin:0 0 8px;font-size:13px;line-height:1.6;color:#475569;word-break:break-all;',
};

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

function mapOutsideFences(markdown, fn) {
  return markdown
    .split(FENCED_CODE_SPLIT)
    .map((segment, index) => (index % 2 === 1 ? segment : fn(segment)))
    .join('');
}

function mapOutsideCode(markdown, fn) {
  return mapOutsideFences(markdown, (segment) =>
    segment
      .split(INLINE_CODE_SPLIT)
      .map((span, index) => (index % 2 === 1 ? span : fn(span)))
      .join(''),
  );
}

const DETAILS_OPEN_RE = /^[ \t]*<details(?:\s+[^>]*)?>[ \t]*$/i;
const DETAILS_CLOSE_RE = /^[ \t]*<\/details>[ \t]*$/i;
const SUMMARY_LINE_RE = /^[ \t]*<summary(?:\s+[^>]*)?>([\s\S]*?)<\/summary>[ \t]*$/i;

export const WECHAT_HTML_BLOCK_CLASSES = [...new Set([...DEFAULT_HTML_BLOCK_CLASSES, 'flow-timeline'])];

function decodeHtmlEntities(text) {
  return text
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// Hugo's {{< details >}} renders its inner block via .Page.RenderString, which turns
// fenced code into Chroma <div class="highlight"><pre ...><code data-lang="x">...</code></pre></div>.
// Convert those back into plain Markdown fences so WeChat renders them with our standard code style.
function convertHugoHighlightBlocks(html) {
  return html.replace(
    /<div\b[^>]*\bclass\s*=\s*(["'])[^"']*\bhighlight\b[^"']*\1[^>]*>\s*<pre\b[^>]*>\s*<code\b([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>\s*<\/div>/gi,
    (_, _quote, codeAttrs, codeInner) => {
      const langMatch = codeAttrs.match(/\bdata-lang\s*=\s*(["'])([^"']+)\1/i)
        || codeAttrs.match(/\bclass\s*=\s*(["'])[^"']*\blanguage-([\w+-]+)[^"']*\1/i);
      const lang = langMatch ? langMatch[2].trim() : '';
      const plain = decodeHtmlEntities(codeInner.replace(/<[^>]+>/g, '')).replace(/\n+$/, '');
      const fence = plain.includes('```') ? '````' : '```';
      return `\n\n${fence}${lang}\n${plain}\n${fence}\n\n`;
    },
  );
}

// WeChat does not support collapsible <details>/<summary>. Unwrap them (including Hugo's
// <details class="md-details"><summary>...</summary><div class="md-details-body">...</div></details>)
// into visible bold headings + inner Markdown while ignoring tags inside code fences.
export function unwrapDetailsTags(markdown, warnings = []) {
  const lines = markdown.split(/\r?\n/);
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let detailsDepth = 0;
  let detailsCount = 0;
  let bodyBuffer = null;
  let bodyDivDepth = 0;

  const flushBody = () => {
    if (bodyBuffer === null) return;
    const converted = convertHugoHighlightBlocks(bodyBuffer.join('\n'));
    out.push(...converted.split('\n'));
    bodyBuffer = null;
    bodyDivDepth = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (bodyBuffer !== null) {
      const opens = (line.match(/<div\b/gi) || []).length;
      const closes = (line.match(/<\/div>/gi) || []).length;
      bodyDivDepth += opens - closes;
      if (bodyDivDepth <= 0) {
        const trailing = line.replace(/<\/div>[ \t]*$/i, '');
        if (trailing.trim()) bodyBuffer.push(trailing);
        flushBody();
      } else {
        bodyBuffer.push(line);
      }
      continue;
    }

    const fenceMatch = line.match(/^[ \t]*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^[ \t]*[`~]+[ \t]*$/.test(line)) {
        inFence = false;
      }
      out.push(line);
      continue;
    }

    if (!inFence && DETAILS_OPEN_RE.test(line)) {
      detailsDepth += 1;
      detailsCount += 1;
      continue;
    }
    if (!inFence && DETAILS_CLOSE_RE.test(line)) {
      if (detailsDepth > 0) detailsDepth -= 1;
      continue;
    }
    if (!inFence && detailsDepth > 0 && /^[ \t]*<div\b[^>]*\bclass\s*=\s*(["'])[^"']*\bmd-details-body\b[^"']*\1[^>]*>[ \t]*$/i.test(line)) {
      bodyBuffer = [];
      bodyDivDepth = 1;
      continue;
    }
    if (!inFence) {
      const summaryMatch = line.match(SUMMARY_LINE_RE);
      if (summaryMatch) {
        const label = summaryMatch[1].replace(/<[^>]+>/g, '').trim();
        if (label) {
          out.push(`**▸ ${label}**`);
          out.push('');
        }
        continue;
      }
    }
    out.push(line);
  }
  flushBody();
  if (detailsCount > 0) {
    warnings.push(`已展开 ${detailsCount} 处折叠块 <details>（公众号不支持折叠展开）`);
  }
  return out.join('\n');
}

function stripFootnoteAssets(markdown) {
  return mapOutsideFences(markdown, (segment) => segment.replace(FOOTNOTE_ASSET_RE, ''));
}

function rejectUnknownShortcodes(markdown) {
  const found = [];
  mapOutsideCode(markdown, (span) => {
    const matches = span.match(SHORTCODE_RE);
    if (matches) found.push(...matches);
    return span;
  });
  if (found.length) {
    throw new Error(`未知短代码: ${found.join(', ')}`);
  }
  return markdown;
}

function downgradeVideoTag(markdown) {
  return mapOutsideCode(markdown, (span) =>
    span.replace(VIDEO_TAG_RE, (_, src) => `[▶ 查看样片](${src})`),
  );
}

function downgradeYoutubeIframe(markdown) {
  return mapOutsideCode(markdown, (span) =>
    span
      .replace(YOUTUBE_WRAPPED_RE, (_, id) => `[▶ 观看视频](https://www.youtube.com/watch?v=${id})`)
      .replace(YOUTUBE_IFRAME_RE, (_, id) => `[▶ 观看视频](https://www.youtube.com/watch?v=${id})`),
  );
}

function makeUniqueTokenPrefix(text) {
  let prefix = `WECHATHTMLBLOCK${randomBytes(6).toString('hex').toUpperCase()}`;
  while (text.includes(prefix)) {
    prefix = `WECHATHTMLBLOCK${randomBytes(6).toString('hex').toUpperCase()}`;
  }
  return prefix;
}

function extractHtmlBlocksWithTokens(markdown, classes, collected) {
  const tokenPrefix = makeUniqueTokenPrefix(markdown);
  const transformed = mapOutsideFences(markdown, (segment) => {
    const extracted = extractHtmlBlocks(segment, classes, collected);
    return extracted.replace(HTMLBLOCK_PLACEHOLDER_RE, (_, idx) => `\n\n${tokenPrefix}ITEM${idx}END\n\n`);
  });
  const tokenRe = new RegExp(`^${tokenPrefix}ITEM(\\d+)END$`);
  return { markdown: transformed, tokenRe };
}

function nodePlainText(node) {
  if (!node) return '';
  if (typeof node.value === 'string') return node.value;
  if (Array.isArray(node.children)) return node.children.map(nodePlainText).join('');
  return '';
}

function findFirstLinkNode(node) {
  if (!node) return null;
  if (node.type === 'link') return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = findFirstLinkNode(child);
      if (found) return found;
    }
  }
  return null;
}

function stripTrailingUrlPunctuation(rawUrl) {
  let url = rawUrl;
  while (url) {
    if (/[.,;:!?，。；：！？、）\]]$/.test(url)) {
      url = url.slice(0, -1);
      continue;
    }
    if (url.endsWith(')')) {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

function extractBareUrl(text) {
  const match = text.match(/https?:\/\/[^\s>"']+/);
  if (!match) return null;
  return stripTrailingUrlPunctuation(match[0]) || null;
}

function registerReference(rawUrl, rawLabel, context) {
  const href = publicUrl(rawUrl, context.permalink);
  const existing = context.refByUrl.get(href);
  if (existing) return existing.index;
  const label = (rawLabel ?? '').trim() || href;
  const entry = { index: context.references.length + 1, label, url: href };
  context.references.push(entry);
  context.refByUrl.set(href, entry);
  return entry.index;
}

function registerTextOnlyFootnote(identifier, rawLabel, context) {
  const key = `footnote:${identifier}`;
  const existing = context.refByUrl.get(key);
  if (existing) return existing.index;
  const label = (rawLabel ?? '').trim() || identifier;
  const entry = { index: context.references.length + 1, label, url: '' };
  context.references.push(entry);
  context.refByUrl.set(key, entry);
  return entry.index;
}

async function localAssetPath(value, { permalink, baseURL, assetDir }) {
  let decoded;
  try {
    decoded = decodeURIComponent(value.split(/[?#]/, 1)[0]);
  } catch {
    throw new Error(`无效的本地图片路径: ${value}`);
  }
  if (/(^|\/)\.\.($|\/)/.test(decoded)) {
    throw new Error(`本地图片路径越界: ${value}`);
  }
  const source = parseUrl(value, permalink);
  const base = parseUrl(baseURL, permalink);
  if (source.origin !== base.origin) {
    throw new Error(`不支持外部图片，请先下载到本地资源目录: ${value}`);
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
  return file;
}

async function addLocalImageAsset(value, context) {
  if (!value) throw new Error('图片地址为空');
  const file = await localAssetPath(value, context);
  const ext = path.extname(file).toLowerCase();
  const mime = MIME.get(ext);
  if (!mime) throw new Error(`不支持的图片格式: ${value}`);
  const data = await readFile(file);
  if (!data.length || data.length > MAX_IMAGE_BYTES) {
    throw new Error(`图片为空或超过 8 MiB: ${value}`);
  }
  const sha = sha256(data);
  const marker = `SYNDICATE_ASSET_${context.assets.length + 1}`;
  if (ext === '.svg') {
    context.assets.push({
      marker,
      kind: 'svg',
      filename: path.basename(file),
      mime,
      source: data.toString('utf8'),
      sha,
    });
  } else {
    context.assets.push({
      marker,
      kind: 'image',
      filename: path.basename(file),
      mime,
      base64: data.toString('base64'),
      sha,
    });
  }
  return marker;
}

function addMermaidAsset(source, context) {
  const sha = sha256(source);
  const marker = `SYNDICATE_ASSET_${context.assets.length + 1}`;
  context.assets.push({
    marker,
    kind: 'mermaid',
    filename: `mermaid-${sha.slice(0, 12)}.png`,
    mime: 'image/png',
    source,
    sha,
  });
  return marker;
}

function addHtmlBlockAsset(index, context) {
  const block = context.htmlBlocks[index];
  if (!block) throw new Error(`找不到 HTML 图表块 #${index}`);
  const marker = `SYNDICATE_ASSET_${context.assets.length + 1}`;
  context.assets.push({
    marker,
    kind: 'html-block',
    filename: `html-block-${block.sha.slice(0, 12)}.png`,
    mime: 'image/png',
    html: block.html,
    sha: block.sha,
  });
  return marker;
}

export function sanitizeWechatMetadata(metadata = {}, isCorporateNote = false) {
  const sanitizeStr = (value) => (isCorporateNote && typeof value === 'string' ? sanitizeCorporate(value) : value);
  const sanitizeList = (list) => (Array.isArray(list) ? list.map(sanitizeStr) : list);
  return {
    title: sanitizeStr(metadata.title),
    digest: sanitizeStr(metadata.digest),
    tags: sanitizeList(metadata.tags),
    categories: sanitizeList(metadata.categories),
  };
}

function renderSup(index) {
  return `<sup style="${STYLE.sup}">[${index}]</sup>`;
}

function renderAssetMarker(marker) {
  return `<p style="${STYLE.asset}">${marker}</p>\n`;
}

async function renderParagraph(node, context, pStyle) {
  const children = node.children ?? [];
  if (children.length === 1) {
    const only = children[0];
    if (only.type === 'text') {
      const match = context.htmlBlockTokenRe.exec(only.value.trim());
      if (match) {
        const marker = addHtmlBlockAsset(Number(match[1]), context);
        return renderAssetMarker(marker);
      }
    }
    if (only.type === 'image' || only.type === 'imageReference') {
      const target = only.type === 'image' ? only.url : context.linkDefs.get(only.identifier);
      const marker = await addLocalImageAsset(target, context);
      return renderAssetMarker(marker);
    }
  }

  let output = '';
  let inlineBuffer = '';
  const flush = () => {
    if (inlineBuffer.trim()) {
      output += `<p style="${pStyle}">${inlineBuffer}</p>\n`;
    }
    inlineBuffer = '';
  };

  for (const child of children) {
    if (child.type === 'image' || child.type === 'imageReference') {
      flush();
      const target = child.type === 'image' ? child.url : context.linkDefs.get(child.identifier);
      const marker = await addLocalImageAsset(target, context);
      output += renderAssetMarker(marker);
    } else {
      inlineBuffer += await renderNode(child, context);
    }
  }
  flush();
  return output;
}

async function renderTable(node, context) {
  const align = node.align ?? [];
  const rows = node.children ?? [];
  if (!rows.length) return '';

  const [headerRow, ...bodyRows] = rows;
  let thead = '<thead><tr>';
  for (const [colIdx, cell] of headerRow.children.entries()) {
    const textAlign = `text-align:${align[colIdx] ?? 'left'};`;
    const content = await renderChildren(cell.children ?? [], context);
    thead += `<th style="${STYLE.th}${textAlign}">${content}</th>`;
  }
  thead += '</tr></thead>';

  let tbody = '';
  if (bodyRows.length) {
    tbody = '<tbody>';
    for (const row of bodyRows) {
      tbody += '<tr>';
      for (const [colIdx, cell] of row.children.entries()) {
        const textAlign = align[colIdx] ? `text-align:${align[colIdx]};` : '';
        const content = await renderChildren(cell.children ?? [], context);
        tbody += `<td style="${STYLE.td}${textAlign}">${content}</td>`;
      }
      tbody += '</tr>';
    }
    tbody += '</tbody>';
  }

  return `<section style="${STYLE.tableWrap}"><table style="${STYLE.table}">${thead}${tbody}</table></section>\n`;
}

async function renderChildren(nodes, context) {
  let out = '';
  for (const node of nodes) {
    out += await renderNode(node, context);
  }
  return out;
}

async function renderNode(node, context) {
  switch (node.type) {
    case 'text': {
      const tokenMatch = context.htmlBlockTokenRe.exec(node.value.trim());
      if (tokenMatch) {
        return addHtmlBlockAsset(Number(tokenMatch[1]), context);
      }
      if (/\{\{[<%]/.test(node.value)) {
        throw new Error(`未知短代码: ${node.value}`);
      }
      return escapeHtml(node.value);
    }
    case 'paragraph': {
      const pStyle = context.inBlockquote
        ? STYLE.blockquoteP
        : context.inListItem
          ? STYLE.listP
          : STYLE.p;
      return renderParagraph(node, context, pStyle);
    }
    case 'heading': {
      const level = Math.min(4, Math.max(2, node.depth === 1 ? 2 : node.depth));
      const style = STYLE[`h${level}`];
      return `<h${level} style="${style}">${await renderChildren(node.children ?? [], context)}</h${level}>\n`;
    }
    case 'strong':
      return `<strong style="${STYLE.strong}">${await renderChildren(node.children ?? [], context)}</strong>`;
    case 'emphasis':
      return `<em style="${STYLE.em}">${await renderChildren(node.children ?? [], context)}</em>`;
    case 'delete':
      return `<del style="${STYLE.del}">${await renderChildren(node.children ?? [], context)}</del>`;
    case 'inlineCode':
      return `<code style="${STYLE.inlineCode}">${escapeHtml(node.value)}</code>`;
    case 'break':
      return '<br/>';
    case 'thematicBreak':
      return `<hr style="${STYLE.hr}"/>\n`;
    case 'blockquote': {
      const inner = await renderChildren(node.children ?? [], { ...context, inBlockquote: true });
      const plainLen = nodePlainText(node).replace(/\s+/g, '').length;
      // 微信公众号强制限制单次 <blockquote> 引用不超过 300 字；长提示框改用同样式 <section> 避免被拦截保存。
      const tag = plainLen > 220 ? 'section' : 'blockquote';
      return `<${tag} style="${STYLE.blockquote}">${inner}</${tag}>\n`;
    }
    case 'list': {
      const tag = node.ordered ? 'ol' : 'ul';
      const startAttr = node.ordered && node.start && node.start !== 1 ? ` start="${node.start}"` : '';
      const inner = await renderChildren(node.children ?? [], { ...context, inListItem: true });
      return `<${tag}${startAttr} style="${STYLE[tag]}">${inner}</${tag}>\n`;
    }
    case 'listItem': {
      const prefix = typeof node.checked === 'boolean' ? (node.checked ? '☑ ' : '☐ ') : '';
      const inner = await renderChildren(node.children ?? [], { ...context, inListItem: true });
      return `<li style="${STYLE.li}">${prefix}${inner}</li>\n`;
    }
    case 'code': {
      if ((node.lang ?? '').toLowerCase() === 'mermaid') {
        const marker = addMermaidAsset(node.value, context);
        return renderAssetMarker(marker);
      }
      return `<pre style="${STYLE.pre}"><code style="${STYLE.codeBlock}">${escapeHtml(node.value)}</code></pre>\n`;
    }
    case 'link':
    case 'linkReference': {
      const target = node.type === 'link' ? node.url : context.linkDefs.get(node.identifier);
      if (!target) throw new Error(`未定义的链接引用: ${node.identifier ?? node.label}`);
      const renderedLabel = await renderChildren(node.children ?? [], context);
      const plainLabel = nodePlainText(node);
      const refIndex = registerReference(target, plainLabel, context);
      return `${renderedLabel}${renderSup(refIndex)}`;
    }
    case 'image':
    case 'imageReference': {
      const target = node.type === 'image' ? node.url : context.linkDefs.get(node.identifier);
      return addLocalImageAsset(target, context);
    }
    case 'table':
      return renderTable(node, context);
    case 'footnoteReference': {
      const definition = context.footnotes.get(node.identifier);
      if (!definition) {
        const refIndex = registerTextOnlyFootnote(node.identifier, node.label ?? node.identifier, context);
        context.warnings.push(`脚注引用 [^${node.identifier}] 缺少定义。`);
        return renderSup(refIndex);
      }
      const linkNode = findFirstLinkNode(definition);
      if (linkNode) {
        const linkText = nodePlainText(linkNode).trim();
        const defText = nodePlainText(definition).trim();
        const targetUrl = linkText === linkNode.url
          ? (stripTrailingUrlPunctuation(linkNode.url) || linkNode.url)
          : linkNode.url;
        const label = defText && defText !== linkText && defText !== linkNode.url ? defText : linkText;
        const refIndex = registerReference(targetUrl, label, context);
        return renderSup(refIndex);
      }
      const rawText = nodePlainText(definition).trim();
      const bareUrl = extractBareUrl(rawText);
      if (bareUrl) {
        const refIndex = registerReference(bareUrl, rawText, context);
        return renderSup(refIndex);
      }
      const refIndex = registerTextOnlyFootnote(node.identifier, rawText || node.label || node.identifier, context);
      return renderSup(refIndex);
    }
    case 'html': {
      const trimmed = node.value.trim();
      if (isAnglePlaceholder(trimmed)) return escapeHtml(node.value);
      if (/^<br\s*\/?>$/i.test(trimmed)) return '<br/>';
      const captionMatch = /^<p\b[^>]*\bstyle\s*=\s*(["'])[^"']*text-align\s*:\s*center[^"']*\1[^>]*>([^<]+)<\/p>$/i.exec(trimmed);
      if (captionMatch) {
        return `<p style="text-align:center;color:#64748b;font-size:13px;line-height:1.5;margin:-6px 0 18px 0;">${escapeHtml(captionMatch[2].trim())}</p>\n`;
      }
      const imgWrapMatch = /^<p\b[^>]*>\s*<img\b([^>]*?)\/?>\s*<\/p>$/i.exec(trimmed);
      if (imgWrapMatch) {
        const srcMatch = imgWrapMatch[1].match(/\bsrc\s*=\s*(["'])([^"']+)\1/i);
        if (srcMatch) return addLocalImageAsset(srcMatch[2], context);
      }
      throw new Error(`不支持的原始 HTML: ${trimmed}`);
    }
    default:
      throw new Error(`不支持的 Markdown 节点: ${node.type}`);
  }
}

function renderBacklinkBox(permalink, sourceTitle) {
  const safePermalink = publicUrl(permalink, permalink);
  const titlePart = typeof sourceTitle === 'string' && sourceTitle.trim() ? ` · ${escapeHtml(sourceTitle.trim())}` : '';
  return `<blockquote style="${STYLE.backlinkBox}"><p style="${STYLE.backlinkP}">原文首发于 LastStand${titlePart}<br/>${escapeHtml(safePermalink)}</p></blockquote>\n`;
}

function renderReferencesSection(references) {
  if (!references.length) return '';
  let out = `<h2 style="${STYLE.refHeading}">参考链接</h2>\n`;
  for (const ref of references) {
    if (!ref.url) {
      out += `<p style="${STYLE.refItem}">[${ref.index}] ${escapeHtml(ref.label)}</p>\n`;
    } else if (ref.label === ref.url) {
      out += `<p style="${STYLE.refItem}">[${ref.index}] ${escapeHtml(ref.url)}</p>\n`;
    } else {
      out += `<p style="${STYLE.refItem}">[${ref.index}] ${escapeHtml(ref.label)}：${escapeHtml(ref.url)}</p>\n`;
    }
  }
  return out;
}

export async function prepareWechatArticle(markdown, opts = {}) {
  const {
    title,
    sourceTitle = title,
    digest,
    author,
    tags = [],
    categories = [],
    permalink,
    baseURL,
    assetDir,
    sanitizeCorporateFlag = false,
    htmlBlockClasses = WECHAT_HTML_BLOCK_CLASSES,
  } = opts;

  if (!permalink || !baseURL || !assetDir) {
    throw new Error('permalink、baseURL 和 assetDir 均为必填项');
  }
  if (typeof title !== 'string' || !title.trim()) {
    throw new Error('title 为必填项');
  }
  if (typeof markdown !== 'string') {
    throw new Error('markdown 须为字符串');
  }
  if (/SYNDICATE_ASSET_\d+/.test(markdown)) {
    throw new Error('正文包含保留占位符 SYNDICATE_ASSET_，请先移除或改写');
  }

  const sanitizedMeta = sanitizeWechatMetadata(
    { title, digest, tags, categories },
    sanitizeCorporateFlag,
  );
  const resolvedAuthor = typeof author === 'string' && author.trim()
    ? author.trim()
    : WECHAT_DEFAULT_AUTHOR;

  const overrideToValidate = {
    title: sanitizedMeta.title,
    author: resolvedAuthor,
    ...(sanitizedMeta.digest !== undefined ? { digest: sanitizedMeta.digest } : {}),
  };
  const issues = validateWechatOverrides(overrideToValidate);
  if (issues.length) {
    throw new Error(issues.join('; '));
  }

  const resolvedSourceTitle = sanitizeCorporateFlag && typeof sourceTitle === 'string'
    ? sanitizeCorporate(sourceTitle)
    : sourceTitle;

  // Preprocessing pipeline (order matters: footnote strip -> shortcodes -> video/youtube downgrade
  // -> html-block extraction -> corporate sanitize -> sensitive topic rewrites).
  const preprocessWarnings = [];
  let processed = stripFootnoteAssets(markdown);
  processed = rejectUnknownShortcodes(processed);
  processed = unwrapDetailsTags(processed, preprocessWarnings);
  processed = downgradeVideoTag(processed);
  processed = downgradeYoutubeIframe(processed);

  const htmlBlocks = [];
  const extracted = extractHtmlBlocksWithTokens(processed, htmlBlockClasses, htmlBlocks);
  processed = extracted.markdown;

  if (sanitizeCorporateFlag) {
    processed = sanitizeCorporate(processed);
    for (const block of htmlBlocks) {
      const nextHtml = sanitizeCorporate(block.html);
      if (nextHtml !== block.html) {
        block.html = nextHtml;
        block.sha = sha256(`${block.html}|render-v${RENDER_VERSION}`);
      }
    }
  }

  processed = sanitizeSensitiveTopics(processed, permalink);
  for (const block of htmlBlocks) {
    const nextHtml = sanitizeSensitiveTopics(block.html, permalink);
    if (nextHtml !== block.html) {
      block.html = nextHtml;
      block.sha = sha256(`${block.html}|render-v${RENDER_VERSION}`);
    }
  }

  const tree = parser.parse(processed);
  const context = {
    permalink: publicUrl(permalink, baseURL),
    baseURL,
    assetDir,
    assets: [],
    references: [],
    refByUrl: new Map(),
    warnings: [...preprocessWarnings],
    footnotes: new Map(),
    linkDefs: new Map(),
    htmlBlocks,
    htmlBlockTokenRe: extracted.tokenRe,
    inBlockquote: false,
    inListItem: false,
  };

  for (const node of tree.children) {
    if (node.type === 'footnoteDefinition') {
      context.footnotes.set(node.identifier, node);
    } else if (node.type === 'definition' && !context.linkDefs.has(node.identifier)) {
      context.linkDefs.set(node.identifier, node.url);
    }
  }

  const contentNodes = tree.children.filter(
    (node) => node.type !== 'footnoteDefinition' && node.type !== 'definition',
  );
  const backlinkHtml = renderBacklinkBox(context.permalink, resolvedSourceTitle);
  const bodyHtml = await renderChildren(contentNodes, context);
  const referencesHtml = renderReferencesSection(context.references);
  const html = `<section style="${STYLE.section}">${backlinkHtml}${bodyHtml}${referencesHtml}</section>`;

  return {
    title: sanitizedMeta.title.trim(),
    digest: sanitizedMeta.digest,
    author: resolvedAuthor,
    tags: sanitizedMeta.tags,
    categories: sanitizedMeta.categories,
    html,
    assets: context.assets,
    references: context.references,
    warnings: [...new Set(context.warnings)],
  };
}

export function buildWechatPreviewHtml(article, { coverDataUrl } = {}) {
  const assetByMarker = new Map((article.assets ?? []).map((asset) => [asset.marker, asset]));
  const body = (article.html ?? '').replace(/SYNDICATE_ASSET_\d+/g, (marker) => {
    const asset = assetByMarker.get(marker);
    if (!asset) return escapeHtml(marker);
    if (asset.kind === 'image') {
      return `<img src="data:${escapeHtml(asset.mime)};base64,${asset.base64}" alt="${escapeHtml(asset.filename)}" style="max-width:100%;height:auto;border-radius:6px;">`;
    }
    if (asset.kind === 'svg') {
      const b64 = Buffer.from(asset.source ?? '', 'utf8').toString('base64');
      return `<img src="data:image/svg+xml;base64,${b64}" alt="${escapeHtml(asset.filename)}" style="max-width:100%;height:auto;border-radius:6px;">`;
    }
    if (asset.kind === 'mermaid') {
      return `<pre class="mermaid" style="background:#f8fafc;border:1px dashed #94a3b8;padding:12px;border-radius:6px;overflow-x:auto;font-size:13px;">${escapeHtml(asset.source ?? '')}</pre>`;
    }
    if (asset.kind === 'html-block') {
      return `<div style="border:1px dashed #94a3b8;padding:12px;border-radius:6px;background:#f8fafc;text-align:left;"><div style="font-size:12px;color:#64748b;margin-bottom:6px;">HTML Block (${escapeHtml(asset.filename)})</div><pre style="margin:0;white-space:pre-wrap;font-size:12px;">${escapeHtml(asset.html ?? '')}</pre></div>`;
    }
    return escapeHtml(marker);
  });

  const coverHtml = coverDataUrl
    ? `<div style="margin-bottom:20px;"><img src="${escapeHtml(coverDataUrl)}" alt="cover" style="width:100%;height:auto;border-radius:8px;display:block;"></div>`
    : '';
  const digestHtml = article.digest
    ? `<p style="margin:6px 0 0;color:#64748b;font-size:14px;line-height:1.6;">${escapeHtml(article.digest)}</p>`
    : '';
  const warningsHtml = (article.warnings ?? []).length
    ? `<div style="margin:12px 0;padding:10px 14px;background:#fefce8;border:1px solid #fde047;border-radius:6px;font-size:13px;color:#854d0e;">${article.warnings.map((w) => `<div>${escapeHtml(w)}</div>`).join('')}</div>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(article.title ?? '')}</title>
</head>
<body style="margin:0;padding:24px 16px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;">
  <main style="max-width:677px;margin:0 auto;background:#ffffff;padding:24px 20px;border-radius:10px;box-shadow:0 1px 3px rgba(15,23,42,0.08);">
    ${coverHtml}
    <header style="margin-bottom:20px;padding-bottom:14px;border-bottom:1px solid #e2e8f0;">
      <h1 style="margin:0 0 8px;font-size:22px;line-height:1.4;color:#0f172a;">${escapeHtml(article.title ?? '')}</h1>
      <div style="font-size:13px;color:#64748b;">作者：${escapeHtml(article.author ?? WECHAT_DEFAULT_AUTHOR)}</div>
      ${digestHtml}
    </header>
    ${warningsHtml}
    <article>${body}</article>
  </main>
</body>
</html>`;
}
