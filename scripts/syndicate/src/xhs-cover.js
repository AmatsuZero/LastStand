// 小红书长文封面图流水线（1080×1800, 9:15，匹配「封面裁剪」固定比例）。
// 优先级：coverPath（直出裁切无文字叠加）> coverBgPath（叠加标题/副标题）> mflux 背景（带缓存）> SVG 渐变兜底。

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { WECHAT_COVER_PROVIDERS, WECHAT_DEFAULT_AUTHOR } from './args.js';
import { renderCoverOverlayToPng } from './chrome-cdp.js';
import {
  THEME_RULES,
  GRADIENT_PALETTES,
  appendNoTextConstraint,
  deriveCoverSeed,
  readImageAsDataUrl,
  detectMime,
  isPngBuffer,
  readCachedBg,
  MFLUX_MODEL,
} from './wechat-cover.js';

const defaultRun = promisify(execFile);

export const XHS_COVER_WIDTH = 1080;
export const XHS_COVER_HEIGHT = 1800;
export const XHS_COVER_RENDER_VERSION = '3';
export const XHS_MFLUX_BG_WIDTH = 768;
export const XHS_MFLUX_BG_HEIGHT = 1280;

const MFLUX_STEPS = 8;
const BG_FILENAME = 'cover-bg.png';
const BG_TMP_FILENAME = 'cover-bg.tmp.png';
const BG_META_FILENAME = 'cover-bg.json';
const COVER_FILENAME = 'cover.png';

const HTML_ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPE[ch]);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export function buildXhsCoverPrompt({ title = '', digest = '', tags = [], categories = [], customPrompt } = {}) {
  const custom = typeof customPrompt === 'string' ? customPrompt.trim() : '';
  if (custom) {
    return appendNoTextConstraint(custom);
  }

  const corpus = [
    title,
    digest,
    ...(Array.isArray(tags) ? tags : []),
    ...(Array.isArray(categories) ? categories : []),
  ].filter(Boolean).join(' ');

  const matchedVisuals = [];
  for (const rule of THEME_RULES) {
    if (rule.pattern.test(corpus)) {
      matchedVisuals.push(rule.visual);
      break;
    }
  }

  const scene = matchedVisuals.length > 0
    ? matchedVisuals.join(', ')
    : 'abstract dark slate geometric planes, soft translucent glass layers, subtle cobalt and cyan rim lighting';

  const base = `vertical 9:15 editorial technology illustration backdrop, ${scene}, deep slate navy palette, generous calm negative space at the upper half for title balance, shallow depth of field, high contrast subtle lighting`;
  return appendNoTextConstraint(base);
}

