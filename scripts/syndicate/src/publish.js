import { saveEntry } from './manifest.js';
import { createHash, randomBytes } from 'node:crypto';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const NONCE_RE = /^[0-9a-f]{16}$/;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_LIST_PAGES = 10;

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function newNonce() {
  return randomBytes(8).toString('hex');
}

// 设计 v4 §5：「正文可回读，可嵌标记核对」。nonce 载体用 HTML 注释，
// 随正文一起发给 createDraft，重跑时从 draft 的 mark_content 回读认领。
// HTML 注释能否原样留在掘金 mark_content 尚未真发验证（§11），
// 因此单独隔离成函数：真发前若标记被吞，只改这里，不动状态机。
export function hasNonce(markdown, nonce) {
  if (typeof markdown !== 'string' || typeof nonce !== 'string' || !NONCE_RE.test(nonce)) return false;
  // 必须整段标记匹配；宽松的 `nonce=` 子串会把别人的正文误认成自己的草稿（§7 幂等）。
  const escaped = nonce.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`<!--\\s*syndicate:nonce=${escaped}\\s*-->`).test(markdown);
}

export function injectNonce(markdown, nonce) {
  const body = markdown ?? '';
  if (hasNonce(body, nonce)) return body;
  return `<!-- syndicate:nonce=${nonce} -->\n\n${body}`;
}

/**
 * 首次发布状态机：selected → creating → drafted → publishing → published。
 *
 * 不变量（设计 v4 §7）：
 * - 任何远端写之前，先把目标 phase 原子落盘；远端写成功后立即再落盘。
 * - create 非幂等：超时后服务端可能已建草稿。每次都先凭 nonce 远端核对，
 *   已有则认领、没有才创建，绝不盲重试。
 * - published 是终态，显式更新复用原草稿。
 * - publishing 或 republishing 表示公开提交结果待核对。
 */
export async function publishEntry({ dir, entry, client, markdown = '', force = false, update = false, outputHash, cover } = {}) {
  if (['publishing', 'republishing'].includes(entry.phase)) {
    throw new Error(`掘金公开提交结果待核对，请先检查草稿 ${entry.draft_id ?? '-'} 和已发文章`);
  }
  // 更新链：已发布文章改了原文后，走 draft update → article publish，
  // 复用既有 draft_id，绝不新建草稿（否则会重复发文）。
  // 发布后回写 article_id；若与旧值不同，记入 previous_article_id 供调用方告警
  // ——不假设「重新 publish 后 article_id 不变」，用真实返回值兜底。
  if (update) {
    if (!entry.article_id || !entry.draft_id) {
      throw new Error('更新需要已发布的条目（article_id 与 draft_id 均存在）');
    }
    const oldArticleId = entry.article_id;
    const oldMetaHash = entry.meta_hash;
    entry.meta_hash = sha256(JSON.stringify(entry.overrides ?? {}));
    entry.pending_output_hash = outputHash ?? entry.output_hash ?? null;
    entry.phase = 'updating';
    await saveEntry(dir, entry);

    let result;
    try {
      await client.updateDraft(entry.draft_id, { ...entry.overrides, ...(cover && !entry.overrides?.cover ? { cover } : {}), markdown });
      entry.phase = 'republishing';
      await saveEntry(dir, entry);
      result = await client.publish(entry.draft_id);
    } catch (error) {
      if (error.code === 'JUEJIN_RATE_LIMIT') {
        entry.phase = 'published';
        entry.meta_hash = oldMetaHash;
        entry.pending_output_hash = null;
        await saveEntry(dir, entry);
      }
      throw error;
    }
    const { article_id, url } = result;
    if (!article_id) throw new Error('掘金缺少文章 ID，公开提交结果待核对');
    if (article_id !== oldArticleId) {
      entry.previous_article_id = oldArticleId;
    }
    entry.article_id = article_id;
    if (url) entry.url = url;
    entry.phase = 'published';
    entry.output_hash = entry.pending_output_hash;
    entry.pending_output_hash = null;
    await saveEntry(dir, entry);
    return entry;
  }

  // 终态保护：已发布条目重入若继续走 nonce 认领，会对旧草稿再次 publish。
  if (!force && entry.phase === 'published' && entry.article_id) {
    return entry;
  }

  // 1. 写前落盘：nonce + meta_hash + phase=creating。崩溃后凭磁盘上的 nonce 恢复。
  if (!entry.nonce) entry.nonce = newNonce();
  // 设计 §6：meta_hash = 本次实际用于 draft create 的元数据快照，用于发现
  // 标题/摘要/分类/标签被改动。output_hash 由 publishCommand 复用 preview hash 写入。
  entry.meta_hash = sha256(JSON.stringify(entry.overrides ?? {}));
  entry.phase = 'creating';
  await saveEntry(dir, entry);

  // 2. 远端核对（凭 nonce）：认领已有草稿，或创建带 nonce 标记的新草稿。
  // 设计 §5：list_by_user 只给摘要，正文必须用 draft get <id> 回读 mark_content。
  const drafts = await client.listDrafts();
  let existingId = null;
  for (const draft of drafts) {
    const detail = await client.getDraft(draft.id);
    if (hasNonce(detail?.mark_content, entry.nonce)) {
      existingId = detail?.id ?? draft.id;
      break;
    }
  }
  if (existingId) {
    entry.draft_id = existingId;
  } else {
    // entry.overrides 承载 title/brief/category/tags 等元数据（CLI 必填项）。
    const { draft_id } = await client.createDraft({
      ...entry.overrides,
      ...(cover && !entry.overrides?.cover ? { cover } : {}),
      // 必须放在展开之后：overrides 不能覆盖带 nonce 的正文，否则重跑无法认领草稿。
      markdown: injectNonce(markdown, entry.nonce),
    });
    entry.draft_id = draft_id;
  }

  // 3. 远端写后立即原子落盘。
  entry.phase = 'drafted';
  await saveEntry(dir, entry);

  // 4. 发布：落盘 publishing → 远端写 → 落盘 published。
  entry.phase = 'publishing';
  await saveEntry(dir, entry);
  let result;
  try {
    result = await client.publish(entry.draft_id);
  } catch (error) {
    if (error.code === 'JUEJIN_RATE_LIMIT') {
      entry.phase = 'drafted';
      await saveEntry(dir, entry);
    }
    throw error;
  }
  const { article_id, url } = result;
  if (!article_id) throw new Error('掘金缺少文章 ID，公开提交结果待核对');
  entry.article_id = article_id;
  if (url) entry.url = url;
  entry.phase = 'published';
  await saveEntry(dir, entry);

  return entry;
}

