// 小红书「写长文」草稿箱状态机（selected → creating → drafted）、
// IndexedDB key diff 提取与预览产物 SHA-256 校验。
// v1 仅支持暂存草稿箱，严禁落盘 cookie/token/accountId，article_id 与 url 恒为 null。

import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { CliError, XHS_FONTS, XHS_THEMES, parseXhsDraftUuid } from './args.js';
import { listEntries, saveEntry } from './manifest.js';

const PREVIEW_INVALID_MSG = '预览产物已缺失或被修改，请重新 preview';
const WECHAT_PUBLIC_URL_RE = /^https:\/\/mp\.weixin\.qq\.com\/s\/[A-Za-z0-9_-]+$/;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function isStrictlyInside(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function readConfinedFile(previewDir, realPreviewDir, fileRef) {
  if (typeof fileRef !== 'string' || !fileRef.trim()) {
    throw new CliError(PREVIEW_INVALID_MSG);
  }
  const resolvedBase = path.resolve(previewDir);
  const resolvedTarget = path.resolve(resolvedBase, fileRef);
  if (!isStrictlyInside(resolvedBase, resolvedTarget)) {
    throw new CliError(PREVIEW_INVALID_MSG);
  }
  let realTarget;
  try {
    realTarget = await realpath(resolvedTarget);
  } catch {
    throw new CliError(PREVIEW_INVALID_MSG);
  }
  if (!isStrictlyInside(realPreviewDir, realTarget)) {
    throw new CliError(PREVIEW_INVALID_MSG);
  }
  let bytes;
  try {
    bytes = await readFile(realTarget);
  } catch {
    throw new CliError(PREVIEW_INVALID_MSG);
  }
  return { resolvedTarget, bytes };
}

function assertExpectedSha(bytes, expectedSha) {
  if (typeof expectedSha !== 'string' || !expectedSha.trim() || sha256(bytes) !== expectedSha) {
    throw new CliError(PREVIEW_INVALID_MSG);
  }
}

/** 比对导入前后 IndexedDB `new-article-drafts` 的 key 集合，唯一提取新增草稿的 UUID。 */
export function extractNewDraftUuid(beforeKeys, afterKeys) {
  if (!Array.isArray(beforeKeys) || !Array.isArray(afterKeys)) {
    throw new CliError('IndexedDB 草稿 key 列表无效');
  }
  const beforeSet = new Set(beforeKeys);
  const newKeys = [...new Set(afterKeys)].filter((key) => !beforeSet.has(key));
  if (newKeys.length === 0) {
    throw new CliError('暂存后未在 IndexedDB 发现新增草稿 key，请核对「最近草稿」后执行 adopt');
  }
  if (newKeys.length > 1) {
    throw new CliError(`暂存后发现 ${newKeys.length} 个新增草稿 key，无法唯一识别，请核对「最近草稿」后执行 adopt`);
  }
  const key = newKeys[0];
  if (typeof key !== 'string') {
    throw new CliError(`无法从 IndexedDB key 解析小红书草稿 UUID（类型: ${typeof key}）`);
  }
  const sep = key.lastIndexOf(':');
  if (sep <= 0 || sep === key.length - 1) {
    throw new CliError(`无法从 IndexedDB key 解析小红书草稿 UUID（缺少有效 ":" 分隔结构，长度: ${key.length}）`);
  }
  const rawUuid = key.slice(sep + 1);
  if (rawUuid !== rawUuid.trim()) {
    throw new CliError(`无效的小红书草稿 UUID 后缀（长度: ${rawUuid.length}，含首尾空白）`);
  }
  try {
    return parseXhsDraftUuid(rawUuid);
  } catch {
    throw new CliError(`无法从 IndexedDB key 解析小红书草稿 UUID（后缀长度: ${rawUuid.length}，格式非小写 UUID）`);
  }
}

/** 校验 .cache/syndicate/xhs/<id>/ 预览产物完整性，避免 draft 阶段重跑 mflux。 */
export async function verifyXhsPreviewCache({ preview, previewDir, expectedSourceHash } = {}) {
  if (!preview || typeof preview !== 'object' || typeof previewDir !== 'string' || !previewDir.trim()) {
    throw new CliError(PREVIEW_INVALID_MSG);
  }
  if (!expectedSourceHash || preview.source_hash !== expectedSourceHash) {
    throw new CliError('预览产物对应的源内容或公众号链接已变化，请重新 preview');
  }
  if (typeof preview.previewed_output_hash !== 'string' || !preview.previewed_output_hash.trim()) {
    throw new CliError(PREVIEW_INVALID_MSG);
  }
  if (typeof preview.wechat_url !== 'string' || !WECHAT_PUBLIC_URL_RE.test(preview.wechat_url)) {
    throw new CliError('预览产物中的微信公众号链接无效或包含非公开参数，请重新 preview');
  }
  if (
    typeof preview.title !== 'string' ||
    !preview.title.trim() ||
    typeof preview.keep_style !== 'boolean' ||
    typeof preview.font !== 'string' ||
    !XHS_FONTS.includes(preview.font) ||
    typeof preview.theme !== 'string' ||
    !XHS_THEMES.includes(preview.theme)
  ) {
    throw new CliError(PREVIEW_INVALID_MSG);
  }

  let realPreviewDir;
  try {
    realPreviewDir = await realpath(path.resolve(previewDir));
  } catch {
    throw new CliError(PREVIEW_INVALID_MSG);
  }

  const coverRef = Object.hasOwn(preview, 'cover_file') ? preview.cover_file : 'cover.png';
  const { resolvedTarget: coverFile, bytes: coverBytes } = await readConfinedFile(
    previewDir,
    realPreviewDir,
    coverRef,
  );
  assertExpectedSha(coverBytes, preview.cover_sha256);

  return {
    coverFile,
    previewedOutputHash: preview.previewed_output_hash,
    wechatUrl: preview.wechat_url,
    keepStyle: preview.keep_style,
    font: preview.font,
    theme: preview.theme,
    title: preview.title,
  };
}

async function adoptXhsDraft({ dir, entry, client, remoteId }) {
  const uuid = parseXhsDraftUuid(String(remoteId ?? ''));
  if (entry.article_id) {
    throw new CliError('小红书长文 v1 仅支持草稿箱操作');
  }
  if (entry.draft_id && entry.draft_id !== uuid) {
    throw new CliError('该条目已经绑定另一个小红书草稿 UUID');
  }
  for (const item of await listEntries(dir)) {
    if (item.error) throw new CliError(`无法核对已有状态文件 ${item.id}`);
    if (item.id !== entry.id && item.entry?.draft_id === uuid) {
      throw new CliError(`小红书草稿 ${uuid} 已绑定至 ${item.entry.source}`);
    }
  }
  const current = await client.inspectDraft(uuid);
  if (!current) {
    throw new CliError(`未在当前 Chrome Profile 中找到小红书草稿 ${uuid}，可能已删除或不在当前浏览器缓存中`);
  }
  if (typeof current === 'object' && current.uuid !== undefined && parseXhsDraftUuid(String(current.uuid)) !== uuid) {
    throw new CliError(`小红书回读的草稿 UUID 与目标 ${uuid} 不一致`);
  }

  entry.draft_id = uuid;
  entry.article_id = null;
  entry.url = null;
  entry.phase = 'drafted';
  entry.output_hash = null;
  entry.pending_output_hash = null;
  await saveEntry(dir, entry);
  return entry;
}

async function stageXhsDraft({ dir, entry, client, bundle, previewHash }) {
  if (!previewHash || !bundle || typeof bundle !== 'object') {
    throw new CliError('小红书草稿操作需要有效预览');
  }
  if (entry.article_id) {
    throw new CliError('小红书长文 v1 仅支持草稿箱操作');
  }
  if (entry.phase === 'creating' && !entry.draft_id) {
    throw new CliError('此前导入草稿结果待核对，请在独立 Chrome 窗口「写长文 → 最近草稿」确认 UUID 后执行 adopt');
  }
  if (entry.phase === 'drafted' || entry.draft_id) {
    throw new CliError(`条目已关联小红书草稿（draft_id=${entry.draft_id ?? '未知'}），拒绝静默覆盖或重复导入`);
  }

  entry.phase = 'creating';
  entry.draft_id = null;
  entry.article_id = null;
  entry.url = null;
  entry.pending_output_hash = previewHash;
  await saveEntry(dir, entry);

  let imported;
  try {
    imported = await client.importArticle(bundle);
  } catch (error) {
    if (error?.code === 'XHS_BEFORE_FORMAT') {
      entry.phase = 'selected';
      entry.draft_id = null;
      entry.article_id = null;
      entry.url = null;
      entry.pending_output_hash = null;
      await saveEntry(dir, entry);
    }
    throw error;
  }
  const draftId = parseXhsDraftUuid(String(imported?.draftId ?? ''));

  entry.draft_id = draftId;
  entry.article_id = null;
  entry.url = null;
  entry.phase = 'drafted';
  entry.output_hash = previewHash;
  entry.pending_output_hash = null;
  await saveEntry(dir, entry);
  return entry;
}

/** 执行小红书草稿操作（draft 或 adopt），严格保持 article_id === null、url === null 与小写 UUID draft_id。 */
export async function runXhsOperation({ dir, entry, client, action, bundle, previewHash, remoteId } = {}) {
  if (!entry || typeof entry !== 'object') {
    throw new CliError('小红书草稿状态条目无效');
  }
  if (action === 'adopt') return adoptXhsDraft({ dir, entry, client, remoteId });
  if (action === 'draft') return stageXhsDraft({ dir, entry, client, bundle, previewHash });
  throw new CliError(`未知的小红书操作: ${action}`);
}
