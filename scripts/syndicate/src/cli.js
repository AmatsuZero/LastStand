import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { exportArticles } from './export.js';
import { transform, sanitizeCorporate } from './transform.js';
import { createEntry, listEntries, makeId, saveEntry } from './manifest.js';
import { createJuejinClient, hasNonce, publishEntry } from './publish.js';
import { CliError, overridesFromFlags, parseCommandArgs, validateOverrides } from './args.js';

const run = promisify(execFile);

// 路径从模块位置推导：npm script 的 cwd 是 scripts/syndicate，hugo/状态文件却要落在仓库根。
const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_DIR = path.dirname(SRC_DIR);
const ROOT = path.resolve(TOOL_DIR, '../..');
const STATE_DIR = path.join(TOOL_DIR, 'state/juejin');
const CACHE_DIR = path.join(ROOT, '.cache/syndicate');
const HUGO_OUT = path.join(CACHE_DIR, 'hugo-out');
// ugreen-notes 曾因含公司语境被硬性排除；现改为「脱敏后可外发」，由 renderArticle
// 对来自该目录的文章施加 sanitizeCorporate。仍保留 _index.md 排除（section 非文章）。
const SANITIZE_PREFIX = 'content/posts/ugreen-notes/';

const ID_RE = /^synd-[0-9a-f]{8}$/;
const NONCE_RE = /^[0-9a-f]{16}$/;
const PHASES = new Set(['selected', 'creating', 'drafted', 'publishing', 'published']);
const ENTRY_KEYS = [
  'version', 'id', 'source', 'phase', 'nonce', 'draft_id', 'article_id', 'url',
  'output_hash', 'meta_hash', 'pending_output_hash', 'remote_content_hash', 'previous_article_id',
  'images', 'overrides',
];

