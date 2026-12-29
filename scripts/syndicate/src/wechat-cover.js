// 微信公众号封面图流水线（900×383, 2.35:1）。
// 优先级：coverPath（直出裁切无文字叠加）> coverBgPath（叠加标题）> mflux 背景（带缓存）> SVG 渐变兜底。

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { WECHAT_COVER_PROVIDERS, WECHAT_DEFAULT_AUTHOR } from './args.js';
import { renderCoverOverlayToPng } from './chrome-cdp.js';

const defaultRun = promisify(execFile);

export const COVER_WIDTH = 900;
export const COVER_HEIGHT = 383;
export const COVER_RENDER_VERSION = '1';
export const MFLUX_MODEL = process.env.SYNDICATE_MFLUX_MODEL || 'z-image-turbo';

const MFLUX_BG_WIDTH = 1056;
const MFLUX_BG_HEIGHT = 448;
const MFLUX_STEPS = 8;
const BG_FILENAME = 'cover-bg.png';
const BG_TMP_FILENAME = 'cover-bg.tmp.png';
const BG_META_FILENAME = 'cover-bg.json';
const COVER_FILENAME = 'cover.png';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const NO_TEXT_CONSTRAINT = 'no text, no letters, no watermark, no logo, clean minimal editorial tech atmosphere';

const MIME_BY_EXT = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.svg', 'image/svg+xml'],
]);

const HTML_ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPE[ch]);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export const THEME_RULES = [
  {
    pattern: /球场|网球|tennis/i,
    visual: 'stylized isometric 3D tennis court diorama floating in dark matte slate space, crisp glowing white court lines, sleek miniature net, translucent emerald and cobalt surface, soft volumetric rim lighting',
  },
  {
    pattern: /3d|cocos|unity|unreal|metal|opengl|shader|mesh|游戏引擎/i,
    visual: 'stylized isometric 3D architectural geometry floating in dark matte slate space, subtle luminous wireframe grid lines, soft emerald and sky blue volumetric rim lighting',
  },
  {
    pattern: /electron|obs|trtc|rtmp|webrtc|stream|broadcast|直播|推流|开播|音视频|连麦|弹幕/i,
    visual: 'minimalist modern broadcast control studio atmosphere, sleek dark translucent glass monitor planes, glowing audio wave arcs, sapphire and warm cyan rim lighting',
  },
  {
    pattern: /ios|swift|xcode|apple|objective-c|cocoapods|spm|swiftui|uikit|内存|崩溃|app store/i,
    visual: 'sleek frosted glass mobile architecture planes, precision titanium curves, soft cobalt and ice blue rim lighting',
  },
  {
    pattern: /android|gradle|kotlin|apk|jetpack/i,
    visual: 'layered emerald and slate translucent modules, modular hexagonal lattice, subtle ambient light',
  },
  {
    pattern: /ci\/cd|gitlab|jenkins|docker|kubernetes|k8s|pipeline|deploy|build|构建|部署|运维|流水线|缓存/i,
    visual: 'abstract precision industrial assembly tracks, geometric conduits, calm cyan and indigo illumination',
  },
  {
    pattern: /git|lfs|branch|commit|merge|rebase|repo/i,
    visual: 'interlocking translucent ribbon pathways converging in dark slate space, balanced minimal depth',
  },
  {
    pattern: /ai|llm|agent|model|ml|gpu|mflux|prompt|智能|模型|大模型/i,
    visual: 'luminous neural light filaments woven through dark matte glass, soft violet and electric blue gradients',
  },
  {
    pattern: /security|sast|sca|sbom|semgrep|crypto|auth|token|安全|漏洞|签名|证书|权限/i,
    visual: 'crystalline layered shield prisms, dark obsidian backdrop, sharp teal rim reflections',
  },
  {
    pattern: /network|http|proxy|cdn|dns|tls|ssl|socket|网络|抓包|代理|接口/i,
    visual: 'minimalist glowing fiber-optic arcs spanning dark horizon planes, clean atmospheric perspective',
  },
  {
    pattern: /debug|crash|trace|profile|perf|leak|调试|排查|踩坑|复盘|故障|性能/i,
    visual: 'optical magnifying glass refraction over calm precision grid lines, warm amber accent on deep navy',
  },
  {
    pattern: /web|html|css|js|javascript|node|frontend|svg|canvas|chrome|browser|前端|渲染|排版/i,
    visual: 'clean layered paper-like translucent cards floating in isometric space, soft blue and teal light',
  },
];

