import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { exportArticles } from './export.js';
import { transform, sanitizeCorporate } from './transform.js';
import { renderAndReplace, DEFAULT_HTML_BLOCK_CLASSES } from './htmlBlockToImage.js';
import { createGithubCdnUploader } from './githubCdnUploader.js';
import { createEntry, listEntries, makeId, saveEntry } from './manifest.js';
import { createJuejinClient, hasNonce, publishEntry } from './publish.js';
import {
  CliError,
  WECHAT_DEFAULT_AUTHOR,
  XHS_DEFAULT_FONT,
  XHS_DEFAULT_THEME,
  overridesFromFlags,
  parseCommandArgs,
  parseWechatAppMsgId,
  parseXArticleId,
  parseXhsDraftUuid,
  resolvePublishMode,
  validateOverrides,
  validateWechatOverrides,
  validateXhsOverrides,
  wechatOverridesFromFlags,
  xhsOverridesFromFlags,
} from './args.js';
import { parseZhihuId, runZhihuOperation, zhihuUrl } from './zhihu-publish.js';
import { MERMAID_MODULE, MERMAID_RENDER_VERSION } from './zhihu-mermaid.js';

const run = promisify(execFile);

// 路径从模块位置推导：npm script 的 cwd 是 scripts/syndicate，hugo/状态文件却要落在仓库根。
const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_DIR = path.dirname(SRC_DIR);
const ROOT = path.resolve(TOOL_DIR, '../..');
const CACHE_DIR = path.join(ROOT, '.cache/syndicate');
const HUGO_OUT = path.join(CACHE_DIR, 'hugo-out');
const SANITIZE_PREFIX = 'content/posts/ugreen-notes/';

const ID_RE = /^synd-[0-9a-f]{8}$/;
const NONCE_RE = /^[0-9a-f]{16}$/;
const PHASES = new Set(['selected', 'creating', 'drafted', 'publishing', 'published', 'updating', 'republishing']);
const WECHAT_PHASES = new Set(['selected', 'creating', 'drafted', 'published']);
const WECHAT_PUBLIC_URL_RE = /^https:\/\/mp\.weixin\.qq\.com\/s\/[A-Za-z0-9_-]+$/;
const X_PHASES = new Set(['selected', 'creating', 'drafted', 'published']);
const XHS_PHASES = new Set(['selected', 'creating', 'drafted', 'published']);
const XHS_NOTE_ID_RE = /^[0-9a-f]{24}$/;
const XHS_PUBLIC_URL_RE = /^https:\/\/www\.xiaohongshu\.com\/(?:explore|discovery\/item)\/([0-9a-f]{24})$/;
const ENTRY_KEYS = [
  'version', 'id', 'source', 'phase', 'nonce', 'draft_id', 'article_id', 'url',
  'output_hash', 'meta_hash', 'pending_output_hash', 'remote_content_hash', 'previous_article_id',
  'images', 'overrides',
];
const chromeProfileDir = path.join(CACHE_DIR, 'wechat', 'chrome-profile');
const xChromeProfileDir = path.join(CACHE_DIR, 'x', 'chrome-profile');
const xhsChromeProfileDir = path.join(CACHE_DIR, 'xhs', 'chrome-profile');

