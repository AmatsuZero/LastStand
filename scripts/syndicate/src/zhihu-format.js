import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { MERMAID_MODULE } from './zhihu-mermaid.js';
import { isAnglePlaceholder } from './transform.js';
import { unwrapDetailsTags } from './wechat-format.js';

const execFileAsync = promisify(execFile);
const parser = unified().use(remarkParse).use(remarkGfm);
const MIME = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp']]);
const CODE_LANGUAGES = new Set(['bash', 'c', 'cpp', 'css', 'html', 'java', 'javascript', 'json', 'js', 'kotlin', 'python', 'shell', 'sql', 'swift', 'ts', 'typescript', 'xml', 'yaml']);
const ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ESCAPE[char]);

function url(value, base) {
  try { return new URL(value, base); } catch { throw new Error(`无效 URL: ${value}`); }
}
function publicUrl(value, permalink) {
  const target = url(value, permalink);
  if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) throw new Error(`不支持 URL: ${value}`);
  return target.href;
}
function stripFootnoteAssets(markdown) {
  const asset = /^[ \t]*<(?:link\b[^>]*\bhref\s*=\s*["']?\.\/footnotes\.css["']?[^>]*>|script\b[^>]*\bsrc\s*=\s*["']?\.\/footnotes\.js["']?[^>]*>(?:<\/script>)?)[ \t]*$/gim;
  return markdown.split(/(```[\s\S]*?```)/).map((part, index) => index % 2 ? part : part.replace(asset, '')).join('');
}

async function localAssetPath(value, { permalink, baseURL, assetDir }) {
  const decoded = decodeURIComponent(value.split(/[?#]/, 1)[0]);
  if (/(^|\/)\.\.?($|\/)/.test(decoded)) throw new Error(`本地图片路径越界: ${value}`);
  const source = url(value, permalink);
  const base = url(baseURL, permalink);
  if (source.origin !== base.origin) throw new Error(`不支持外部图片，请先下载到 Hugo 资源目录: ${value}`);
  const prefix = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  if (!source.pathname.startsWith(prefix)) throw new Error(`同源图片不在 baseURL 路径内: ${value}`);
  const candidate = path.resolve(assetDir, decodeURIComponent(source.pathname.slice(prefix.length)));
  const root = await realpath(assetDir);
  let file;
  try { file = await realpath(candidate); } catch { throw new Error(`本地图片不存在或不可读: ${value}`); }
  if (file !== root && !file.startsWith(root + path.sep)) throw new Error(`本地图片路径越界: ${value}`);
  return file;
}
async function convertWebpToJpeg(file) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syndicate-webp-'));
  const out = path.join(dir, 'converted.jpg');
  try {
    await execFileAsync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '90', file, '--out', out]);
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function imageAsset(value, context) {
  const file = await localAssetPath(value, context);
  const ext = path.extname(file).toLowerCase();
  if (ext === '.svg') {
    const source = await readFile(file, 'utf8');
    if (!source.trim()) throw new Error(`SVG 为空: ${value}`);
    const marker = `SYNDICATE_ASSET_${context.assets.length + 1}`;
    context.assets.push({ marker, kind: 'svg', filename: path.basename(file), mime: 'image/svg+xml', source });
    return marker;
  }
  const mime = MIME.get(ext);
  if (!mime) throw new Error(`不支持的图片格式: ${value}`);
  const marker = `SYNDICATE_ASSET_${context.assets.length + 1}`;
  let data = await readFile(file);
  let outMime = mime;
  let filename = path.basename(file);
  if (ext === '.webp') {
    data = await convertWebpToJpeg(file);
    outMime = 'image/jpeg';
    filename = `${path.basename(file, ext)}.jpg`;
  }
  if (!data.length || data.length > 8 * 1024 * 1024) throw new Error(`图片为空或超过 8 MiB: ${value}`);
  context.assets.push({ marker, kind: 'image', filename, mime: outMime, base64: data.toString('base64') });
  return marker;
}

function nativeFootnote(node, context) {
  const number = context.footnoteNumbers.get(node.identifier);
  const definition = context.footnotes.get(node.identifier);
  const paragraph = definition?.children?.length === 1 && definition.children[0].type === 'paragraph' ? definition.children[0] : null;
  const link = paragraph?.children?.length === 1 && paragraph.children[0].type === 'link' ? paragraph.children[0] : null;
  if (!number || !link) return `<sup>[${number ?? escape(node.label ?? node.identifier)}]</sup>`;
  const text = link.children.map((child) => child.value ?? '').join('');
  return `<sup data-text="${escape(text)}" data-url="${escape(publicUrl(link.url, context.permalink))}" data-draft-node="inline" data-draft-type="reference" data-numero="${number}">[${number}]</sup>`;
}
function hasTableFootnote(node, inTable = false) {
  if (node.type === 'footnoteReference') return inTable;
  return node.children?.some((child) => hasTableFootnote(child, inTable || node.type === 'table')) ?? false;
}
function videoHtml(node, context) {
  const match = /^<video\b[^>]*\bsrc\s*=\s*(["'])([^"']+)\1[^>]*>\s*<\/video>$/i.exec(node.value.trim());
  return match ? `<p><a href="${escape(publicUrl(match[2], context.permalink))}">▶ 查看样片</a></p>\n` : null;
}
function preHtml(node, context) {
  const match = /^<pre\s+lang\s*=\s*(["'])([\w+-]+)\1\s*>([\s\S]*)<\/pre>$/i.exec(node.value.trim());
  if (!match) return null;
  const language = match[2].toLowerCase();
  if (!CODE_LANGUAGES.has(language)) context.warnings.push(`不支持的代码语言 ${language}，已按普通代码显示。`);
  return codeHtml(match[3], language);
}

const codeHtml = (value, language) => `<pre lang="${CODE_LANGUAGES.has(language) ? language : ''}">${escape(value)}</pre>\n`;

export async function prepareZhihuArticle(markdown, { title, sourceTitle = title, permalink, baseURL, assetDir } = {}) {
  if (!title?.trim() || !permalink || !baseURL || !assetDir) throw new Error('title、permalink、baseURL 和 assetDir 均为必填项');
  if ([...title.trim()].length > 100) throw new Error('知乎标题最多 100 个字');
  if (/SYNDICATE_ASSET_\d+/.test(markdown)) throw new Error('正文含保留的知乎图片占位符');
  const warnings = [];
  const unwrapped = unwrapDetailsTags(stripFootnoteAssets(markdown), warnings);
  const tree = parser.parse(unwrapped);
  const context = { permalink, baseURL, assetDir, assets: [], warnings, footnotes: new Map(), footnoteNumbers: new Map(), links: new Map() };
  context.numberedFootnotes = hasTableFootnote(tree);
  for (const node of tree.children) {
    if (node.type === 'footnoteDefinition') context.footnotes.set(node.identifier, node);
    if (node.type === 'definition' && !context.links.has(node.identifier)) context.links.set(node.identifier, node.url);
  }
  [...context.footnotes.keys()].forEach((id, index) => context.footnoteNumbers.set(id, index + 1));
  const html = await renderChildren(tree.children.filter((node) => !['footnoteDefinition', 'definition'].includes(node.type)), context);
  const backlink = `<blockquote>原文发布于 LastStand <a href="${escape(publicUrl(permalink, baseURL))}">${escape(sourceTitle.trim())}</a></blockquote>\n`;
  const body = (backlink + html + await renderFootnotes(context)).replace(/<\/pre>\n(?=<pre )/g, '</pre>\n<hr>\n');
  if ([...body.replace(/<[^>]+>/g, '')].length > 100_000) throw new Error('知乎正文最多 100,000 个字');
  return { title: title.trim(), html: body, assets: context.assets, warnings: [...new Set(context.warnings)] };
}
async function renderChildren(nodes, context) {
  let output = '';
  for (const [index, node] of nodes.entries()) {
    if (node.type === 'html' && /^<video\b/i.test(node.value) && nodes[index + 1]?.value === '</video>') {
      const video = videoHtml({ value: `${node.value}</video>` }, context);
      if (video) {
        output += video.replace(/^<p>(.*)<\/p>\n$/, '$1');
        continue;
      }
    }
    if (node.type === 'html' && node.value === '</video>' && /^<video\b/i.test(nodes[index - 1]?.value ?? '')) continue;
    output += await render(node, context);
  }
  return output;
}
async function renderTable(node, context) {
  const tableLinks = new Map();
  const cellContext = { ...context, tableLinks };
  let rows = '';
  for (const [index, row] of node.children.entries()) {
    const tag = index === 0 ? 'th' : 'td';
    rows += '<tr>';
    for (const cell of row.children) rows += `<${tag}>${await renderChildren(cell.children, cellContext)}</${tag}>`;
    rows += '</tr>';
  }
  const table = `<table data-draft-node="block" data-draft-type="table" data-size="normal" data-row-style="normal"><tbody>${rows}</tbody></table>\n`;
  if (!tableLinks.size) return table;
  context.warnings.push('表格中的链接列在表格下方。');
  const links = [...tableLinks.values()].join(' · ');
  return `${table}<p>表格链接 ${links}</p>\n`;
}
async function render(node, context) {
  const children = () => renderChildren(node.children ?? [], context);
  switch (node.type) {
    case 'text': if (/\{\{[<%]/.test(node.value)) throw new Error(`未展开短代码: ${node.value}`); return escape(node.value);
    case 'paragraph': return `<p>${await children()}</p>\n`;
    case 'heading': { const level = node.depth === 1 ? 2 : node.depth; return `<h${level}>${await children()}</h${level}>\n`; }
    case 'strong': return `<strong>${await children()}</strong>`;
    case 'emphasis': return `<em>${await children()}</em>`;
    case 'delete': return `<del>${await children()}</del>`;
    // Zhihu's dark theme leaves native inline code on a fixed light background.
    case 'inlineCode': return escape(node.value);
    case 'break': return '<br>\n';
    case 'thematicBreak': return '<hr>\n';
    case 'blockquote': return `<blockquote>${await children()}</blockquote>\n`;
    case 'list': return `<${node.ordered ? 'ol' : 'ul'}>${await children()}</${node.ordered ? 'ol' : 'ul'}>\n`;
    case 'listItem': return `<li>${await children()}</li>\n`;
    case 'code': {
      if (node.lang === 'mermaid') { const marker = `SYNDICATE_ASSET_${context.assets.length + 1}`; context.assets.push({ marker, kind: 'mermaid', source: node.value }); return `<p>${marker}</p>\n`; }
      const language = node.lang?.toLowerCase();
      if (language && !CODE_LANGUAGES.has(language)) context.warnings.push(`不支持的代码语言 ${language}，已按普通代码显示。`);
      return codeHtml(node.value, language);
    }
    case 'link':
    case 'linkReference': {
      const target = node.type === 'link' ? node.url : context.links.get(node.identifier);
      const href = publicUrl(target, context.permalink);
      const label = await children();
      const anchor = `<a href="${escape(href)}">${label}</a>`;
      if (!context.tableLinks) return anchor;
      if (!context.tableLinks.has(href)) context.tableLinks.set(href, anchor);
      return label;
    }
    case 'image': return imageAsset(node.url, context);
    case 'imageReference': return imageAsset(context.links.get(node.identifier), context);
    case 'table': return renderTable(node, context);
    case 'footnoteReference': return context.numberedFootnotes
      ? `[${context.footnoteNumbers.get(node.identifier) ?? escape(node.label ?? node.identifier)}]`
      : nativeFootnote(node, context);
    case 'html': {
      if (isAnglePlaceholder(node.value)) return escape(node.value);
      const safe = videoHtml(node, context) ?? preHtml(node, context);
      if (safe) return safe;
      throw new Error(`不支持原始 HTML: ${node.value}`);
    }
    default: throw new Error(`不支持的 Markdown 节点: ${node.type}`);
  }
}
async function renderFootnotes(context) {
  const references = [...context.footnotes.entries()].filter(([, node]) => context.numberedFootnotes || !(node.children.length === 1 && node.children[0].type === 'paragraph' && node.children[0].children.length === 1 && node.children[0].children[0].type === 'link'));
  if (!references.length) return '';
  context.warnings.push(context.numberedFootnotes ? '表格与正文脚注共用文末参考编号。' : '复合脚注以文末编号参考保留。');
  let html = '<h2>参考资料</h2>\n';
  for (const [id, node] of references) {
    const number = `[${context.footnoteNumbers.get(id)}]`;
    const [first, ...rest] = node.children;
    if (first?.type === 'paragraph') {
      html += `<p>${number} ${await renderChildren(first.children, context)}</p>\n${await renderChildren(rest, context)}`;
    } else {
      html += `<p>${number}</p>\n${await renderChildren(node.children, context)}`;
    }
  }
  return html;
}
export function writeZhihuPreview(article) {
  const assets = new Map(article.assets.map((asset) => [asset.marker, asset]));
  const diagrams = article.assets.some((asset) => asset.kind === 'mermaid');
  const body = article.html.replace(/SYNDICATE_ASSET_\d+/g, (marker) => {
    const asset = assets.get(marker);
    if (asset.kind === 'image') return `<img src="data:${asset.mime};base64,${asset.base64}" alt="${escape(asset.filename)}">`;
    if (asset.kind === 'svg') return `<img src="data:image/svg+xml;base64,${Buffer.from(asset.source, 'utf8').toString('base64')}" alt="${escape(asset.filename)}">`;
    return `<pre class="mermaid">${escape(asset.source)}</pre>`;
  });
  const script = diagrams ? `<script type="module">import mermaid from '${MERMAID_MODULE}';mermaid.initialize({startOnLoad:true,securityLevel:'strict',htmlLabels:false,flowchart:{htmlLabels:false}});</script>` : '';
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${escape(article.title)}</title>
<style>body{max-width:48rem;margin:2rem auto;padding:0 1rem;font:16px/1.75 system-ui,sans-serif}table{border-collapse:collapse}td,th{border:1px solid #aaa;padding:.3rem .6rem}img,svg{max-width:100%;height:auto}pre{overflow:auto}</style>${script}
<body><h1>${escape(article.title)}</h1>${article.warnings.map((warning) => `<p>${escape(warning)}</p>`).join('')}<article>${body}</article></body></html>`;
}