export const GRADIENT_PALETTES = [
  { bg0: '#0b1120', bg1: '#172554', accent1: '#2563eb', accent2: '#06b6d4', line: '#60a5fa' },
  { bg0: '#0c1220', bg1: '#1e1b4b', accent1: '#4f46e5', accent2: '#38bdf8', line: '#818cf8' },
  { bg0: '#09151d', bg1: '#134e4a', accent1: '#0d9488', accent2: '#38bdf8', line: '#2dd4bf' },
  { bg0: '#111827', bg1: '#1e293b', accent1: '#3b82f6', accent2: '#8b5cf6', line: '#93c5fd' },
  { bg0: '#0f172a', bg1: '#312e81', accent1: '#0ea5e9', accent2: '#6366f1', line: '#7dd3fc' },
];

export function appendNoTextConstraint(base) {
  const trimmed = String(base ?? '').trim().replace(/[,\s]+$/, '');
  if (!trimmed) return NO_TEXT_CONSTRAINT;
  if (trimmed.includes(NO_TEXT_CONSTRAINT)) return trimmed;
  return `${trimmed}, ${NO_TEXT_CONSTRAINT}`;
}

export function buildCoverPrompt({ title = '', digest = '', tags = [], categories = [], customPrompt } = {}) {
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

  const base = `wide cinematic editorial technology illustration backdrop, ${scene}, deep slate navy palette, generous calm negative space on the left for layout balance, shallow depth of field, high contrast subtle lighting`;
  return appendNoTextConstraint(base);
}