function normalizePath(arg) {
  if (!arg) return '';
  let p = arg.trim().replace(/^\.\//, '');
  if (path.isAbsolute(p)) p = path.relative(ROOT, p);
  return p.split(path.sep).join('/');
}

const rel = (full) => path.relative(ROOT, full);
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const sha256Bytes = (buf) => createHash('sha256').update(buf).digest('hex');
const stateDirectory = (platform) => path.join(TOOL_DIR, 'state', platform);
const previewDir = (platform, id) => {
  if (platform === 'zhihu') return path.join(CACHE_DIR, 'zhihu', id);
  if (platform === 'wechat') return path.join(CACHE_DIR, 'wechat', id);
  if (platform === 'x') return path.join(CACHE_DIR, 'x', id);
  if (platform === 'xhs') return path.join(CACHE_DIR, 'xhs', id);
  return path.join(CACHE_DIR, id);
};
const previewPath = (platform, id) => path.join(previewDir(platform, id), 'preview.json');

async function withLock(name, job) {
  const lockDir = path.join(CACHE_DIR, 'locks');
  await mkdir(lockDir, { recursive: true });
  const lockPath = path.join(lockDir, `${name}.lock`);
  let handle;
  try {
    handle = await open(lockPath, 'wx');
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    throw new CliError(`操作已锁定，请检查 ${rel(lockPath)} 中记录的进程`);
  }
  try {
    await handle.writeFile(`${process.pid}\n`);
    return await job();
  } finally {
    await handle.close();
    await unlink(lockPath);
  }
}

const withSource = (platform, source, job) => withLock(`${platform}-${sha256(source)}`, job);

// hugo list 输出是 CSV：title 里可能有逗号和双引号，必须按 CSV 规则解析，
// 否则 permalink/kind 的列位会被带引号的标题挤偏。
function parseCsvLine(line) {
  const fields = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else quoted = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

async function hugoList(subcommand) {
  const { stdout } = await run('hugo', ['list', subcommand], {
    cwd: ROOT,
    maxBuffer: 32 * 1024 * 1024,
  });
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  const header = parseCsvLine(lines.shift());
  const col = (name) => {
    const i = header.indexOf(name);
    if (i < 0) throw new CliError(`hugo list ${subcommand} 输出缺少列 ${name}`);
    return i;
  };
  const iPath = col('path');
  const iPermalink = col('permalink');
  const iKind = col('kind');
  const iTitle = header.indexOf('title');
  return lines.map((line) => {
    const f = parseCsvLine(line);
    return {
      path: f[iPath],
      permalink: f[iPermalink],
      kind: f[iKind],
      title: iTitle < 0 ? '' : (f[iTitle] ?? ''),
    };
  });
}

export function isPublishedArticle(hit) {
  return hit?.kind === 'page' && hit.path.startsWith('content/') && path.basename(hit.path) !== '_index.md';
}

async function findEntry(source, platform) {
  for (const item of await listEntries(stateDirectory(platform))) {
    if (item.entry?.source === source) return item;
  }
  return null;
}

async function requireSelected(source, platform) {
  const item = await findEntry(source, platform);
  if (!item?.entry) {
    throw new CliError(`未选入: ${source}（先运行 npm run syndicate -- select ${source} --platform ${platform}）`);
  }
  return item;
}

async function readPreview(platform, id) {
  try {
    return JSON.parse(await readFile(previewPath(platform, id), 'utf8'));
  } catch {
    return null;
  }
}

// 导出 + 转换是 preview 与 --yes publish 共用的产物来源；两边都用它算 hash，
// 从而保证「preview 过的正文」和「真正发出的正文」逐字一致。
async function renderArticle(source, hit, platform, title) {
  return withLock('hugo-export', async () => {
    // 知乎读取 Hugo 产出的图片。独立输出目录确保移除的附件不会命中旧缓存。
    const out = platform === 'zhihu' ? await mkdtemp(path.join(CACHE_DIR, 'hugo-zhihu-')) : HUGO_OUT;
    try {
      const articles = await exportArticles({ root: ROOT, out });
      const article = articles.find((a) => a.permalink === hit.permalink);
      if (!article) throw new CliError(`Hugo 导出产物中找不到 ${source}（permalink=${hit.permalink}）`);
      if (platform === 'zhihu') {
        const { prepareZhihuArticle } = await import('./zhihu-format.js');
        return await prepareZhihuArticle(article.rendered, {
          title: title || article.title, sourceTitle: article.title, permalink: article.permalink,
          baseURL: article.baseURL, assetDir: out,
        });
      }
      // 掘金：标记 class 的 HTML 块走通用图片化（渲染成 PNG + 图床），其余不变。
      // 默认开启（新文章按约定 class 自动图片化，无需改代码）；
      // 用 SYNDICATE_HTML_TO_IMAGE=0 可临时关闭（调试/回退用）。
      const htmlToImage = platform === 'juejin' && process.env.SYNDICATE_HTML_TO_IMAGE !== '0';
      const htmlBlocks = [];
      const body = transform(article.rendered, {
        pagePermalink: article.permalink,
        backlink: { permalink: article.permalink, title: hit.title || article.title },
        sanitize: platform === 'juejin' && source.startsWith(SANITIZE_PREFIX),
        htmlBlocks: htmlToImage ? htmlBlocks : null,
        htmlBlockClasses: DEFAULT_HTML_BLOCK_CLASSES,
      });
      if (!htmlToImage || !htmlBlocks.length) return body;
      // token 从 gh 登录态读取，不进仓库、不经过配置文件。
      const { stdout: token } = await run('gh', ['auth', 'token'], { cwd: ROOT });
      const uploader = createGithubCdnUploader({ token: token.trim(), cwd: CACHE_DIR });
      // 注入博客的扩展 CSS，让靠 CSS 类着色的图（arch-diagram 等）渲染出正确颜色。
      // 这些 CSS 是博客主题的一部分，不写死在渲染器里；新样式加进 extended 目录即自动生效。
      const css = await readExtendedCss();
      return await renderAndReplace(body, htmlBlocks, (p, sha) => uploader.upload(p, sha), {
        rendererOptions: { css },
      });
    } finally {
      if (platform === 'zhihu') await rm(out, { recursive: true, force: true });
    }
  });
}

async function readExtendedCss() {
  let css = '';
  const cssDir = path.join(ROOT, 'assets/css/extended');
  try {
    const names = (await readdir(cssDir)).filter((n) => n.endsWith('.css')).sort();
    for (const n of names) css += await readFile(path.join(cssDir, n), 'utf8') + '\n';
  } catch { /* 无扩展 CSS 时用默认样式 */ }
  return css;
}

function wechatSourceHash(article, overrides = {}, localImageShas = [], { formatVersion = '', coverRenderVersion = '' } = {}) {
  return sha256(JSON.stringify({
    rendered: article.rendered,
    permalink: article.permalink,
    title: article.title,
    description: article.description ?? '',
    tags: article.tags ?? [],
    categories: article.categories ?? [],
    overrides: overrides ?? {},
    formatVersion,
    coverRenderVersion,
    localImageShas,
  }));
}

async function exportWechatArticle(source, hit, overrides = {}) {
  return withLock('hugo-export', async () => {
    const out = await mkdtemp(path.join(CACHE_DIR, 'hugo-wechat-'));
    try {
      const articles = await exportArticles({ root: ROOT, out });
      const article = articles.find((a) => a.permalink === hit.permalink);
      if (!article) throw new CliError(`Hugo 导出产物中找不到 ${source}（permalink=${hit.permalink}）`);
      const { WECHAT_FORMAT_VERSION, prepareWechatArticle } = await import('./wechat-format.js');
      const { COVER_RENDER_VERSION } = await import('./wechat-cover.js');
      const prepared = await prepareWechatArticle(article.rendered, {
        title: overrides?.title || article.title,
        sourceTitle: article.title,
        digest: overrides?.digest ?? (article.description || undefined),
        author: overrides?.author || WECHAT_DEFAULT_AUTHOR,
        tags: article.tags ?? [],
        categories: article.categories ?? [],
        permalink: article.permalink,
        baseURL: article.baseURL,
        assetDir: out,
        sanitizeCorporateFlag: source.startsWith(SANITIZE_PREFIX),
      });
      const localImageShas = prepared.assets
        .filter((asset) => asset.kind === 'image' || asset.kind === 'svg')
        .map((asset) => ({ filename: asset.filename, sha: asset.sha }));
      const sourceHash = wechatSourceHash(article, overrides, localImageShas, {
        formatVersion: WECHAT_FORMAT_VERSION,
        coverRenderVersion: COVER_RENDER_VERSION,
      });
      return { article, prepared, sourceHash };
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  });
}

function xhsSourceHash({ article, wechatUrl, wechatArticleId, overrides = {}, coverRenderVersion = '' } = {}) {
  return sha256(JSON.stringify({
    rendered: article?.rendered ?? '',
    permalink: article?.permalink ?? '',
    title: article?.title ?? '',
    description: article?.description ?? '',
    tags: article?.tags ?? [],
    categories: article?.categories ?? [],
    wechatUrl: wechatUrl ?? '',
    wechatArticleId: wechatArticleId ?? '',
    overrides: overrides ?? {},
    coverRenderVersion,
  }));
}

async function requirePublishedWechatEntry(source) {
  const items = await listEntries(stateDirectory('wechat'));
  const matched = items.find((item) => item.entry?.source === source);
  if (!matched?.entry) {
    throw new CliError(`小红书长文需导入已发布的微信公众号文章，但 state/wechat 中未找到: ${source}`);
  }
  const entry = matched.entry;
  if (entry.phase !== 'published') {
    throw new CliError(`小红书长文需导入已发布的微信公众号文章，当前 phase=${entry.phase}: ${source}`);
  }
  let wechatArticleId;
  try {
    wechatArticleId = parseWechatAppMsgId(entry.article_id);
  } catch {
    throw new CliError(`微信公众号已发布条目缺少合法纯数字 article_id: ${entry.article_id ?? 'null'}`);
  }
  if (typeof entry.url !== 'string' || /[?&]token=/i.test(entry.url) || !WECHAT_PUBLIC_URL_RE.test(entry.url)) {
    throw new CliError(`微信公众号已发布条目 url 必须是无 token= 的公开文章链接（https://mp.weixin.qq.com/s/...），收到: ${entry.url ?? 'null'}`);
  }
  return { entry, wechatUrl: entry.url, wechatArticleId };
}

async function exportXhsSource(source, hit, overrides = {}) {
  const wechat = await requirePublishedWechatEntry(source);
  return withLock('hugo-export', async () => {
    const out = await mkdtemp(path.join(CACHE_DIR, 'hugo-xhs-'));
    try {
      const articles = await exportArticles({ root: ROOT, out });
      const article = articles.find((a) => a.permalink === hit.permalink);
      if (!article) throw new CliError(`Hugo 导出产物中找不到 ${source}（permalink=${hit.permalink}）`);
      const { XHS_COVER_RENDER_VERSION } = await import('./xhs-cover.js');
      const sourceHash = xhsSourceHash({
        article,
        wechatUrl: wechat.wechatUrl,
        wechatArticleId: wechat.wechatArticleId,
        overrides,
        coverRenderVersion: XHS_COVER_RENDER_VERSION,
      });
      return { article, wechat, sourceHash };
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  });
}

function outputHash(article) {
  if (typeof article === 'string') return sha256(article);
  const inputs = [MERMAID_MODULE, article];
  if (article.assets.some(({ kind }) => kind === 'mermaid')) inputs.push(MERMAID_RENDER_VERSION);
  return sha256(JSON.stringify(inputs));
}

async function requirePublishedPage(source) {
  const hit = (await hugoList('published')).find((p) => p.path === source);
  if (!isPublishedArticle(hit)) {
    throw new CliError(`不是已发布的 page: ${source}`);
  }
  return hit;
}

// ---------------------------------------------------------------- select

async function selectCommand({ positionals, flags, values, platform }) {
  const source = normalizePath(positionals[0]);
  if (!source) throw new CliError('用法: syndicate select <path> [--brief ... --title ... --category ... --tags ... [--cover ...]]');
  return withSource(platform, source, () => selectArticle(source, flags, values, platform));
}

async function selectArticle(source, flags, values, platform) {
  const dir = stateDirectory(platform);
  const published = await hugoList('published');
  const hit = published.find((p) => p.path === source);
  if (!hit) {
    let reason = '不在 hugo list published 中';
    try {
      await stat(path.join(ROOT, source));
    } catch {
      reason = '文件不存在';
    }
    if (reason === '不在 hugo list published 中') {
      try {
        const drafts = await hugoList('drafts');
        if (drafts.some((d) => d.path === source)) reason = '文章当前是 draft（已回退）';
      } catch { /* hugo 查询失败不掩盖主错误：保留“不在已发布列表” */ }
    }
    throw new CliError(`无法选入 ${source}: ${reason}`);
  }
  if (!isPublishedArticle(hit)) {
    throw new CliError(`无法选入 ${source}: 不是已发布的正文页`);
  }
  if (platform === 'xhs') {
    await requirePublishedWechatEntry(source);
  }

  // 设计 v4 §4.2：显式 overrides。Hugo title 作为默认值——导出模板只有正文，
  // 没有 H1 可供掘金 CLI 的 inferredTitle 推断，必须显式给出 --title。
  const defaults = hit.title ? { title: hit.title } : {};
  const provided = platform === 'wechat'
    ? wechatOverridesFromFlags(values ?? {})
    : platform === 'xhs'
      ? xhsOverridesFromFlags(flags ?? [], values ?? {})
      : overridesFromFlags(values ?? {});
  if ((platform === 'juejin' || platform === 'wechat' || platform === 'x' || platform === 'xhs') && source.startsWith(SANITIZE_PREFIX)) {
    for (const overrides of [defaults, provided]) {
      if (typeof overrides.title === 'string') overrides.title = sanitizeCorporate(overrides.title);
      if (typeof overrides.brief === 'string') overrides.brief = sanitizeCorporate(overrides.brief);
      if (typeof overrides.digest === 'string') overrides.digest = sanitizeCorporate(overrides.digest);
      if (platform === 'xhs') {
        if (typeof overrides.cover_title === 'string') overrides.cover_title = sanitizeCorporate(overrides.cover_title);
        if (typeof overrides.subtitle === 'string') overrides.subtitle = sanitizeCorporate(overrides.subtitle);
        if (typeof overrides.cover_prompt === 'string') overrides.cover_prompt = sanitizeCorporate(overrides.cover_prompt);
      }
    }
  }

  const existing = await findEntry(source, platform);
  if (existing) {
    // 重复 select 允许补/改 overrides（例如先选入、后查到分类与标签 ID 再补），沿用原 ID。
    // 微信再次 select 未显式传 --author 时保留既有 author，避免被默认值覆盖。
    const patch = { ...provided };
    if (platform === 'wechat' && values?.author === undefined && existing.entry.overrides?.author) {
      delete patch.author;
    }
    if (platform === 'xhs') {
      if (values?.font === undefined && existing.entry.overrides?.font) delete patch.font;
      if (values?.theme === undefined && existing.entry.overrides?.theme) delete patch.theme;
      if (
        !flags?.includes('--keep-style') &&
        !flags?.includes('--no-keep-style') &&
        existing.entry.overrides?.keep_style !== undefined
      ) {
        delete patch.keep_style;
      }
    }
    const merged = { ...defaults, ...existing.entry.overrides, ...patch };
    if (platform === 'wechat') {
      const issues = validateWechatOverrides(merged);
      if (issues.length) throw new CliError(`微信公众号 override 校验失败: ${issues.join('；')}`);
    }
    if (platform === 'xhs') {
      const issues = validateXhsOverrides(merged);
      if (issues.length) throw new CliError(`小红书长文 override 校验失败: ${issues.join('；')}`);
    }
    if (JSON.stringify(merged) !== JSON.stringify(existing.entry.overrides)) {
      existing.entry.overrides = merged;
      await saveEntry(dir, existing.entry);
    }
    console.log(`已选入，沿用原 ID: ${existing.id}`);
    console.log(`  状态: ${rel(existing.file)}`);
    console.log(`  overrides: ${JSON.stringify(existing.entry.overrides)}`);
    return 0;
  }

  const id = makeId();
  const overrides = { ...defaults, ...provided };
  if (platform === 'wechat') {
    const issues = validateWechatOverrides(overrides);
    if (issues.length) throw new CliError(`微信公众号 override 校验失败: ${issues.join('；')}`);
  }
  if (platform === 'xhs') {
    const issues = validateXhsOverrides(overrides);
    if (issues.length) throw new CliError(`小红书长文 override 校验失败: ${issues.join('；')}`);
  }
  await saveEntry(dir, createEntry({ id, source: hit.path, overrides }));
  console.log(`已选入: ${source}`);
  console.log(`  ID: ${id}`);
  console.log(`  状态: ${rel(path.join(dir, `${id}.json`))}`);
  console.log(`  overrides: ${JSON.stringify(overrides)}`);
  if (platform === 'juejin') console.log('  提示: brief 需 50–100 字，category/tags 用 juejin category list / tag search 查询后再补。');
  if (platform === 'wechat') console.log('  提示: 可通过 --digest（≤120 字）与 --author 自定义摘要与作者；运行 preview --platform wechat 生成预览与封面。');
  if (platform === 'x') console.log('  提示: 运行 preview --platform x 生成原生表格富文本预览与 5:2 封面图；再运行 draft --platform x 推送到 X 草稿箱。');
  if (platform === 'xhs') console.log('  提示: 运行 preview --platform xhs 生成 1080×1800（9:15）封面与预览缓存；再运行 draft --platform xhs 导入到小红书草稿箱。');
  return 0;
}

// ---------------------------------------------------------------- preview

async function previewWechat(source, flags, values) {
  const item = await requireSelected(source, 'wechat');
  const hit = await requirePublishedPage(source);
  const overrides = item.entry.overrides ?? {};
  const { prepared, sourceHash } = await exportWechatArticle(source, hit, overrides);

  const {
    createChromeSession,
    renderMermaidWithChrome,
    renderSvgToPng,
    renderHtmlBlockToPng,
    renderCoverOverlayToPng,
  } = await import('./chrome-cdp.js');
  const { generateWechatCover } = await import('./wechat-cover.js');
  const { buildWechatPreviewHtml } = await import('./wechat-format.js');

  const outDir = previewDir('wechat', item.id);
  const assetsDir = path.join(outDir, 'assets');
  await rm(assetsDir, { recursive: true, force: true });
  await mkdir(assetsDir, { recursive: true });

  const extendedCss = prepared.assets.some((asset) => asset.kind === 'html-block')
    ? await readExtendedCss()
    : '';

  const tmpProfile = await mkdtemp(path.join(os.tmpdir(), 'syndicate-wechat-preview-'));
  const session = await createChromeSession({ profileDir: tmpProfile, headless: true });
  const renderedAssets = [];
  const previewAssets = [];
  let coverResult;
  try {
    for (const asset of prepared.assets) {
      let bytes;
      let filename;
      let mime;
      if (asset.kind === 'image') {
        bytes = Buffer.from(asset.base64, 'base64');
        filename = `${asset.marker}-${asset.filename}`;
        mime = asset.mime;
      } else if (asset.kind === 'svg') {
        bytes = await renderSvgToPng(asset.source, session);
        filename = `${asset.marker}-${path.basename(asset.filename, '.svg')}.png`;
        mime = 'image/png';
      } else if (asset.kind === 'mermaid') {
        bytes = await renderMermaidWithChrome(asset.source, session);
        filename = `${asset.marker}-${asset.filename}`;
        mime = 'image/png';
      } else if (asset.kind === 'html-block') {
        bytes = await renderHtmlBlockToPng(asset.html, session, { css: extendedCss });
        filename = `${asset.marker}-${asset.filename}`;
        mime = 'image/png';
      } else {
        throw new CliError(`不支持的微信资产类型: ${asset.kind}`);
      }
      const assetFile = path.join(assetsDir, filename);
      await writeFile(assetFile, bytes);
      const assetSha = sha256Bytes(bytes);
      renderedAssets.push({
        marker: asset.marker,
        filePath: path.relative(outDir, assetFile).split(path.sep).join('/'),
        filename,
        mime,
        sha256: assetSha,
      });
      previewAssets.push({
        marker: asset.marker,
        kind: 'image',
        filename,
        mime,
        base64: bytes.toString('base64'),
      });
    }

    coverResult = await generateWechatCover({
      outDir,
      source,
      title: prepared.title,
      digest: prepared.digest,
      tags: prepared.tags,
      categories: prepared.categories,
      coverPath: overrides.cover ? path.resolve(ROOT, overrides.cover) : undefined,
      coverBgPath: overrides.cover_bg ? path.resolve(ROOT, overrides.cover_bg) : undefined,
      coverPrompt: overrides.cover_prompt,
      provider: values?.['cover-provider'] ?? 'auto',
      regenCover: flags.includes('--regen-cover'),
      root: ROOT,
      renderOverlay: (html, _unused, opts) => renderCoverOverlayToPng(html, session, opts),
    });
  } finally {
    try { await session.close(); } catch { /* ignore */ }
    await rm(tmpProfile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
  }

  const articleBytes = Buffer.from(prepared.html, 'utf8');
  const articleSha = sha256Bytes(articleBytes);
  const coverSha = sha256Bytes(coverResult.coverPng);
  const coverFile = path.basename(coverResult.coverFile);
  const outFile = path.join(outDir, 'article.html');
  const previewHtmlFile = path.join(outDir, 'preview.html');
  const coverDataUrl = `data:image/png;base64,${coverResult.coverPng.toString('base64')}`;
  const previewHtml = buildWechatPreviewHtml({ ...prepared, assets: previewAssets }, { coverDataUrl });
  const digest = prepared.digest ?? '';
  const previewedOutputHash = sha256(JSON.stringify({
    version: 1,
    source_hash: sourceHash,
    article_sha256: articleSha,
    cover_sha256: coverSha,
    assets: renderedAssets.map(({ marker, filename, mime, sha256: s }) => ({ marker, filename, mime, sha256: s })),
    title: prepared.title,
    digest,
    author: prepared.author,
  }));

  await writeFile(outFile, articleBytes);
  await writeFile(previewHtmlFile, previewHtml, 'utf8');
  await writeFile(previewPath('wechat', item.id), JSON.stringify({
    version: 1,
    id: item.id,
    source,
    source_hash: sourceHash,
    previewed_output_hash: previewedOutputHash,
    article_sha256: articleSha,
    resolved_cover_provider: coverResult.resolvedProvider,
    cover_file: coverFile,
    cover_sha256: coverSha,
    title: prepared.title,
    digest,
    author: prepared.author,
    source_url: hit.permalink ?? null,
    original: Array.isArray(prepared.tags) && prepared.tags.includes('原创'),
    assets: renderedAssets,
    previewed_at: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8');

  console.log(`预览产物: ${rel(previewHtmlFile)}（正文: ${rel(outFile)}）`);
  console.log(`封面图: ${rel(coverResult.coverFile)}（provider=${coverResult.resolvedProvider}）`);
  console.log(`previewed_output_hash: ${previewedOutputHash}`);
  for (const warning of prepared.warnings) console.log(`  ${warning}`);
  if (coverResult.warning) console.log(`  ${coverResult.warning}`);
  console.log('preview 不改 Git 跟踪的状态文件，也不写远端。');
  return 0;
}

async function previewX(source) {
  const item = await requireSelected(source, 'x');
  const hit = await requirePublishedPage(source);
  const overrides = item.entry.overrides ?? {};

  const { article, prepared } = await withLock('hugo-export', async () => {
    const out = await mkdtemp(path.join(CACHE_DIR, 'hugo-x-'));
    try {
      const articles = await exportArticles({ root: ROOT, out });
      const found = articles.find((a) => a.permalink === hit.permalink);
      if (!found) throw new CliError(`Hugo 导出产物中找不到 ${source}（permalink=${hit.permalink}）`);
      const { prepareXArticle } = await import('./x-format.js');
      const prep = await prepareXArticle(found.rendered, {
        title: overrides.title || found.title,
        sourceTitle: found.title,
        permalink: found.permalink,
        baseURL: found.baseURL,
        assetDir: out,
        sanitize: source.startsWith(SANITIZE_PREFIX),
      });
      return { article: found, prepared: prep };
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  });

  const {
    createChromeSession,
    renderMermaidWithChrome,
    renderSvgToPng,
    renderHtmlBlockToPng,
    renderCoverOverlayToPng,
  } = await import('./chrome-cdp.js');
  const { X_COVER_HEIGHT, X_COVER_WIDTH, buildXCoverHtml, buildXPreviewHtml } = await import('./x-format.js');

  const outDir = previewDir('x', item.id);
  const assetsDir = path.join(outDir, 'assets');
  await rm(assetsDir, { recursive: true, force: true });
  await mkdir(assetsDir, { recursive: true });

  const extendedCss = prepared.assets.some((asset) => asset.kind === 'html-block')
    ? await readExtendedCss()
    : '';

  const tmpProfile = await mkdtemp(path.join(os.tmpdir(), 'syndicate-x-preview-'));
  const session = await createChromeSession({ profileDir: tmpProfile, headless: true });
  const renderedAssets = [];
  const previewAssets = [];
  let coverPng;
  try {
    for (const asset of prepared.assets) {
      let bytes;
      let filename;
      let mime;
      if (asset.kind === 'image') {
        bytes = Buffer.from(asset.base64, 'base64');
        filename = `${asset.marker}-${asset.filename}`;
        mime = asset.mime;
      } else if (asset.kind === 'svg') {
        bytes = await renderSvgToPng(Buffer.from(asset.base64, 'base64').toString('utf8'), session);
        filename = `${asset.marker}-${path.basename(asset.filename, '.svg')}.png`;
        mime = 'image/png';
      } else if (asset.kind === 'mermaid') {
        bytes = await renderMermaidWithChrome(asset.source, session);
        filename = `${asset.marker}-${asset.filename}`;
        mime = 'image/png';
      } else if (asset.kind === 'html-block') {
        bytes = await renderHtmlBlockToPng(asset.html, session, { css: extendedCss });
        filename = `${asset.marker}-${asset.filename}`;
        mime = 'image/png';
      } else {
        throw new CliError(`不支持的 X 资产类型: ${asset.kind}`);
      }
      const assetFile = path.join(assetsDir, filename);
      await writeFile(assetFile, bytes);
      renderedAssets.push({
        marker: asset.marker,
        filePath: path.relative(outDir, assetFile).split(path.sep).join('/'),
        filename,
        mime,
        sha256: sha256Bytes(bytes),
      });
      previewAssets.push({ ...asset, filename, mime, base64: bytes.toString('base64') });
    }
    if (overrides.cover) {
      coverPng = await readFile(path.resolve(ROOT, overrides.cover));
    } else {
      const coverHtml = buildXCoverHtml({
        title: prepared.title,
        subtitle: article.categories?.[0] ? `${article.categories[0]} · LASTSTAND` : '',
        tags: article.tags ?? [],
      });
      coverPng = await renderCoverOverlayToPng(coverHtml, session, {
        width: X_COVER_WIDTH,
        height: X_COVER_HEIGHT,
        scale: 2,
      });
    }
  } finally {
    try { await session.close(); } catch { /* ignore */ }
    await rm(tmpProfile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
  }

  const coverFile = path.join(outDir, 'cover.png');
  await writeFile(coverFile, coverPng);
  const articleHtmlFile = path.join(outDir, 'article.html');
  await writeFile(articleHtmlFile, prepared.html, 'utf8');
  const previewHtmlFile = path.join(outDir, 'preview.html');
  const previewHtml = buildXPreviewHtml(
    { ...prepared, assets: previewAssets },
    { coverDataUrl: `data:image/png;base64,${coverPng.toString('base64')}` },
  );
  await writeFile(previewHtmlFile, previewHtml, 'utf8');

  const hash = sha256(JSON.stringify({
    title: prepared.title,
    html: prepared.html,
    chunks: prepared.chunks,
    assets: renderedAssets,
    cover: sha256Bytes(coverPng),
  }));
  await writeFile(previewPath('x', item.id), JSON.stringify({
    version: 1,
    id: item.id,
    source,
    title: prepared.title,
    html: prepared.html,
    chunks: prepared.chunks,
    cover_file: 'cover.png',
    cover_sha256: sha256Bytes(coverPng),
    assets: renderedAssets,
    previewed_output_hash: hash,
    previewed_at: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8');

  console.log(`预览产物: ${rel(previewHtmlFile)}（正文: ${rel(articleHtmlFile)}）`);
  console.log(`封面图: ${rel(coverFile)}（5:2）`);
  console.log(`previewed_output_hash: ${hash}`);
  for (const warning of prepared.warnings) console.log(`  ${warning}`);
  console.log('preview 不改 Git 跟踪的状态文件，也不写远端。');
  return 0;
}

async function previewXhs(source, flags = [], values = {}) {
  const item = await requireSelected(source, 'xhs');
  const hit = await requirePublishedPage(source);
  const overrides = item.entry.overrides ?? {};
  const { article, wechat, sourceHash } = await exportXhsSource(source, hit, overrides);

  const shouldSanitize = source.startsWith(SANITIZE_PREFIX);
  const sanitizeText = (text) => (shouldSanitize && typeof text === 'string' ? sanitizeCorporate(text) : text);

  const title = sanitizeText(overrides.title || article.title);
  const coverTitle = sanitizeText(overrides.cover_title || title);
  const subtitle = sanitizeText(overrides.subtitle ?? '');
  const digest = sanitizeText(article.description ?? '');
  const tags = (Array.isArray(article.tags) ? article.tags : []).map((t) => sanitizeText(String(t ?? '')));
  const categories = (Array.isArray(article.categories) ? article.categories : []).map((c) => sanitizeText(String(c ?? '')));
  const coverPrompt = typeof overrides.cover_prompt === 'string' ? sanitizeText(overrides.cover_prompt) : undefined;
  const font = overrides.font ?? XHS_DEFAULT_FONT;
  const theme = overrides.theme ?? XHS_DEFAULT_THEME;
  const keepStyle = overrides.keep_style ?? true;

  const issues = validateXhsOverrides({ title, cover_title: coverTitle, font, theme, keep_style: keepStyle });
  if (issues.length) throw new CliError(`小红书长文 override 校验失败: ${issues.join('；')}`);

  const { createChromeSession, renderCoverOverlayToPng } = await import('./chrome-cdp.js');
  const { generateXhsCover } = await import('./xhs-cover.js');

  const outDir = previewDir('xhs', item.id);
  await mkdir(outDir, { recursive: true });

  const tmpProfile = await mkdtemp(path.join(os.tmpdir(), 'syndicate-xhs-preview-'));
  let session = null;
  let coverResult;
  try {
    session = await createChromeSession({ profileDir: tmpProfile, headless: true });
    coverResult = await generateXhsCover({
      outDir,
      source,
      title: coverTitle,
      subtitle,
      digest,
      tags,
      categories,
      coverPath: overrides.cover ? path.resolve(ROOT, overrides.cover) : undefined,
      coverBgPath: overrides.cover_bg ? path.resolve(ROOT, overrides.cover_bg) : undefined,
      coverPrompt,
      provider: values?.['cover-provider'] ?? 'auto',
      regenCover: flags.includes('--regen-cover'),
      root: ROOT,
      renderOverlay: (html, _unused, opts) => renderCoverOverlayToPng(html, session, opts),
    });
  } finally {
    try { await session?.close(); } catch { /* ignore */ }
    await rm(tmpProfile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
  }

  const coverSha = sha256Bytes(coverResult.coverPng);
  const coverFile = path.basename(coverResult.coverFile);
  const previewedOutputHash = sha256(JSON.stringify({
    version: 1,
    source_hash: sourceHash,
    cover_sha256: coverSha,
    wechat_url: wechat.wechatUrl,
    wechat_article_id: wechat.wechatArticleId,
    keep_style: keepStyle,
    font,
    theme,
    title,
    cover_title: coverTitle,
    subtitle,
  }));

  await writeFile(previewPath('xhs', item.id), JSON.stringify({
    version: 1,
    id: item.id,
    source,
    wechat_url: wechat.wechatUrl,
    wechat_article_id: wechat.wechatArticleId,
    cover_file: coverFile,
    cover_sha256: coverSha,
    source_hash: sourceHash,
    previewed_output_hash: previewedOutputHash,
    keep_style: keepStyle,
    font,
    theme,
    title,
    cover_title: coverTitle,
    subtitle,
    resolved_cover_provider: coverResult.resolvedProvider,
    prompt: coverResult.prompt,
    seed: coverResult.seed,
    warning: coverResult.warning,
    previewed_at: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8');

  console.log(`封面图: ${rel(coverResult.coverFile)}（1080×1800，provider=${coverResult.resolvedProvider}）`);
  console.log(`导入源: ${wechat.wechatUrl}（article_id=${wechat.wechatArticleId}）`);
  console.log(`样式: keep_style=${keepStyle}, font=${font}, theme=${theme}`);
  console.log(`previewed_output_hash: ${previewedOutputHash}`);
  if (coverResult.warning) console.log(`  ${coverResult.warning}`);
  console.log('preview 不改 Git 跟踪的状态文件，也不写远端。');
  return 0;
}

async function previewCommand({ positionals, flags = [], values = {}, platform }) {
  const source = normalizePath(positionals[0]);
  if (!source) throw new CliError('用法: syndicate preview <path>');
  if (platform === 'wechat') return previewWechat(source, flags, values);
  if (platform === 'x') return previewX(source);
  if (platform === 'xhs') return previewXhs(source, flags, values);
  const item = await requireSelected(source, platform);
  const hit = await requirePublishedPage(source);

  const article = await renderArticle(source, hit, platform, item.entry.overrides?.title);
  const hash = outputHash(article);
  const outDir = previewDir(platform, item.id);
  await mkdir(outDir, { recursive: true });
  const outFile = path.join(outDir, platform === 'zhihu' ? 'article.html' : 'article.md');
  const output = typeof article === 'string' ? article : (await import('./zhihu-format.js')).writeZhihuPreview(article);
  await writeFile(outFile, output, 'utf8');
  await writeFile(previewPath(platform, item.id), JSON.stringify({
    id: item.id,
    source,
    previewed_output_hash: hash,
    previewed_at: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8');

  console.log(`预览产物: ${rel(outFile)}`);
  console.log(`previewed_output_hash: ${hash}`);
  if (platform === 'zhihu') {
    for (const warning of article.warnings) console.log(`  ${warning}`);
  }
  console.log('preview 不改 Git 跟踪的状态文件，也不写远端。');
  return 0;
}

// ---------------------------------------------------------------- publish

async function publishCommand({ flags, positionals, platform }) {
  const mode = resolvePublishMode(flags);
  const source = normalizePath(positionals[0]);
  if (!source) throw new CliError('用法: syndicate publish <path> [--yes|--update]');
  if (mode === 'dry-run') {
    const { id, entry } = await requireSelected(source, platform);
    await requirePublishedPage(source);
    const preview = await readPreview(platform, id);
    console.log('dry-run（不写远端、不改状态文件）:');
    console.log(`  文章: ${source}  平台: ${platform}`);
    console.log(`  ID: ${entry.id}  phase: ${entry.phase}`);
    console.log(`  预览门槛: ${preview ? `已 preview，hash=${preview.previewed_output_hash}` : '未 preview（--yes 前必须 preview）'}`);
    console.log(`  overrides: ${JSON.stringify(entry.overrides)}`);
    if (platform === 'juejin') {
      const issues = validateOverrides(entry);
      console.log(`  摘要校验: ${issues.length ? issues.join('；') : '通过（brief 50–100 字）'}`);
    }
    if (platform === 'wechat') {
      const issues = validateWechatOverrides(entry.overrides);
      console.log(`  字段校验: ${issues.length ? issues.join('；') : '通过'}`);
      if (preview?.resolved_cover_provider) {
        console.log(`  封面 provider: ${preview.resolved_cover_provider}`);
      }
      console.log('  微信公众号 v1 仅支持推送到草稿箱，确认预览后请使用 draft --platform wechat。');
      return 0;
    }
    if (platform === 'x') {
      console.log('  X Articles v1 仅支持推送到草稿箱，确认预览后请使用 draft --platform x。');
      return 0;
    }
    if (platform === 'xhs') {
      const issues = validateXhsOverrides(entry.overrides);
      console.log(`  字段校验: ${issues.length ? issues.join('；') : '通过'}`);
      if (preview?.resolved_cover_provider) {
        console.log(`  封面 provider: ${preview.resolved_cover_provider}`);
      }
      console.log('  小红书长文 v1 仅支持推送到草稿箱，确认预览后请使用 draft --platform xhs。');
      return 0;
    }
    console.log('  确认预览后，首次发布用 --yes，更新用 --update。');
    return 0;
  }
  return withLock(`${platform}-publish`, () => withSource(platform, source, () => (
    platform === 'zhihu' ? submitZhihu(source, mode) : submitJuejin(source, mode === 'update')
  )));
}

async function verifiedPreview(source, item, platform, hit) {
  const preview = await readPreview(platform, item.id);
  if (!preview?.previewed_output_hash || preview.id !== item.id || preview.source !== source) {
    throw new CliError(`请先 preview 再提交: ${source}（npm run syndicate -- preview ${source} --platform ${platform}）`);
  }
  const article = await renderArticle(source, hit, platform, item.entry.overrides?.title);
  const hash = outputHash(article);
  if (preview.previewed_output_hash !== hash) throw new CliError('预览已过期，请重新 preview 后再提交');
  return { article, hash };
}

async function resolveCoverForSource(source) {
  // 1. 优先复用微信预览缓存里的 mflux 封面。
  try {
    const wechatItems = await listEntries(stateDirectory('wechat'));
    const matched = wechatItems.find((item) => item.entry?.source === source);
    if (matched) {
      const wechatPreview = await readPreview('wechat', matched.id);
      if (wechatPreview?.cover_file) {
        const resolvedCover = path.resolve(previewDir('wechat', matched.id), wechatPreview.cover_file);
        await stat(resolvedCover);
        return { coverFile: resolvedCover, aiDeclaration: wechatPreview.resolved_cover_provider === 'mflux' };
      }
    }
  } catch { /* ignore missing wechat cover cache */ }
  // 2. 次选 ugreen-notes 独立生成缓存（.cache/syndicate/ugreen-covers/<zhihu-id>/cover.png）。
  try {
    const zhihuItems = await listEntries(stateDirectory('zhihu'));
    const matched = zhihuItems.find((item) => item.entry?.source === source);
    if (matched) {
      const coverPath = path.join(CACHE_DIR, 'ugreen-covers', matched.id, 'cover.png');
      await stat(coverPath);
      return { coverFile: coverPath, aiDeclaration: true };
    }
  } catch { /* ignore missing ugreen cover cache */ }
  return { coverFile: null, aiDeclaration: false };
}

async function submitJuejin(source, update) {
  const item = await requireSelected(source, 'juejin');
  const hit = await requirePublishedPage(source);
  const entry = item.entry;
  if (['publishing', 'republishing'].includes(entry.phase)) {
    throw new CliError(`掘金公开提交结果待核对，请先检查草稿 ${entry.draft_id ?? '-'} 和已发文章`);
  }
  if (update) {
    if (!['published', 'updating'].includes(entry.phase) || !entry.article_id || !entry.draft_id) {
      throw new CliError(`更新需要已发布的条目（当前 phase=${entry.phase}, article_id=${entry.article_id}, draft_id=${entry.draft_id}）`);
    }
  } else if (entry.phase === 'published' && entry.article_id) {
    console.log(`已发布（article_id=${entry.article_id}），终态保护：跳过。更新请用 --update。`);
    return 0;
  }
  // 必须在 publishEntry 落盘 creating+nonce、调用 createDraft 之前校验。
  // 否则摘要被掘金 CLI 拒绝后，磁盘留下脏状态，重跑会误走 nonce 认领路径。
  const overrideIssues = validateOverrides(entry);
  if (overrideIssues.length) {
    throw new CliError(`真发前 override 校验失败: ${overrideIssues.join('；')}`);
  }
  const { article: markdown, hash } = await verifiedPreview(source, item, 'juejin', hit);
  if (!update) entry.output_hash = hash;
  const { coverFile } = await resolveCoverForSource(source);

  const client = createJuejinClient({ cwd: ROOT });
  const dir = stateDirectory('juejin');
  const result = await publishEntry({ dir, entry, client, markdown, update, outputHash: hash, cover: coverFile });
  console.log(`${update ? '已更新' : '已发布'}: ${source}`);
  console.log(`  article_id: ${result.article_id}`);
  if (result.previous_article_id) {
    console.log(`  注意: article_id 从 ${result.previous_article_id} 变为 ${result.article_id}（已记入 previous_article_id）`);
  }
  console.log(`  url: ${result.url ?? '-'}`);
  console.log(`  状态: ${rel(path.join(dir, `${result.id}.json`))}`);
  return 0;
}

async function withZhihuClient(job, { publishSettings = null } = {}) {
  const { createZhihuClient, createChromeCdpMcpTransport } = await import('./zhihu-browser.js');
  if (process.env.SYNDICATE_ZHIHU_DRIVER === 'safari') {
    const { renderMermaid } = await import('./zhihu-mermaid.js');
    const client = createZhihuClient({ cwd: ROOT, renderMermaid });
    try {
      return await job(client);
    } finally {
      await client.close();
    }
  }
  const { createChromeSession, renderMermaidWithChrome, renderSvgToPng } = await import('./chrome-cdp.js');
  const session = await createChromeSession({
    profileDir: process.env.SYNDICATE_CHROME_PROFILE || chromeProfileDir,
    headless: false,
  });
  const transport = createChromeCdpMcpTransport({ session });
  const renderMermaid = async (source) => (await renderMermaidWithChrome(source, session)).toString('base64');
  const renderSvg = async (source) => (await renderSvgToPng(source, session)).toString('base64');
  const client = createZhihuClient({ transport, renderMermaid, renderSvg, publishSettings });
  try {
    return await job(client);
  } finally {
    await client.close();
  }
}

async function resolveZhihuSettings(source, hit) {
  const { coverFile, aiDeclaration } = await resolveCoverForSource(source);
  let tags = [];
  let categories = [];
  try {
    const articles = await withLock('hugo-export', () => exportArticles({ root: ROOT, out: HUGO_OUT }));
    const meta = articles.find((a) => a.permalink === hit.permalink);
    tags = Array.isArray(meta?.tags) ? meta.tags : [];
    categories = Array.isArray(meta?.categories) ? meta.categories : [];
  } catch { /* ignore meta lookup failure */ }
  return {
    coverFile,
    aiDeclaration,
    enableGift: tags.includes('原创'),
    topics: [...new Set([...tags, ...categories].filter((t) => t && t !== '原创'))],
  };
}

async function submitZhihu(source, action, remoteId) {
  const item = await requireSelected(source, 'zhihu');
  const hit = await requirePublishedPage(source);
  const entry = item.entry;
  if (action === 'publish' && entry.phase === 'published') {
    console.log(`已发布，更新请用 --update。${entry.url}`);
    return 0;
  }
  const dir = stateDirectory('zhihu');
  const { article, hash } = action === 'adopt' ? {} : await verifiedPreview(source, item, 'zhihu', hit);
  const zhihuSettings = ['draft', 'publish', 'update'].includes(action) ? await resolveZhihuSettings(source, hit) : null;
  const { result, settingsResult } = await withZhihuClient(async (client) => {
    const opResult = await runZhihuOperation({
      dir, entry, client, article, action, sourceUrl: hit.permalink, previewHash: hash, remoteId,
    });
    const applied = action === 'draft' && zhihuSettings && typeof client.applySettings === 'function'
      ? await client.applySettings(opResult.draft_id, zhihuSettings)
      : null;
    return { result: opResult, settingsResult: applied };
  }, { publishSettings: ['publish', 'update'].includes(action) ? zhihuSettings : null });
  console.log(`知乎 ${result.phase === 'published' ? '已发布' : '草稿已保存'} ${result.url}`);
  if (settingsResult && !settingsResult.skipped) {
    console.log(`  设置: 封面=${settingsResult.cover ? '已设' : '未设'}, AI声明=${settingsResult.aiDeclaration ? '已设' : '未设'}, 送礼物=${settingsResult.gift ? '已开' : '未开'}, 话题=${(settingsResult.finalTopics ?? []).join('/') || '无'}`);
  }
  console.log(`  状态: ${rel(path.join(dir, `${result.id}.json`))}`);
  return 0;
}

async function withWechatClient(job) {
  const { createChromeSession } = await import('./chrome-cdp.js');
  const { createWechatClient } = await import('./wechat-browser.js');
  const session = await createChromeSession({ profileDir: chromeProfileDir, headless: false });
  const client = createWechatClient({
    session,
    onWaitLogin: () => console.log('请在独立 Chrome 窗口中扫码登录微信公众号后台…'),
  });
  try {
    return await job(client);
  } finally {
    await client.close();
  }
}

function defaultWechatCollection(source) {
  const s = String(source ?? '');
  if (s.startsWith('content/posts/CocosTennis/')) return '3D 球场项目';
  if (s.startsWith('content/posts/OnDeviceAIKit/')) return '端侧 AI SDK';
  if (
    s.startsWith('content/posts/KMM/')
    || s.startsWith('content/posts/KMMAIReadPractice/')
    || s.startsWith('content/posts/swift-on-android/')
    || s.startsWith('content/posts/swift-android-subtitle-sdk/')
    || /\/ugreen-notes\/.*kmp/i.test(s)
  ) return 'KMP 与跨平台';
  if (
    s.startsWith('content/posts/PCHelper/')
    || s.startsWith('content/posts/ElectronSwiftTRTCAddon/')
  ) return 'PC 开播与音视频';
  return '工程化与排障手记';
}

async function submitWechat(source, action, remoteId) {
  const item = await requireSelected(source, 'wechat');
  const hit = await requirePublishedPage(source);
  const dir = stateDirectory('wechat');
  const { runWechatOperation, verifyWechatPreviewCache } = await import('./wechat-publish.js');

  let bundle;
  let previewHash;
  if (action === 'draft') {
    const preview = await readPreview('wechat', item.id);
    if (!preview?.previewed_output_hash || preview.id !== item.id || preview.source !== source) {
      throw new CliError(`请先 preview 再提交: ${source}（npm run syndicate -- preview ${source} --platform wechat）`);
    }
    // 仅通过 Hugo 重导计算 source_hash，绝不在 draft 阶段重跑 mflux 或 Chrome 渲染。
    const { prepared, sourceHash } = await exportWechatArticle(source, hit, item.entry.overrides);
    const verified = await verifyWechatPreviewCache({
      preview,
      previewDir: previewDir('wechat', item.id),
      expectedSourceHash: sourceHash,
    });
    const isOriginal = typeof preview.original === 'boolean'
      ? preview.original
      : (Array.isArray(prepared.tags) && prepared.tags.includes('原创'));
    const sourceUrl = typeof preview.source_url === 'string' && preview.source_url
      ? preview.source_url
      : (hit.permalink ?? '');
    bundle = {
      title: preview.title,
      digest: preview.digest ?? '',
      author: preview.author,
      html: verified.html,
      coverFile: verified.coverFile,
      assets: verified.assets,
      original: isOriginal,
      reward: isOriginal,
      rewardAccount: item.entry.overrides?.reward_account ?? '',
      sourceUrl,
      claimSource: item.entry.overrides?.claim_source ?? (preview.resolved_cover_provider === 'mflux' ? '1' : null),
      collection: item.entry.overrides?.collection ?? defaultWechatCollection(source),
    };
    previewHash = verified.previewedOutputHash;
  }

  const result = await withWechatClient(async (client) => {
    await client.ensureLogin();
    return runWechatOperation({
      dir,
      entry: item.entry,
      client,
      action,
      bundle,
      previewHash,
      remoteId,
    });
  });
  console.log(`微信公众号草稿已保存（appmsgid=${result.draft_id}）`);
  console.log(`  状态: ${rel(path.join(dir, `${result.id}.json`))}`);
  return 0;
}

async function withXClient(job) {
  const { createChromeSession } = await import('./chrome-cdp.js');
  const { createXClient } = await import('./x-browser.js');
  const session = await createChromeSession({
    profileDir: process.env.SYNDICATE_X_CHROME_PROFILE || xChromeProfileDir,
    headless: false,
  });
  const client = createXClient({
    session,
    onWaitLogin: () => console.log('请在 Chrome 窗口中登录 X…'),
  });
  try {
    return await job(client);
  } finally {
    await client.close();
  }
}

async function submitX(source, action, remoteId) {
  const item = await requireSelected(source, 'x');
  await requirePublishedPage(source);
  const dir = stateDirectory('x');
  const { runXOperation } = await import('./x-publish.js');
  let bundle;
  let previewHash;
  if (action === 'draft') {
    const preview = await readPreview('x', item.id);
    if (!preview?.previewed_output_hash || preview.id !== item.id || preview.source !== source) {
      throw new CliError(`请先 preview 再提交: ${source}（npm run syndicate -- preview ${source} --platform x）`);
    }
    const base = previewDir('x', item.id);
    bundle = {
      title: preview.title,
      html: preview.html,
      chunks: preview.chunks,
      coverFile: preview.cover_file ? path.join(base, preview.cover_file) : null,
      assets: (preview.assets ?? []).map((a) => ({ ...a, filePath: path.join(base, a.filePath) })),
    };
    previewHash = preview.previewed_output_hash;
  }
  const result = await withXClient(async (client) => {
    await client.ensureLogin();
    return runXOperation({ dir, entry: item.entry, client, action, bundle, previewHash, remoteId });
  });
  console.log(`X Articles ${result.phase === 'published' ? '已发布' : '草稿已保存'} ${result.url}`);
  console.log(`  状态: ${rel(path.join(dir, `${result.id}.json`))}`);
  return 0;
}

async function withXhsClient(job) {
  const { createXhsClient } = await import('./xhs-browser.js');
  const profileDir = process.env.SYNDICATE_XHS_CHROME_PROFILE || xhsChromeProfileDir;
  const profileLabel = profileDir === xhsChromeProfileDir ? '.cache/syndicate/xhs/chrome-profile' : profileDir;
  const client = createXhsClient({
    profileDir,
    onLoginRequired: () => console.log(`请在已打开的独立 Chrome 窗口中扫码登录小红书创作者中心（Profile: ${profileLabel}）…`),
  });
  try {
    return await job(client);
  } finally {
    await client.close();
  }
}

async function submitXhs(source, action, remoteId) {
  const item = await requireSelected(source, 'xhs');
  const hit = await requirePublishedPage(source);
  const dir = stateDirectory('xhs');
  const { runXhsOperation, verifyXhsPreviewCache } = await import('./xhs-publish.js');

  let bundle;
  let previewHash;
  if (action === 'draft') {
    const preview = await readPreview('xhs', item.id);
    if (!preview?.previewed_output_hash || preview.id !== item.id || preview.source !== source) {
      throw new CliError(`请先 preview 再提交: ${source}（npm run syndicate -- preview ${source} --platform xhs）`);
    }
    // 仅通过 Hugo 重导与公众号状态核对计算 source_hash，绝不在 draft 阶段重跑 mflux。
    const { sourceHash } = await exportXhsSource(source, hit, item.entry.overrides ?? {});
    const verified = await verifyXhsPreviewCache({
      preview,
      previewDir: previewDir('xhs', item.id),
      expectedSourceHash: sourceHash,
    });
    bundle = {
      wechatUrl: verified.wechatUrl,
      title: verified.title,
      coverFile: verified.coverFile,
      keepStyle: verified.keepStyle,
      font: verified.font,
      theme: verified.theme,
    };
    previewHash = verified.previewedOutputHash;
  }

  const result = await withXhsClient(async (client) => {
    await client.ensureLoggedIn();
    return runXhsOperation({
      dir,
      entry: item.entry,
      client,
      action,
      bundle,
      previewHash,
      remoteId,
    });
  });
  console.log(`小红书长文草稿已保存（draft_id=${result.draft_id}）`);
  console.log(`  状态: ${rel(path.join(dir, `${result.id}.json`))}`);
  return 0;
}

async function draftCommand({ positionals, platform }) {
  const source = normalizePath(positionals[0]);
  if (platform === 'wechat') {
    if (!source) throw new CliError('用法: syndicate draft <path> --platform wechat');
    return withLock('wechat-publish', () => withSource('wechat', source, () => submitWechat(source, 'draft')));
  }
  if (platform === 'x') {
    if (!source) throw new CliError('用法: syndicate draft <path> --platform x');
    return withLock('x-publish', () => withSource('x', source, () => submitX(source, 'draft')));
  }
  if (platform === 'xhs') {
    if (!source) throw new CliError('用法: syndicate draft <path> --platform xhs');
    return withLock('xhs-publish', () => withSource('xhs', source, () => submitXhs(source, 'draft')));
  }
  if (!source) throw new CliError('用法: syndicate draft <path> --platform zhihu');
  return withSource('zhihu', source, () => submitZhihu(source, 'draft'));
}

async function adoptCommand({ positionals, platform }) {
  const source = normalizePath(positionals[0]);
  if (platform === 'wechat') {
    if (!source || !positionals[1]) throw new CliError('用法: syndicate adopt <path> <appmsgid> --platform wechat');
    const id = parseWechatAppMsgId(positionals[1]);
    return withLock('wechat-publish', () => withSource('wechat', source, () => submitWechat(source, 'adopt', id)));
  }
  if (platform === 'x') {
    if (!source || !positionals[1]) throw new CliError('用法: syndicate adopt <path> <x-article-id-or-url> --platform x');
    const id = parseXArticleId(positionals[1]);
    return withLock('x-publish', () => withSource('x', source, () => submitX(source, 'adopt', id)));
  }
  if (platform === 'xhs') {
    if (!source || !positionals[1]) throw new CliError('用法: syndicate adopt <path> <uuid> --platform xhs');
    const id = parseXhsDraftUuid(positionals[1]);
    return withLock('xhs-publish', () => withSource('xhs', source, () => submitXhs(source, 'adopt', id)));
  }
  if (!source || !positionals[1]) throw new CliError('用法: syndicate adopt <path> <zhihu-url> --platform zhihu');
  const id = parseZhihuId(positionals[1]);
  return withLock('zhihu-publish', () => withSource('zhihu', source, () => submitZhihu(source, 'adopt', id)));
}

// ---------------------------------------------------------------- status

function validateSchema(e, platform = 'juejin') {
  const errs = [];
  if (!e || typeof e !== 'object' || Array.isArray(e)) return ['条目不是对象'];
  for (const key of ENTRY_KEYS) if (!(key in e)) errs.push(`缺少字段 ${key}`);
  for (const key of Object.keys(e)) if (!ENTRY_KEYS.includes(key)) errs.push(`多余字段 ${key}`);
  if (e.version !== 1) errs.push(`version=${e.version}（应为 1）`);
  if (!ID_RE.test(e.id ?? '')) errs.push(`id 格式非法: ${e.id}`);
  if (typeof e.source !== 'string' || !e.source.startsWith('content/')) errs.push(`source 非法: ${e.source}`);
  if (!PHASES.has(e.phase) || (['updating', 'republishing'].includes(e.phase) && (!e.article_id || !e.draft_id))) {
    errs.push(`phase 非法: ${e.phase}`);
  }
  if (e.nonce !== null && !(typeof e.nonce === 'string' && NONCE_RE.test(e.nonce))) errs.push('nonce 非法');
  for (const key of ['draft_id', 'article_id', 'url', 'output_hash', 'meta_hash',
    'pending_output_hash', 'remote_content_hash', 'previous_article_id']) {
    if (e[key] !== null && typeof e[key] !== 'string') errs.push(`${key} 应为 string 或 null`);
  }
  for (const key of ['images', 'overrides']) {
    if (!e[key] || typeof e[key] !== 'object' || Array.isArray(e[key])) errs.push(`${key} 应为对象`);
  }
  if (platform === 'zhihu') {
    if (e.article_id !== null && e.article_id !== e.draft_id) errs.push('知乎文章与草稿 ID 应相同');
    if (e.phase === 'published' && !e.article_id) errs.push('知乎已发布条目需要文章 ID');
    if (e.url !== null) {
      try {
        if (parseZhihuId(e.url) !== (e.article_id ?? e.draft_id)) errs.push('知乎 URL 与记录的文章 ID 不匹配');
      } catch (err) {
        errs.push(err.message);
      }
    }
  }
  if (platform === 'wechat') {
    if (!WECHAT_PHASES.has(e.phase)) errs.push(`微信公众号 phase 非法: ${e.phase}（仅允许 selected/creating/drafted/published）`);
    if (e.draft_id !== null) {
      try {
        parseWechatAppMsgId(e.draft_id);
      } catch (err) {
        errs.push(err.message);
      }
    }
    if (e.article_id !== null) {
      try {
        parseWechatAppMsgId(e.article_id);
      } catch (err) {
        errs.push(`微信公众号 article_id 非法: ${e.article_id}`);
      }
    }
    if (e.phase === 'published' && (!e.article_id || !e.url)) {
      errs.push('微信公众号已发布条目需要 article_id 和 url');
    }
    if (e.url !== null) {
      if (typeof e.url === 'string' && /[?&]token=/i.test(e.url)) {
        errs.push('微信公众号 url 禁止包含会话 token=');
      } else if (typeof e.url !== 'string' || !WECHAT_PUBLIC_URL_RE.test(e.url)) {
        errs.push(`微信公众号 url 仅允许公开文章链接（https://mp.weixin.qq.com/s/...），收到: ${e.url}`);
      }
    }
  }
  if (platform === 'x') {
    if (!X_PHASES.has(e.phase)) errs.push(`X Articles phase 非法: ${e.phase}`);
    if (e.draft_id !== null) {
      try {
        parseXArticleId(e.draft_id);
      } catch (err) {
        errs.push(err.message);
      }
    }
    if (e.article_id !== null) {
      try {
        parseXArticleId(e.article_id);
      } catch (err) {
        errs.push(err.message);
      }
    }
    if (e.phase === 'published' && !e.article_id) errs.push('X Articles 已发布条目需要文章/帖子 ID');
    if (e.url !== null) {
      try {
        if (parseXArticleId(e.url) !== (e.article_id ?? e.draft_id)) errs.push('X Articles URL 与记录的 ID 不匹配');
      } catch (err) {
        errs.push(err.message);
      }
    }
  }
  if (platform === 'xhs') {
    if (!XHS_PHASES.has(e.phase)) errs.push(`小红书长文 phase 非法: ${e.phase}（仅允许 selected/creating/drafted/published）`);
    if (e.phase === 'drafted' && !e.draft_id) errs.push('小红书长文已暂存条目需要草稿 UUID（draft_id）');
    if (e.phase === 'published' && (!e.article_id || !e.url)) {
      errs.push('小红书长文已发布条目需要 article_id 和 url');
    }
    if (e.phase !== 'published') {
      if (e.article_id !== null) errs.push('小红书长文未发布条目 article_id 必须为 null');
      if (e.url !== null) errs.push('小红书长文未发布条目 url 必须为 null');
    }
    if (e.draft_id !== null) {
      try {
        parseXhsDraftUuid(e.draft_id);
      } catch (err) {
        errs.push(err.message);
      }
    }
    if (e.article_id !== null && !XHS_NOTE_ID_RE.test(e.article_id)) {
      errs.push(`小红书长文 article_id 非法（应为 24 位小写 hex）: ${e.article_id}`);
    }
    if (e.url !== null) {
      if (typeof e.url === 'string' && /[?&](?:token|xsec_token)=/i.test(e.url)) {
        errs.push('小红书长文 url 禁止包含会话 token/xsec_token');
      } else {
        const m = typeof e.url === 'string' ? XHS_PUBLIC_URL_RE.exec(e.url) : null;
        if (!m) {
          errs.push(`小红书长文 url 仅允许公开笔记链接（https://www.xiaohongshu.com/explore/<24hex>），收到: ${e.url}`);
        } else if (e.article_id && m[1] !== e.article_id) {
          errs.push(`小红书长文 url 与 article_id 不匹配: ${e.url}`);
        }
      }
    }
  }
  return errs;
}

// 联网：列本地状态，再凭 nonce 到远端草稿回读核对。不写任何远端或本地状态。
async function statusOnline(platform) {
  const items = await listEntries(stateDirectory(platform));
  if (!items.length) {
    console.log('状态文件为空：没有选入任何文章。');
    return 0;
  }
  console.log('本地状态:');
  for (const item of items) {
    if (!item.entry) {
      console.log(`  ✗ ${item.id}: 状态文件解析失败（${item.error.message}）`);
      continue;
    }
    const e = item.entry;
    if (platform === 'xhs') {
      console.log(`  ${e.id}  ${e.phase}  ${e.source}  ${e.url ?? e.draft_id ?? '-'}`);
    } else {
      console.log(`  ${e.id}  ${e.phase}  ${e.source}  ${e.url ?? '-'}`);
    }
  }

  if (platform === 'xhs') {
    console.log('注: 小红书长文草稿保存在本地 Chrome IndexedDB，status 仅展示本地台账（不启动 Chrome）。');
    return items.some(({ entry }) => !entry) ? 1 : 0;
  }

  if (platform === 'zhihu') {
    const known = items.filter(({ entry }) => entry?.article_id || entry?.draft_id);
    if (!known.length) return items.some(({ entry }) => !entry) ? 1 : 0;
    return withZhihuClient(async (client) => {
      let failures = items.filter(({ entry }) => !entry).length;
      for (const { entry } of known) {
        const id = entry.article_id ?? entry.draft_id;
        try {
          zhihuUrl(id);
          const current = await client.inspect(id);
          const drift = entry.remote_content_hash && current.fingerprint !== entry.remote_content_hash;
          console.log(`  ${entry.id}: ${current.published ? '正式文章' : '草稿'} ${current.url}${drift ? '，与已记录的远端版本不同' : ''}`);
        } catch (err) {
          failures++;
          console.error(`  ${entry.id}: 远端核对失败 ${err.message}`);
        }
      }
      return failures ? 1 : 0;
    });
  }

  if (platform === 'wechat') {
    const known = items.filter(({ entry }) => entry?.draft_id);
    if (!known.length) return items.some(({ entry }) => !entry) ? 1 : 0;
    return withWechatClient(async (client) => {
      await client.ensureLogin();
      let failures = items.filter(({ entry }) => !entry).length;
      for (const { entry } of known) {
        try {
          const id = parseWechatAppMsgId(entry.draft_id);
          const current = await client.inspectDraft(id);
          if (!current) {
            failures++;
            console.error(`  ${entry.id}: 远端草稿 ${id} 不存在（可能已删除或已发布）`);
            continue;
          }
          const drift = entry.remote_content_hash && current.fingerprint !== entry.remote_content_hash;
          console.log(`  ${entry.id}: 草稿 ${id}${drift ? '，与已记录的远端版本不同' : '，内容一致'}`);
        } catch (err) {
          failures++;
          console.error(`  ${entry.id}: 远端核对失败 ${err.message}`);
        }
      }
      return failures ? 1 : 0;
    });
  }

  if (platform === 'x') {
    const known = items.filter(({ entry }) => entry?.article_id || entry?.draft_id);
    if (!known.length) return items.some(({ entry }) => !entry) ? 1 : 0;
    return withXClient(async (client) => {
      await client.ensureLogin();
      let failures = items.filter(({ entry }) => !entry).length;
      for (const { entry } of known) {
        const id = entry.article_id ?? entry.draft_id;
        try {
          const current = await client.inspect(id);
          if (current?.missing) {
            failures++;
            console.error(`  ${entry.id}: 远端草稿 ${id} 不存在`);
            continue;
          }
          const drift = entry.remote_content_hash && current.fingerprint !== entry.remote_content_hash;
          console.log(`  ${entry.id}: ${current.published ? '正式文章' : '草稿'} ${current.url}${drift ? '，与已记录的远端版本不同' : '，内容一致'}`);
        } catch (err) {
          failures++;
          console.error(`  ${entry.id}: 远端核对失败 ${err.message}`);
        }
      }
      return failures ? 1 : 0;
    });
  }

  const wanted = new Map();
  for (const item of items) {
    if (item.entry?.nonce) wanted.set(item.entry.nonce, item.entry.id);
  }
  try {
    const client = createJuejinClient({ cwd: ROOT });
    const drafts = await client.listDrafts();
    const found = new Map();
    for (const draft of drafts) {
      if (wanted.size === 0) break;
      const detail = await client.getDraft(draft.id);
      if (!detail?.mark_content) continue;
      for (const [nonce, id] of wanted) {
        if (hasNonce(detail.mark_content, nonce)) {
          found.set(id, draft.id);
          wanted.delete(nonce);
        }
      }
    }
    console.log(`远端草稿核对: 共 ${drafts.length} 篇草稿`);
    for (const item of items) {
      if (!item.entry?.nonce) continue;
      const id = item.entry.id;
      console.log(`  ${id}: ${found.has(id) ? `远端草稿 ${found.get(id)}` : '远端无匹配草稿（可能已发布或尚未创建）'}`);
    }
  } catch (err) {
    console.error(`远端核对失败（需本地凭证）: ${err.message}`);
    return 1;
  }
  console.log('注: phase=published 的审核状态需到掘金网页核对，v1 不做文章回读。');
  return 0;
}

// 离线：CI 用。只读 Git / Hugo / 状态文件，不调任何网络。
async function statusCheck(platform, { dir = stateDirectory(platform), checkGit = true, listPages = hugoList } = {}) {
  const problems = [];
  const items = await listEntries(dir);
  let published;
  let drafts;
  try {
    published = new Map((await listPages('published')).map((p) => [p.path, p]));
    drafts = new Set((await listPages('drafts')).map((d) => d.path));
  } catch (err) {
    throw new CliError(`status --check 无法读取 Hugo 列表: ${err.message}（确认已安装 Hugo 且在仓库根目录可执行 hugo list published/drafts）`);
  }
  const sourceOwners = new Map();
  const articleOwners = new Map();

  for (const item of items) {
    const label = rel(item.file);
    if (!item.entry) {
      problems.push(`${label}: JSON 解析失败（${item.error.message}）`);
      continue;
    }
    const e = item.entry;
    for (const msg of validateSchema(e, platform)) problems.push(`${label}: schema 非法: ${msg}`);
    if (e.id !== item.id) problems.push(`${label}: entry.id=${e.id} 与文件名 ${item.id}.json 不符`);
    if (!ID_RE.test(item.id)) problems.push(`${label}: 文件名不是合法 ID: ${item.id}`);

    if (typeof e.source !== 'string') continue;
    const hit = published.get(e.source);
    if (!hit) {
      problems.push(drafts.has(e.source)
        ? `${label}: 已回退 draft: ${e.source}`
        : `${label}: 孤儿（source 不在已发布列表）: ${e.source}`);
    } else if (!isPublishedArticle(hit)) {
      problems.push(`${label}: source 指向 section: ${e.source}`);
    } else {
      // 设计 §8：转换报错是 status --check 的失败条件之一。
      // 离线不调 Hugo export：先确认源文件还在，再重跑缓存的 preview 产物
      // （.cache/<id>/article.md）的 transform。没有缓存产物时只做源文件存在性
      // 校验——CI 全新 checkout 无 .cache，不能凭空造转换结论。
      try {
        await stat(path.join(ROOT, e.source));
      } catch {
        problems.push(`${label}: 源文件不存在: ${e.source}`);
      }
      const cached = platform === 'juejin'
        ? await readFile(path.join(previewDir(platform, e.id), 'article.md'), 'utf8').catch(() => null)
        : null;
      if (cached) {
        try {
          transform(cached, { pagePermalink: hit.permalink });
        } catch (err) {
          problems.push(`${label}: 转换报错（重跑 preview 产物）: ${err.message}`);
        }
      }
    }
    if (!sourceOwners.has(e.source)) sourceOwners.set(e.source, []);
    sourceOwners.get(e.source).push(label);
    const remoteId = (platform === 'wechat' || platform === 'xhs') ? e.draft_id : (e.article_id ?? e.draft_id);
    if ((platform === 'zhihu' || platform === 'wechat' || platform === 'x' || platform === 'xhs') && remoteId) {
      if (articleOwners.has(remoteId)) {
        const name = platform === 'wechat'
          ? '微信公众号草稿'
          : platform === 'x'
            ? 'X Articles 草稿'
            : platform === 'xhs'
              ? '小红书长文草稿'
              : '知乎文章';
        problems.push(`${label}: ${name} ${remoteId} 已绑定至 ${articleOwners.get(remoteId)}`);
      } else {
        articleOwners.set(remoteId, label);
      }
    }
  }

  for (const [source, owners] of sourceOwners) {
    if (owners.length > 1) problems.push(`重复 source: ${source}（${owners.join(', ')}）`);
  }

  if (checkGit) {
    try {
      const { stdout } = await run('git', ['status', '--porcelain', '--', rel(dir)], { cwd: ROOT });
      if (stdout.trim()) problems.push(`state/${platform} 有未提交改动（防多机重复创建）:\n${stdout.trim()}`);
    } catch (err) {
      problems.push(`git status 检查失败: ${err.message}`);
    }
  }

  console.log(`status --check: ${platform} 检查 ${items.length} 个状态文件`);
  if (!problems.length) {
    console.log('✓ 全部通过');
    return 0;
  }
  for (const p of problems) console.error(`✗ ${p}`);
  console.error(`status --check 失败: ${problems.length} 项问题`);
  return 1;
}

// ---------------------------------------------------------------- dispatch

// 纯函数导出供单测：parseCsvLine 防 CSV 引号挤列、normalizePath 归一化路径、
// validateSchema 校验状态文件字段（含 hash 字段可为 string/null）。
export {
  parseCsvLine,
  normalizePath,
  validateSchema,
  previewDir,
  chromeProfileDir,
  xhsChromeProfileDir,
  wechatSourceHash,
  xhsSourceHash,
  statusCheck,
};

async function main(argv) {
  const [cmd, ...args] = argv;
  const options = parseCommandArgs(cmd, args);
  options.platform ??= 'juejin';
  switch (cmd) {
    case 'select': return selectCommand(options);
    case 'preview': return previewCommand(options);
    case 'draft': return draftCommand(options);
    case 'publish': return publishCommand(options);
    case 'adopt': return adoptCommand(options);
    case 'status': return options.flags.includes('--check') ? statusCheck(options.platform) : statusOnline(options.platform);
    default:
      throw new CliError('用法: syndicate <select|preview|draft|publish|adopt|status> [path] [--platform juejin|zhihu|wechat|x|xhs]');
  }
}

// 只在作为 CLI 直接执行时分发；被单测 import 时不跑命令。
const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    if (err instanceof CliError) console.error(`✗ ${err.message}`);
    else console.error(err.stack ?? String(err));
    process.exitCode = 1;
  }
}
