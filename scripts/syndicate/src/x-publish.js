// X Articles 状态机（selected → creating → drafted；支持 adopt 认领既有草稿或已发文章）。

import { CliError, parseXArticleId, xEditUrl } from './args.js';
import { saveEntry } from './manifest.js';

export async function runXOperation({ dir, entry, client, action, bundle, previewHash, remoteId } = {}) {
  if (action === 'adopt') {
    const id = parseXArticleId(remoteId);
    const current = await client.inspect(id);
    if (current?.missing) {
      throw new CliError(`未在 X Articles 中找到草稿/文章 ${id}`);
    }
    entry.draft_id = id;
    entry.url = current.url ?? xEditUrl(id);
    entry.phase = current.published ? 'published' : 'drafted';
    entry.article_id = current.published ? id : null;
    entry.remote_content_hash = current.fingerprint ?? null;
    await saveEntry(dir, entry);
    return entry;
  }

  if (action !== 'draft') {
    throw new CliError(`X Articles 当前仅支持 draft / adopt（收到 action=${action}）`);
  }

  if (!bundle?.title) {
    throw new CliError('X Articles draft 缺少文章标题');
  }

  if (entry.phase === 'creating' && !entry.draft_id) {
    throw new CliError('上次创建 X 草稿中断且未记录 draft_id，请先在 X 后台核对后用 adopt 认领或确认无重复后清理状态');
  }

  let saved;
  if (entry.draft_id) {
    const id = parseXArticleId(entry.draft_id);
    saved = await client.updateDraft(id, bundle);
  } else {
    entry.phase = 'creating';
    await saveEntry(dir, entry);
    saved = await client.createDraft(bundle);
  }

  entry.draft_id = parseXArticleId(saved.draft_id);
  entry.url = saved.url ?? xEditUrl(entry.draft_id);
  entry.phase = 'drafted';
  if (previewHash) entry.output_hash = previewHash;
  entry.remote_content_hash = saved.fingerprint ?? null;
  await saveEntry(dir, entry);
  return entry;
}