function normalizePath(arg) {
  if (!arg) return '';
  let p = arg.trim().replace(/^\.\//, '');
  if (path.isAbsolute(p)) p = path.relative(ROOT, p);
  return p.split(path.sep).join('/');
}

const rel = (full) => path.relative(ROOT, full);
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const previewPath = (id) => path.join(CACHE_DIR, id, 'preview.json');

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

function assertNotExcluded(source) {
  if (path.basename(source) === '_index.md') {
    throw new CliError(`路径命中硬性排除列表（_index.md 是 section 而非文章）: ${source}`);
  }
}

async function findEntry(source) {
  for (const item of await listEntries(STATE_DIR)) {
    if (item.entry?.source === source) return item;
  }
  return null;
}

async function requireSelected(source) {
  const item = await findEntry(source);
  if (!item?.entry) {
    throw new CliError(`未选入: ${source}（先运行 npm run syndicate -- select ${source}）`);
  }
  return item;
}

async function readPreview(id) {
  try {
    return JSON.parse(await readFile(previewPath(id), 'utf8'));
  } catch {
    return null;
  }
}

// 导出 + 转换是 preview 与 --yes publish 共用的产物来源；两边都用它算 hash，
// 从而保证「preview 过的正文」和「真正发出的正文」逐字一致。
async function renderArticle(source, hit) {
  const articles = await exportArticles({ root: ROOT, out: HUGO_OUT });
  // 导出模板里 .Path 是 URL 路径（/posts/xxx），永远不等于 content 文件路径；
  // 两边稳定的公共键是 permalink。
  const article = articles.find((a) => a.permalink === hit?.permalink);
  if (!article) throw new CliError(`Hugo 导出产物中找不到 ${source}（permalink=${hit?.permalink}）`);
  return transform(article.rendered, {
    pagePermalink: article.permalink,
    backlink: { permalink: article.permalink, title: hit?.title || article.title },
    // 绿联笔记走脱敏：title/brief 也含公司名，一并对 overrides 脱敏。
    sanitize: source.startsWith(SANITIZE_PREFIX),
  });
}

async function requirePublishedPage(source) {
  const hit = (await hugoList('published')).find((p) => p.path === source);
  if (!hit || hit.kind !== 'page' || source.endsWith('_index.md')) {
    throw new CliError(`不是已发布的 page: ${source}`);
  }
  return hit;
}

// ---------------------------------------------------------------- select

async function selectCommand(args) {
  const { positionals, values } = parseCommandArgs('select', args);
  const source = normalizePath(positionals[0]);
  if (!source) throw new CliError('用法: syndicate select <path> [--brief ... --title ... --category ... --tags ... [--cover ...]]');
  assertNotExcluded(source);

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
  if (hit.kind !== 'page' || source.endsWith('_index.md')) {
    throw new CliError(`无法选入 ${source}: 是 section 而不是 page`);
  }

  // 设计 v4 §4.2：显式 overrides。Hugo title 作为默认值——导出模板只有正文，
  // 没有 H1 可供掘金 CLI 的 inferredTitle 推断，必须显式给出 --title。
  const defaults = hit.title ? { title: hit.title } : {};
  const provided = overridesFromFlags(values ?? {});
  // 绿联笔记的 title/brief 也含公司名，落盘前脱敏（正文在 renderArticle 脱敏）。
  if (source.startsWith(SANITIZE_PREFIX)) {
    for (const o of [defaults, provided]) {
      if (typeof o.title === 'string') o.title = sanitizeCorporate(o.title);
      if (typeof o.brief === 'string') o.brief = sanitizeCorporate(o.brief);
    }
  }

  const existing = await findEntry(source);
  if (existing) {
    // 重复 select 允许补/改 overrides（例如先选入、后查到分类与标签 ID 再补），沿用原 ID。
    const merged = { ...defaults, ...existing.entry.overrides, ...provided };
    if (JSON.stringify(merged) !== JSON.stringify(existing.entry.overrides)) {
      existing.entry.overrides = merged;
      await saveEntry(STATE_DIR, existing.entry);
    }
    console.log(`已选入，沿用原 ID: ${existing.id}`);
    console.log(`  状态: ${rel(existing.file)}`);
    console.log(`  overrides: ${JSON.stringify(existing.entry.overrides)}`);
    return 0;
  }

  const id = makeId();
  const overrides = { ...defaults, ...provided };
  await saveEntry(STATE_DIR, createEntry({ id, source: hit.path, overrides }));
  console.log(`已选入: ${source}`);
  console.log(`  ID: ${id}`);
  console.log(`  状态: ${rel(path.join(STATE_DIR, `${id}.json`))}`);
  console.log(`  overrides: ${JSON.stringify(overrides)}`);
  console.log('  提示: brief 需 50–100 字，category/tags 用 juejin category list / tag search 查询后再补。');
  return 0;
}

// ---------------------------------------------------------------- preview

async function previewCommand(args) {
  const source = normalizePath(parseCommandArgs('preview', args).positionals[0]);
  if (!source) throw new CliError('用法: syndicate preview <path>');
  const item = await requireSelected(source);
  assertNotExcluded(source);
  const hit = await requirePublishedPage(source);

  const markdown = await renderArticle(source, hit);
  const hash = sha256(markdown);
  const outDir = path.join(CACHE_DIR, item.id);
  await mkdir(outDir, { recursive: true });
  const outFile = path.join(outDir, 'article.md');
  await writeFile(outFile, markdown, 'utf8');
  await writeFile(previewPath(item.id), JSON.stringify({
    id: item.id,
    source,
    previewed_output_hash: hash,
    previewed_at: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8');

  console.log(`预览产物: ${rel(outFile)}`);
  console.log(`previewed_output_hash: ${hash}`);
  console.log('preview 不改 Git 跟踪的状态文件，也不写远端。');
  return 0;
}

// ---------------------------------------------------------------- publish

async function publishCommand(args) {
  const { flags, positionals } = parseCommandArgs('publish', args);
  const yes = flags.includes('--yes');
  const update = flags.includes('--update');
  if (update && yes) throw new CliError('--update 与 --yes 互斥：更新用 --update，首次发布用 --yes');
  const source = normalizePath(positionals[0]);
  if (!source) throw new CliError('用法: syndicate publish <path> [--yes | --update]');
  const item = await requireSelected(source);
  const entry = item.entry;
  assertNotExcluded(source);
  const hit = await requirePublishedPage(source);

  const preview = await readPreview(item.id);

  // 更新模式的真发开关是 --update（与 --yes 互斥），不能只看 yes。
  // 单独传 --update 必须真发，否则永远停在 dry-run。
  if (!yes && !update) {
    console.log('dry-run（不写远端、不改状态文件）:');
    console.log(`  文章: ${source}`);
    console.log(`  ID: ${entry.id}  phase: ${entry.phase}`);
    console.log(`  排除检查: 通过（page，非 _index.md）`);
    console.log(`  预览门槛: ${preview ? `已 preview，hash=${preview.previewed_output_hash}` : '未 preview（--yes 前必须 preview）'}`);
    console.log(`  overrides: ${JSON.stringify(entry.overrides)}`);
    const issues = validateOverrides(entry);
    console.log(`  摘要校验: ${issues.length ? issues.join('；') : '通过（brief 50–100 字）'}`);
    console.log(`  将执行: ${update ? 'draft update → article publish → 回写 article_id（更新）' : 'nonce 认领草稿 → 发布文章 → 落盘 article_id/url'}`);
    console.log(`  加 ${update ? '--update' : '--yes'} 才真发；首次真发前请人工确认 preview 产物。`);
    return 0;
  }

  if (update) {
    if (entry.phase !== 'published' || !entry.article_id || !entry.draft_id) {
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
  if (!preview?.previewed_output_hash) {
    throw new CliError(`请先 preview 再${update ? '更新' : '发布'}: ${source}（npm run syndicate -- preview ${source}）`);
  }

  const markdown = await renderArticle(source, hit);
  const currentHash = sha256(markdown);
  if (preview.previewed_output_hash !== currentHash) {
    throw new CliError(`预览已过期（preview=${preview.previewed_output_hash}, current=${currentHash}），请重新 preview 后再发布`);
  }

  // 设计 §6：output_hash 复用 preview 既有的 previewed_output_hash，真发时落盘。
  // 不在 preview 阶段写 Git 跟踪的状态文件——那会触发 status --check 的
  // "state/juejin 有未提交改动" 防重复创建检查。
  entry.output_hash = preview.previewed_output_hash;

  const client = createJuejinClient({ cwd: ROOT });
  const result = await publishEntry({ dir: STATE_DIR, entry, client, markdown, update });
  console.log(`${update ? '已更新' : '已发布'}: ${source}`);
  console.log(`  article_id: ${result.article_id}`);
  if (result.previous_article_id) {
    console.log(`  注意: article_id 从 ${result.previous_article_id} 变为 ${result.article_id}（已记入 previous_article_id）`);
  }
  console.log(`  url: ${result.url ?? '-'}`);
  console.log(`  状态: ${rel(path.join(STATE_DIR, `${result.id}.json`))}`);
  return 0;
}

// ---------------------------------------------------------------- status

function validateSchema(e) {
  const errs = [];
  if (!e || typeof e !== 'object' || Array.isArray(e)) return ['条目不是对象'];
  for (const key of ENTRY_KEYS) if (!(key in e)) errs.push(`缺少字段 ${key}`);
  for (const key of Object.keys(e)) if (!ENTRY_KEYS.includes(key)) errs.push(`多余字段 ${key}`);
  if (e.version !== 1) errs.push(`version=${e.version}（应为 1）`);
  if (!ID_RE.test(e.id ?? '')) errs.push(`id 格式非法: ${e.id}`);
  if (typeof e.source !== 'string' || !e.source.startsWith('content/')) errs.push(`source 非法: ${e.source}`);
  if (!PHASES.has(e.phase)) errs.push(`phase 非法: ${e.phase}`);
  if (e.nonce !== null && !(typeof e.nonce === 'string' && NONCE_RE.test(e.nonce))) errs.push('nonce 非法');
  for (const key of ['draft_id', 'article_id', 'url', 'output_hash', 'meta_hash',
    'pending_output_hash', 'remote_content_hash', 'previous_article_id']) {
    if (e[key] !== null && typeof e[key] !== 'string') errs.push(`${key} 应为 string 或 null`);
  }
  for (const key of ['images', 'overrides']) {
    if (!e[key] || typeof e[key] !== 'object' || Array.isArray(e[key])) errs.push(`${key} 应为对象`);
  }
  return errs;
}

// 联网：列本地状态，再凭 nonce 到远端草稿回读核对。不写任何远端或本地状态。
async function statusOnline() {
  const items = await listEntries(STATE_DIR);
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
    console.log(`  ${e.id}  ${e.phase}  ${e.source}  ${e.url ?? '-'}`);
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
async function statusCheck() {
  const problems = [];
  const items = await listEntries(STATE_DIR);
  let published;
  let drafts;
  try {
    published = new Map((await hugoList('published')).map((p) => [p.path, p]));
    drafts = new Set((await hugoList('drafts')).map((d) => d.path));
  } catch (err) {
    throw new CliError(`status --check 无法读取 Hugo 列表: ${err.message}（确认已安装 Hugo 且在仓库根目录可执行 hugo list published/drafts）`);
  }
  const sourceOwners = new Map();

  for (const item of items) {
    const label = rel(item.file);
    if (!item.entry) {
      problems.push(`${label}: JSON 解析失败（${item.error.message}）`);
      continue;
    }
    const e = item.entry;
    for (const msg of validateSchema(e)) problems.push(`${label}: schema 非法: ${msg}`);
    if (e.id !== item.id) problems.push(`${label}: entry.id=${e.id} 与文件名 ${item.id}.json 不符`);
    if (!ID_RE.test(item.id)) problems.push(`${label}: 文件名不是合法 ID: ${item.id}`);

    if (typeof e.source !== 'string') continue;
    if (path.basename(e.source) === '_index.md') {
      problems.push(`${label}: 命中排除列表: ${e.source}`);
    }
    const hit = published.get(e.source);
    if (!hit) {
      problems.push(drafts.has(e.source)
        ? `${label}: 已回退 draft: ${e.source}`
        : `${label}: 孤儿（source 不在已发布列表）: ${e.source}`);
    } else if (hit.kind !== 'page') {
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
      const cached = await readFile(path.join(CACHE_DIR, e.id, 'article.md'), 'utf8').catch(() => null);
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
  }

  for (const [source, owners] of sourceOwners) {
    if (owners.length > 1) problems.push(`重复 source: ${source}（${owners.join(', ')}）`);
  }

  try {
    const { stdout } = await run('git', ['status', '--porcelain', '--', rel(STATE_DIR)], { cwd: ROOT });
    if (stdout.trim()) problems.push(`state/juejin 有未提交改动（防多机重复创建）:\n${stdout.trim()}`);
  } catch (err) {
    problems.push(`git status 检查失败: ${err.message}`);
  }

  console.log(`status --check: 检查 ${items.length} 个状态文件`);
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
export { parseCsvLine, normalizePath, validateSchema };

async function main(argv) {
  const [cmd, ...args] = argv;
  switch (cmd) {
    case 'select': return selectCommand(args);
    case 'preview': return previewCommand(args);
    case 'publish': return publishCommand(args);
    case 'status': return parseCommandArgs('status', args).flags.includes('--check') ? statusCheck() : statusOnline();
    default:
      throw new CliError('用法: syndicate <select|preview|publish|status> [path] [--yes|--check]');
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