// 真实 client：薄封装 @ganzhibin/juejin-cli v0.2.8 的 --json 输出。
// 成功 { ok: true, data } 在 stdout；失败 { ok: false, error } 在 stderr
// 且非零退出（见 dist/cli/output.js），所以失败必须从 rejection 里解析。
// 接口与 fakeClient 一致。未接凭证、未真发验证（§11）：首次真发前需确认
// HTML 注释形式的 nonce 能随 mark_content 回读，否则只需调整上面的 injectNonce。
function failureMessage(stderr) {
  if (!stderr) return undefined;
  const text = String(stderr).trim();
  if (!text) return undefined;
  const lines = text.split('\n').filter(Boolean);
  // 末行优先：CLI 在 stderr 写失败 JSON，前面可能夹着其他提示文本。
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const payload = JSON.parse(lines[i]);
      if (payload?.ok === false && payload.error) {
        const { code, message } = payload.error;
        return message ? (code ? `${code}: ${message}` : message) : undefined;
      }
    } catch { /* 非 JSON 行，继续往前找 */ }
  }
  return text;
}

export function createJuejinClient({ cwd, bin = 'juejin', exec = run, timeout = DEFAULT_TIMEOUT_MS } = {}) {
  async function call(args) {
    const cmd = `juejin ${args.join(' ')}`;
    let stdout;
    let stderr;
    try {
      ({ stdout, stderr } = await exec(bin, [...args, '--json'], {
        cwd,
        // 业务命令默认联网自更新，会绕过锁定的 0.2.8；显式关掉（见 dist/runtime/update.js）。
        env: { ...process.env, JUEJIN_AUTO_UPDATE: '0' },
        timeout,
        maxBuffer: 16 * 1024 * 1024,
      }));
    } catch (err) {
      const detail = failureMessage(err.stderr) ?? err.message;
      const failure = new Error(`${cmd} 执行失败: ${detail}`);
      if (/\b(?:HTTP|status|code)[ :=]+429\b|rate.limit|账户.{0,10}受到限制|(?:操作|发布)(?:太|过于)?频繁/i.test(detail)) {
        failure.code = 'JUEJIN_RATE_LIMIT';
      }
      throw failure;
    }
    let payload;
    try {
      payload = JSON.parse(stdout);
    } catch {
      throw new Error(`${cmd} 输出非 JSON: ${stderr || stdout}`);
    }
    return payload.data;
  }

  return {
    async listDrafts() {
      const items = [];
      for (let page = 1; page <= MAX_LIST_PAGES; page++) {
        const data = await call(['draft', 'list', '--page', String(page), '--limit', '100']);
        items.push(...(data.items ?? []));
        // has_more 缺失按末页处理；真有更多页但超过上限则报错，避免静默截断导致
        // nonce 认领失败后重复建草稿（非幂等写）。
        if (data.has_more !== true) break;
        if (page === MAX_LIST_PAGES) {
          throw new Error(`juejin draft list 超过 ${MAX_LIST_PAGES} 页，请缩小范围后重试`);
        }
      }
      return items;
    },
    async getDraft(id) {
      return call(['draft', 'get', String(id)]);
    },
    async createDraft({ markdown, title, brief, category, tags, cover }) {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'syndicate-draft-'));
      const file = path.join(dir, 'draft.md');
      try {
        await writeFile(file, markdown, 'utf8');
        const args = ['draft', 'create', file];
        if (title) args.push('--title', title);
        if (brief) args.push('--brief', brief);
        if (category) args.push('--category', category);
        if (tags?.length) args.push('--tags', tags.join(','));
        if (cover) args.push('--cover', cover);
        const data = await call(args);
        return { draft_id: data.draft_id ?? data.id };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async updateDraft(draftId, { markdown, title, brief, category, tags, cover }) {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'syndicate-update-'));
      const file = path.join(dir, 'draft.md');
      try {
        await writeFile(file, markdown, 'utf8');
        const args = ['draft', 'update', String(draftId), file];
        if (title) args.push('--title', title);
        if (brief) args.push('--brief', brief);
        if (category) args.push('--category', category);
        if (tags?.length) args.push('--tags', tags.join(','));
        if (cover) args.push('--cover', cover);
        return await call(args);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async publish(draftId) {
      const data = await call(['article', 'publish', '--draft', draftId]);
      return { article_id: data.article_id, url: data.url };
    },
  };
}
