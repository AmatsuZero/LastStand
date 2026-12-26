// 微信公众号草稿箱状态机（selected → creating → drafted）与预览产物 SHA-256 校验。
// v1 仅支持草稿箱操作，严禁持久化会话 token=，entry.url 恒为 null。

import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { CliError, parseWechatAppMsgId } from './args.js';
import { listEntries, saveEntry } from './manifest.js';

const PREVIEW_INVALID_MSG = '预览产物已缺失或被修改，请重新 preview';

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

/** 校验 .cache/syndicate/wechat/<id>/ 预览产物完整性，避免 draft 阶段重跑 mflux 或 Chrome。 */
export async function verifyWechatPreviewCache({ preview, previewDir, expectedSourceHash } = {}) {
  if (!preview || typeof preview !== 'object' || typeof previewDir !== 'string' || !previewDir.trim()) {
    throw new CliError(PREVIEW_INVALID_MSG);
  }
  if (!expectedSourceHash || preview.source_hash !== expectedSourceHash) {
    throw new CliError('预览产物对应的源内容已变化，请重新 preview');
  }
  if (typeof preview.previewed_output_hash !== 'string' || !preview.previewed_output_hash.trim()) {
    throw new CliError(PREVIEW_INVALID_MSG);
  }

  let realPreviewDir;
  try {
    realPreviewDir = await realpath(path.resolve(previewDir));
  } catch {
    throw new CliError(PREVIEW_INVALID_MSG);
  }

  const { bytes: htmlBytes } = await readConfinedFile(previewDir, realPreviewDir, 'article.html');
  if (Object.hasOwn(preview, 'article_sha256')) {
    assertExpectedSha(htmlBytes, preview.article_sha256);
  } else if (Object.hasOwn(preview, 'html_sha256')) {
    assertExpectedSha(htmlBytes, preview.html_sha256);
  }

  const coverRef = Object.hasOwn(preview, 'cover_file') ? preview.cover_file : 'cover.png';
  const { resolvedTarget: coverFile, bytes: coverBytes } = await readConfinedFile(
    previewDir,
    realPreviewDir,
    coverRef,
  );
  assertExpectedSha(coverBytes, preview.cover_sha256);

  if (!Array.isArray(preview.assets)) {
    throw new CliError(PREVIEW_INVALID_MSG);
  }
  const assets = [];
  for (const asset of preview.assets) {
    if (!asset || typeof asset !== 'object') {
      throw new CliError(PREVIEW_INVALID_MSG);
    }
    const { resolvedTarget: assetPath, bytes: assetBytes } = await readConfinedFile(
      previewDir,
      realPreviewDir,
      asset.filePath,
    );
    assertExpectedSha(assetBytes, asset.sha256);
    assets.push({ ...asset, filePath: assetPath });
  }

  return {
    html: htmlBytes.toString('utf8'),
    coverFile,
    assets,
    previewedOutputHash: preview.previewed_output_hash,
  };
}

function stripImageQuery(url) {
  if (typeof url !== 'string' || !url) return '';
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '';
  }
}

function wechatImageKeys(snapshot) {
  const images = snapshot?.shape?.images ?? [];
  return Object.fromEntries(
    images
      .map((img, index) => {
        const rawUrl = typeof img === 'string' ? img : img?.url;
        const normalized = stripImageQuery(rawUrl);
        if (!normalized) return null;
        return [String(index), normalized];
      })
      .filter(Boolean),
  );
}

function checkWechatSnapshot(snapshot, id) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new CliError(`微信公众号草稿回读结果为空（appmsgid=${id}）`);
  }
  if (parseWechatAppMsgId(String(snapshot.id ?? '')) !== id) {
    throw new CliError(`微信公众号回读的草稿 ID 与目标 ${id} 不一致`);
  }
  if (typeof snapshot.fingerprint !== 'string' || !snapshot.fingerprint) {
    throw new CliError('微信公众号草稿回读缺少可核对的内容指纹');
  }
}