export function deriveCoverSeed(source = '', prompt = '') {
  const digest = createHash('sha256')
    .update(`${String(source ?? '')}\n${String(prompt ?? '')}`)
    .digest();
  return digest.readUInt32BE(0) & 0x7fffffff;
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

export function buildGradientCoverSvg({ seed = 0 } = {}) {
  const rng = createRng(seed);
  const palette = GRADIENT_PALETTES[Math.floor(rng() * GRADIENT_PALETTES.length)];
  const angleX = Math.round(60 + rng() * 40);
  const angleY = Math.round(70 + rng() * 30);

  const orb1X = Math.round(620 + rng() * 230);
  const orb1Y = Math.round(60 + rng() * 160);
  const orb1R = Math.round(170 + rng() * 90);

  const orb2X = Math.round(480 + rng() * 260);
  const orb2Y = Math.round(230 + rng() * 140);
  const orb2R = Math.round(140 + rng() * 80);

  const rings = [];
  const ringCx = Math.round(680 + rng() * 160);
  const ringCy = Math.round(150 + rng() * 120);
  for (let i = 0; i < 4; i++) {
    const r = Math.round(70 + i * (48 + rng() * 14));
    const opacity = (0.16 - i * 0.03).toFixed(2);
    rings.push(`<circle cx="${ringCx}" cy="${ringCy}" r="${r}" fill="none" stroke="${palette.line}" stroke-width="1.2" stroke-opacity="${opacity}"/>`);
  }

  const bars = [];
  for (let i = 0; i < 6; i++) {
    const x = Math.round(520 + i * 62 + rng() * 18);
    const y = Math.round(rng() * 180);
    const h = Math.round(120 + rng() * 220);
    const op = (0.04 + rng() * 0.07).toFixed(2);
    bars.push(`<rect x="${x}" y="${y}" width="2" height="${h}" rx="1" fill="${palette.line}" fill-opacity="${op}"/>`);
  }

  const nodes = [];
  for (let i = 0; i < 5; i++) {
    const cx = Math.round(540 + rng() * 330);
    const cy = Math.round(40 + rng() * 300);
    const r = (2 + rng() * 3.5).toFixed(1);
    const op = (0.28 + rng() * 0.4).toFixed(2);
    nodes.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${palette.accent2}" fill-opacity="${op}"/>`);
  }

  const gridLines = [];
  for (let x = 60; x < COVER_WIDTH; x += 60) {
    gridLines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${COVER_HEIGHT}" stroke="#ffffff" stroke-opacity="0.035" stroke-width="1"/>`);
  }
  for (let y = 60; y < COVER_HEIGHT; y += 60) {
    gridLines.push(`<line x1="0" y1="${y}" x2="${COVER_WIDTH}" y2="${y}" stroke="#ffffff" stroke-opacity="0.035" stroke-width="1"/>`);
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${COVER_WIDTH}" height="${COVER_HEIGHT}" viewBox="0 0 ${COVER_WIDTH} ${COVER_HEIGHT}">`,
    '<defs>',
    `<linearGradient id="bg" x1="0%" y1="0%" x2="${angleX}%" y2="${angleY}%">`,
    `<stop offset="0%" stop-color="${palette.bg0}"/>`,
    `<stop offset="100%" stop-color="${palette.bg1}"/>`,
    '</linearGradient>',
    `<radialGradient id="orb1" cx="50%" cy="50%" r="50%">`,
    `<stop offset="0%" stop-color="${palette.accent1}" stop-opacity="0.52"/>`,
    `<stop offset="100%" stop-color="${palette.accent1}" stop-opacity="0"/>`,
    '</radialGradient>',
    `<radialGradient id="orb2" cx="50%" cy="50%" r="50%">`,
    `<stop offset="0%" stop-color="${palette.accent2}" stop-opacity="0.34"/>`,
    `<stop offset="100%" stop-color="${palette.accent2}" stop-opacity="0"/>`,
    '</radialGradient>',
    '</defs>',
    `<rect width="${COVER_WIDTH}" height="${COVER_HEIGHT}" fill="url(#bg)"/>`,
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

export function buildCoverOverlayHtml({
  title = '',
  category = '',
  brand = WECHAT_DEFAULT_AUTHOR,
  bgDataUrl = '',
} = {}) {
  const cleanTitle = String(title ?? '').trim();
  const cleanCategory = String(category ?? '').trim();
  const cleanBrand = String(brand ?? WECHAT_DEFAULT_AUTHOR).trim() || WECHAT_DEFAULT_AUTHOR;
  const sizeClass = titleSizeClass(cleanTitle);

  const categoryHtml = cleanCategory
    ? `<div class="category">${escapeHtml(cleanCategory)}</div>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${COVER_WIDTH}px;
    height: ${COVER_HEIGHT}px;
    overflow: hidden;
    background: #0b1120;
    font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, sans-serif;
  }
  .canvas {
    position: relative;
    width: ${COVER_WIDTH}px;
    height: ${COVER_HEIGHT}px;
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
    background: linear-gradient(95deg, rgba(7, 11, 23, 0.84) 0%, rgba(11, 17, 32, 0.56) 52%, rgba(11, 17, 32, 0.18) 100%),
                linear-gradient(180deg, rgba(7, 11, 23, 0.10) 0%, rgba(7, 11, 23, 0.32) 100%);
  }
  .accent-bar {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 6px;
    background: linear-gradient(180deg, #38bdf8 0%, #2563eb 100%);
  }
  .content {
    position: relative;
    z-index: 2;
    height: 100%;
    padding: 40px 64px 36px 56px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .top {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 18px;
    max-width: 720px;
  }
  .category {
    display: inline-flex;
    align-items: center;
    padding: 5px 14px;
    border-radius: 999px;
    background: rgba(37, 99, 235, 0.28);
    border: 1px solid rgba(96, 165, 250, 0.55);
    color: #dbeafe;
    font-size: 14px;
    font-weight: 600;
    letter-spacing: 0.04em;
    line-height: 1.2;
  }
  .title {
    color: #f8fafc;
    font-weight: 700;
    letter-spacing: 0.01em;
    text-shadow: 0 4px 20px rgba(0, 0, 0, 0.38);
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    overflow: hidden;
    word-break: break-word;
  }
  .title-short {
    font-size: 46px;
    line-height: 1.26;
  }
  .title-medium {
    font-size: 38px;
    line-height: 1.3;
  }
  .title-long {
    font-size: 30px;
    line-height: 1.34;
  }
  .footer {
    display: flex;
    align-items: center;
    gap: 10px;
    color: rgba(226, 232, 240, 0.9);
    font-size: 15px;
    font-weight: 500;
    letter-spacing: 0.06em;
  }
  .brand-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #38bdf8;
    box-shadow: 0 0 10px rgba(56, 189, 248, 0.75);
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
      <div class="footer">
        <span class="brand-dot"></span>
        <span class="brand">${escapeHtml(cleanBrand)}</span>
      </div>
    </div>
  </div>
</body>
</html>`;
}

function buildFitCoverHtml(bgDataUrl) {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${COVER_WIDTH}px;
    height: ${COVER_HEIGHT}px;
    overflow: hidden;
    background: #0b1120;
  }
  img {
    width: ${COVER_WIDTH}px;
    height: ${COVER_HEIGHT}px;
    object-fit: cover;
    display: block;
  }
</style>
</head>
<body><img src="${escapeHtml(bgDataUrl)}" alt="" /></body>
</html>`;
}

export function isPngBuffer(buf) {
  return Buffer.isBuffer(buf)
    && buf.length >= PNG_SIGNATURE.length
    && buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

export function detectMime(filePath, buf) {
  const ext = path.extname(String(filePath)).toLowerCase();
  if (MIME_BY_EXT.has(ext)) return MIME_BY_EXT.get(ext);
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  throw new Error(`不支持的封面图片格式：${filePath}`);
}

export async function readImageAsDataUrl(filePath) {
  const buf = await readFile(filePath);
  if (buf.length === 0) {
    throw new Error(`封面图片为空：${filePath}`);
  }
  const mime = detectMime(filePath, buf);
  return `data:${mime};base64,${buf.toString('base64')}`;
}

export async function readCachedBg(bgFile, metaFile, expectedKey) {
  let meta;
  try {
    meta = JSON.parse(await readFile(metaFile, 'utf8'));
  } catch {
    return null;
  }
  if (!meta || meta.key !== expectedKey || meta.file !== BG_FILENAME) {
    return null;
  }
  try {
    const buf = await readFile(bgFile);
    return isPngBuffer(buf) ? buf : null;
  } catch {
    return null;
  }
}

function validateProvider(provider) {
  if (!WECHAT_COVER_PROVIDERS.includes(provider)) {
    throw new Error(`不支持的 cover-provider: ${provider}（可选：${WECHAT_COVER_PROVIDERS.join(', ')}）`);
  }
}

export async function generateWechatCover({
  outDir,
  source = '',
  title = '',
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
  const category = Array.isArray(categories) && categories.length > 0 ? String(categories[0] ?? '') : '';
  const renderOpts = { width: COVER_WIDTH, height: COVER_HEIGHT, scale: 1 };

  // 1. 直出自定义封面：等比铺满 900×383，不叠加标题层。
  if (coverPath) {
    const bgDataUrl = await readImageAsDataUrl(coverPath);
    const html = buildFitCoverHtml(bgDataUrl);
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

  // 2. 自定义背景图：直接叠加标题、分类标签与品牌徽标。
  if (coverBgPath) {
    const bgDataUrl = await readImageAsDataUrl(coverBgPath);
    const html = buildCoverOverlayHtml({ title, category, bgDataUrl });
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

  const prompt = buildCoverPrompt({ title, digest, tags, categories, customPrompt: coverPrompt });
  const seed = deriveCoverSeed(source, prompt);

  const renderGradientFallback = async (warning = null) => {
    const svg = buildGradientCoverSvg({ title, category, seed });
    const bgDataUrl = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
    const html = buildCoverOverlayHtml({ title, category, bgDataUrl });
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

  // 4. mflux 生成背景（auto 或 mflux），带 SHA-256 缓存。
  const model = process.env.SYNDICATE_MFLUX_MODEL || MFLUX_MODEL;
  const quantize = process.env.SYNDICATE_MFLUX_QUANTIZE || '4';
  const bgFile = path.join(outDir, BG_FILENAME);
  const metaFile = path.join(outDir, BG_META_FILENAME);
  const cacheKey = sha256(`${prompt}${model}${MFLUX_BG_WIDTH}${MFLUX_BG_HEIGHT}${seed}${quantize}${COVER_RENDER_VERSION}`);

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
        '--width', String(MFLUX_BG_WIDTH),
        '--height', String(MFLUX_BG_HEIGHT),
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
  const html = buildCoverOverlayHtml({ title, category, bgDataUrl });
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