function createRng(seed) {
  let state = (Number(seed) >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildXhsGradientCoverSvg({ title: _title = '', category: _category = '', seed = 0 } = {}) {
  const rng = createRng(seed);
  const palette = GRADIENT_PALETTES[Math.floor(rng() * GRADIENT_PALETTES.length)];
  const angleX = Math.round(60 + rng() * 40);
  const angleY = Math.round(70 + rng() * 30);

  // 视觉锚点集中在下半区，为上半区标题留出沉稳负空间。
  const orb1X = Math.round(620 + rng() * 340);
  const orb1Y = Math.round(980 + rng() * 440);
  const orb1R = Math.round(300 + rng() * 140);

  const orb2X = Math.round(140 + rng() * 360);
  const orb2Y = Math.round(1260 + rng() * 360);
  const orb2R = Math.round(240 + rng() * 130);

  const rings = [];
  const ringCx = Math.round(520 + rng() * 340);
  const ringCy = Math.round(1120 + rng() * 380);
  for (let i = 0; i < 4; i++) {
    const r = Math.round(110 + i * (72 + rng() * 20));
    const opacity = (0.16 - i * 0.03).toFixed(2);
    rings.push(`<circle cx="${ringCx}" cy="${ringCy}" r="${r}" fill="none" stroke="${palette.line}" stroke-width="1.4" stroke-opacity="${opacity}"/>`);
  }

  const bars = [];
  for (let i = 0; i < 6; i++) {
    const x = Math.round(140 + i * 165 + rng() * 36);
    const y = Math.round(680 + rng() * 340);
    const h = Math.round(240 + rng() * 420);
    const op = (0.04 + rng() * 0.07).toFixed(2);
    bars.push(`<rect x="${x}" y="${y}" width="2" height="${h}" rx="1" fill="${palette.line}" fill-opacity="${op}"/>`);
  }

  const nodes = [];
  for (let i = 0; i < 7; i++) {
    const cx = Math.round(120 + rng() * 840);
    const cy = Math.round(720 + rng() * 600);
    const r = (2.5 + rng() * 4.5).toFixed(1);
    const op = (0.28 + rng() * 0.42).toFixed(2);
    nodes.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${palette.accent2}" fill-opacity="${op}"/>`);
  }

  const gridLines = [];
  for (let x = 90; x < XHS_COVER_WIDTH; x += 90) {
    gridLines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${XHS_COVER_HEIGHT}" stroke="#ffffff" stroke-opacity="0.035" stroke-width="1"/>`);
  }
  for (let y = 90; y < XHS_COVER_HEIGHT; y += 90) {
    gridLines.push(`<line x1="0" y1="${y}" x2="${XHS_COVER_WIDTH}" y2="${y}" stroke="#ffffff" stroke-opacity="0.035" stroke-width="1"/>`);
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${XHS_COVER_WIDTH}" height="${XHS_COVER_HEIGHT}" viewBox="0 0 ${XHS_COVER_WIDTH} ${XHS_COVER_HEIGHT}">`,
    '<defs>',
    `<linearGradient id="bg" x1="0%" y1="0%" x2="${angleX}%" y2="${angleY}%">`,
    `<stop offset="0%" stop-color="${palette.bg0}"/>`,
    `<stop offset="100%" stop-color="${palette.bg1}"/>`,
    '</linearGradient>',
    '<radialGradient id="orb1" cx="50%" cy="50%" r="50%">',
    `<stop offset="0%" stop-color="${palette.accent1}" stop-opacity="0.52"/>`,
    `<stop offset="100%" stop-color="${palette.accent1}" stop-opacity="0"/>`,
    '</radialGradient>',
    '<radialGradient id="orb2" cx="50%" cy="50%" r="50%">',
    `<stop offset="0%" stop-color="${palette.accent2}" stop-opacity="0.34"/>`,
    `<stop offset="100%" stop-color="${palette.accent2}" stop-opacity="0"/>`,
    '</radialGradient>',
    '</defs>',
    `<rect width="${XHS_COVER_WIDTH}" height="${XHS_COVER_HEIGHT}" fill="url(#bg)"/>`,
    ...gridLines,
    `<circle cx="${orb1X}" cy="${orb1Y}" r="${orb1R}" fill="url(#orb1)"/>`,
    `<circle cx="${orb2X}" cy="${orb2Y}" r="${orb2R}" fill="url(#orb2)"/>`,
    ...rings,
    ...bars,
    ...nodes,
    '</svg>',
  ].join('');
}

function titleVisualLength(title) {
  let width = 0;
  for (const ch of String(title ?? '').trim()) {
    width += ch.charCodeAt(0) > 0x7f ? 1 : 0.55;
  }
  return width;
}

function titleSizeClass(title) {
  const len = titleVisualLength(title);
  if (len <= 16) return 'title-short';
  if (len <= 32) return 'title-medium';
  return 'title-long';
}

const sanitizeXhsCoverCategory = (value) => String(value ?? '')
  .trim()
  .replace(/绿联工作笔记/g, '工程笔记')
  .replace(/绿联/g, '工程');

export function buildXhsCoverOverlayHtml({
  title = '',
  subtitle = '',
  category = '',
  brand = WECHAT_DEFAULT_AUTHOR,
  bgDataUrl = '',
} = {}) {
  const cleanTitle = String(title ?? '').trim();
  const cleanSubtitle = String(subtitle ?? '').trim();
  const cleanCategory = sanitizeXhsCoverCategory(category);
  const cleanBrand = String(brand ?? WECHAT_DEFAULT_AUTHOR).trim() || WECHAT_DEFAULT_AUTHOR;
  const sizeClass = titleSizeClass(cleanTitle);

  const categoryHtml = cleanCategory
    ? `<div class="category">${escapeHtml(cleanCategory)}</div>`
    : '';
  const subtitleHtml = cleanSubtitle
    ? `<div class="subtitle">${escapeHtml(cleanSubtitle)}</div>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${XHS_COVER_WIDTH}px;
    height: ${XHS_COVER_HEIGHT}px;
    overflow: hidden;
    background: #0b1120;
    font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif;
  }
  .canvas {
    position: relative;
    width: ${XHS_COVER_WIDTH}px;
    height: ${XHS_COVER_HEIGHT}px;
    overflow: hidden;
  }
  .bg {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .scrim {
    position: absolute;
    inset: 0;
    background: linear-gradient(180deg,
      rgba(7, 11, 23, 0.86) 0%,
      rgba(11, 17, 32, 0.62) 42%,
      rgba(11, 17, 32, 0.24) 70%,
      rgba(7, 11, 23, 0.78) 100%);
  }
  .accent-bar {
    position: absolute;
    left: 0;
    right: 0;
    top: 0;
    height: 8px;
    background: linear-gradient(90deg, #38bdf8 0%, #2563eb 100%);
  }
  .content {
    position: relative;
    z-index: 2;
    height: 100%;
    padding: 260px 96px 260px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .top {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 36px;
  }
  .category {
    display: inline-flex;
    align-items: center;
    padding: 10px 26px;
    border-radius: 999px;
    background: rgba(37, 99, 235, 0.28);
    border: 1px solid rgba(96, 165, 250, 0.55);
    color: #dbeafe;
    font-size: 26px;
    font-weight: 600;
    letter-spacing: 0.05em;
    line-height: 1.25;
  }
  .title {
    color: #f8fafc;
    font-weight: 700;
    letter-spacing: 0.01em;
    text-shadow: 0 6px 28px rgba(0, 0, 0, 0.45);
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 4;
    overflow: hidden;
    word-break: break-word;
  }
  .title-short {
    font-size: 84px;
    line-height: 1.24;
  }
  .title-medium {
    font-size: 68px;
    line-height: 1.28;
  }
  .title-long {
    font-size: 54px;
    line-height: 1.32;
  }
  .bottom {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 28px;
  }
  .subtitle {
    color: rgba(226, 232, 240, 0.94);
    font-size: 34px;
    font-weight: 500;
    line-height: 1.42;
    text-shadow: 0 3px 16px rgba(0, 0, 0, 0.45);
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow: hidden;
    word-break: break-word;
  }
  .footer {
    display: flex;
    align-items: center;
    gap: 16px;
    color: rgba(226, 232, 240, 0.92);
    font-size: 28px;
    font-weight: 500;
    letter-spacing: 0.06em;
  }
  .brand-dot {
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: #38bdf8;
    box-shadow: 0 0 14px rgba(56, 189, 248, 0.8);
  }
</style>
</head>
<body>
  <div class="canvas">
    <img class="bg" src="${escapeHtml(bgDataUrl)}" alt="" />
    <div class="scrim"></div>
    <div class="accent-bar"></div>
    <div class="content">
      <div class="top">
        ${categoryHtml}
        <div class="title ${sizeClass}">${escapeHtml(cleanTitle)}</div>
      </div>
      <div class="bottom">
        ${subtitleHtml}
        <div class="footer">
          <span class="brand-dot"></span>
          <span class="brand">${escapeHtml(cleanBrand)}</span>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

function buildXhsFitCoverHtml(bgDataUrl) {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${XHS_COVER_WIDTH}px;
    height: ${XHS_COVER_HEIGHT}px;
    overflow: hidden;
    background: #0b1120;
  }
  img {
    width: ${XHS_COVER_WIDTH}px;
    height: ${XHS_COVER_HEIGHT}px;
    object-fit: cover;
    display: block;
  }
</style>
</head>
<body><img src="${escapeHtml(bgDataUrl)}" alt="" /></body>
</html>`;
}

function validateProvider(provider) {
  if (!WECHAT_COVER_PROVIDERS.includes(provider)) {
    throw new Error(`不支持的 cover-provider: ${provider}（可选：${WECHAT_COVER_PROVIDERS.join(', ')}）`);
  }
}

export async function generateXhsCover({
  outDir,
  source = '',
  title = '',
  subtitle = '',
  digest = '',
  tags = [],
  categories = [],
  coverPath,
  coverBgPath,
  coverPrompt,
  provider = 'auto',
  regenCover = false,
  root,
  run = defaultRun,
  renderOverlay = renderCoverOverlayToPng,
} = {}) {
  validateProvider(provider);
  await mkdir(outDir, { recursive: true });

  const coverFile = path.join(outDir, COVER_FILENAME);
  const category = Array.isArray(categories) && categories.length > 0
    ? sanitizeXhsCoverCategory(categories[0])
    : '';
  const renderOpts = { width: XHS_COVER_WIDTH, height: XHS_COVER_HEIGHT, scale: 1 };

  // 1. 直出自定义封面：等比铺满 1080×1800，不叠加文字层。
  if (coverPath) {
    const bgDataUrl = await readImageAsDataUrl(coverPath);
    const html = buildXhsFitCoverHtml(bgDataUrl);
    const coverPng = await renderOverlay(html, undefined, renderOpts);
    await writeFile(coverFile, coverPng);
    return {
      coverPng,
      coverFile,
      bgFile: null,
      resolvedProvider: 'custom',
      prompt: null,
      seed: null,
      warning: null,
    };
  }

  // 2. 自定义背景图：叠加标题、副标题、分类标签与品牌徽标。
  if (coverBgPath) {
    const bgDataUrl = await readImageAsDataUrl(coverBgPath);
    const html = buildXhsCoverOverlayHtml({ title, subtitle, category, bgDataUrl });
    const coverPng = await renderOverlay(html, undefined, renderOpts);
    await writeFile(coverFile, coverPng);
    return {
      coverPng,
      coverFile,
      bgFile: coverBgPath,
      resolvedProvider: 'cover-bg',
      prompt: null,
      seed: null,
      warning: null,
    };
  }

  const prompt = buildXhsCoverPrompt({ title, digest, tags, categories, customPrompt: coverPrompt });
  const seed = deriveCoverSeed(source, prompt);

  const renderGradientFallback = async (warning = null) => {
    const svg = buildXhsGradientCoverSvg({ title, category, seed });
    const bgDataUrl = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
    const html = buildXhsCoverOverlayHtml({ title, subtitle, category, bgDataUrl });
    const coverPng = await renderOverlay(html, undefined, renderOpts);
    await writeFile(coverFile, coverPng);
    return {
      coverPng,
      coverFile,
      bgFile: null,
      resolvedProvider: 'gradient',
      prompt,
      seed,
      warning,
    };
  };

  // 3. 显式指定 SVG 渐变兜底。
  if (provider === 'gradient') {
    return renderGradientFallback(null);
  }

  // 4. mflux 生成 9:15 背景（auto 或 mflux），带 SHA-256 缓存。
  const model = process.env.SYNDICATE_MFLUX_MODEL || MFLUX_MODEL;
  const quantize = process.env.SYNDICATE_MFLUX_QUANTIZE || '4';
  const bgFile = path.join(outDir, BG_FILENAME);
  const metaFile = path.join(outDir, BG_META_FILENAME);
  const cacheKey = sha256(`${prompt}${model}${XHS_MFLUX_BG_WIDTH}${XHS_MFLUX_BG_HEIGHT}${seed}${quantize}${XHS_COVER_RENDER_VERSION}`);

  let bgBuf = null;
  if (!regenCover) {
    bgBuf = await readCachedBg(bgFile, metaFile, cacheKey);
  }

  if (!bgBuf) {
    const tmpBgFile = path.join(outDir, BG_TMP_FILENAME);
    try {
      if (!root) {
        throw new Error('调用 mflux 需要指定仓库根目录 root');
      }
      await rm(tmpBgFile, { force: true });
      const uvRunPath = path.join(root, 'scripts/uv-run.sh');
      const args = [
        '--group', 'wechat-cover',
        'mflux-generate-z-image-turbo',
        '--model', model,
        '--prompt', prompt,
        '--width', String(XHS_MFLUX_BG_WIDTH),
        '--height', String(XHS_MFLUX_BG_HEIGHT),
        '--steps', String(MFLUX_STEPS),
        '--seed', String(seed),
        '--quantize', quantize,
        '--output', tmpBgFile,
      ];
      await run(uvRunPath, args, { cwd: root, maxBuffer: 16 * 1024 * 1024 });
      const generated = await readFile(tmpBgFile);
      if (generated.length === 0) {
        throw new Error(`mflux 输出的封面背景为空：${tmpBgFile}`);
      }
      if (!isPngBuffer(generated)) {
        throw new Error(`mflux 输出的封面背景不是有效 PNG：${tmpBgFile}`);
      }
      await rename(tmpBgFile, bgFile);
      await writeFile(metaFile, JSON.stringify({ key: cacheKey, file: BG_FILENAME }, null, 2), 'utf8');
      bgBuf = generated;
    } catch (err) {
      await rm(tmpBgFile, { force: true }).catch(() => {});
      const reason = err instanceof Error ? err.message : String(err);
      if (provider === 'mflux') {
        throw new Error(`mflux 封面背景生成失败：${reason}`, { cause: err });
      }
      return renderGradientFallback(`mflux 封面背景不可用，已回退到 SVG 渐变封面：${reason}`);
    }
  }

  const mime = detectMime(bgFile, bgBuf);
  const bgDataUrl = `data:${mime};base64,${bgBuf.toString('base64')}`;
  const html = buildXhsCoverOverlayHtml({ title, subtitle, category, bgDataUrl });
  const coverPng = await renderOverlay(html, undefined, renderOpts);
  await writeFile(coverFile, coverPng);
  return {
    coverPng,
    coverFile,
    bgFile,
    resolvedProvider: 'mflux',
    prompt,
    seed,
    warning: null,
  };
}