async function adoptWechatDraft({ dir, entry, client, remoteId }) {
  const id = parseWechatAppMsgId(String(remoteId ?? ''));
  if (entry.draft_id && entry.draft_id !== id) {
    throw new CliError('该条目已经绑定另一个微信公众号草稿 ID');
  }
  for (const item of await listEntries(dir)) {
    if (item.error) throw new CliError(`无法核对已有状态文件 ${item.id}`);
    if (item.id !== entry.id && item.entry?.draft_id === id) {
      throw new CliError(`微信公众号草稿 ${id} 已绑定至 ${item.entry.source}`);
    }
  }
  const current = await client.inspectDraft(id);
  if (!current) {
    throw new CliError(`未找到微信公众号草稿 ${id}，可能已删除或已发布`);
  }
  checkWechatSnapshot(current, id);

  entry.draft_id = id;
  entry.article_id = null;
  entry.url = null;
  entry.phase = 'drafted';
  entry.output_hash = null;
  entry.pending_output_hash = null;
  entry.remote_content_hash = current.fingerprint;
  entry.images = wechatImageKeys(current);
  await saveEntry(dir, entry);
  return entry;
}

async function stageWechatDraft({ dir, entry, client, bundle, previewHash }) {
  if (!previewHash || !bundle) {
    throw new CliError('微信公众号草稿操作需要有效预览');
  }
  if (entry.article_id) {
    throw new CliError('微信公众号 v1 仅支持草稿箱操作');
  }
  if (entry.phase === 'creating' && !entry.draft_id) {
    throw new CliError('此前创建草稿结果待核对，请在公众号后台查找对应 appmsgid 后执行 adopt');
  }

  if (!entry.draft_id) {
    entry.phase = 'creating';
    entry.url = null;
    await saveEntry(dir, entry);
    let createdId;
    try {
      createdId = await client.createDraft(bundle.title);
    } catch (error) {
      if (error?.code === 'WECHAT_BEFORE_CREATE') {
        entry.phase = 'selected';
        entry.url = null;
        await saveEntry(dir, entry);
      }
      throw error;
    }
    entry.draft_id = parseWechatAppMsgId(String(createdId));
    entry.url = null;
    await saveEntry(dir, entry);
  } else {
    const id = parseWechatAppMsgId(String(entry.draft_id));
    const current = await client.inspectDraft(id);
    if (!current) {
      throw new CliError(`微信公众号草稿 ${id} 不存在（可能已删除或已发布），拒绝静默重建重复草稿`);
    }
    checkWechatSnapshot(current, id);
    if (entry.remote_content_hash && current.fingerprint !== entry.remote_content_hash) {
      throw new CliError('微信公众号远端草稿内容已变化，请核对后执行 adopt 更新记录');
    }
    if (entry.phase === 'drafted' && entry.output_hash === previewHash && await client.matches(current, bundle)) {
      return entry;
    }
  }

  entry.phase = 'creating';
  entry.url = null;
  await saveEntry(dir, entry);
  const verified = await client.writeDraft(entry.draft_id, bundle);
  checkWechatSnapshot(verified, entry.draft_id);
  if (!await client.matches(verified, bundle)) {
    throw new CliError('微信公众号草稿回读与预览不一致');
  }

  entry.phase = 'drafted';
  entry.url = null;
  entry.output_hash = previewHash;
  entry.pending_output_hash = null;
  entry.remote_content_hash = verified.fingerprint;
  entry.images = wechatImageKeys(verified);
  await saveEntry(dir, entry);
  return entry;
}

/** 执行微信公众号草稿操作（draft 或 adopt），严格保持 url === null 与纯数字 draft_id。 */
export async function runWechatOperation({ dir, entry, client, action, bundle, previewHash, remoteId }) {
  if (action === 'adopt') return adoptWechatDraft({ dir, entry, client, remoteId });
  if (action === 'draft') return stageWechatDraft({ dir, entry, client, bundle, previewHash });
  throw new CliError(`未知的微信公众号操作: ${action}`);
}
