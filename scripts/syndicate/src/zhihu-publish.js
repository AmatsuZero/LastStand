import { CliError } from './args.js';
import { listEntries, saveEntry } from './manifest.js';

const ZHIHU = 'https://zhuanlan.zhihu.com';
const ID = /^[1-9]\d{0,24}$/;

export function parseZhihuId(value) {
  const url = URL.parse(value ?? '');
  const id = url?.pathname.match(/^\/p\/([1-9]\d{0,24})(?:\/edit)?\/?$/)?.[1];
  if (!id || url.origin !== ZHIHU || url.username || url.password) {
    throw new CliError('请输入知乎文章或草稿的 zhuanlan.zhihu.com/p/<ID> 链接');
  }
  return id;
}

export function zhihuUrl(id, published = true) {
  if (typeof id !== 'string' || !ID.test(id)) throw new CliError('知乎文章 ID 非法');
  return `${ZHIHU}/p/${id}${published ? '' : '/edit'}`;
}

function checkSnapshot(snapshot, id, { published, owner = false } = {}) {
  if (!snapshot || snapshot.id !== id || parseZhihuId(snapshot.url) !== id) {
    throw new CliError(`知乎回读的文章 ID 与目标 ${id} 不一致`);
  }
  if (owner && snapshot.owned !== true) throw new CliError('无法核实当前账号对该知乎文章的编辑权限');
  if (typeof snapshot.published !== 'boolean' || (published !== undefined && snapshot.published !== published)) {
    throw new CliError('知乎文章当前的草稿或发布状态与预期不一致');
  }
  if (typeof snapshot.fingerprint !== 'string' || !snapshot.fingerprint) {
    throw new CliError('知乎回读缺少可核对的正文摘要');
  }
}

function imageKeys(snapshot) {
  return Object.fromEntries((snapshot.shape?.images ?? []).map(({ url }, index) => {
    const resolved = URL.parse(url ?? '');
    const key = resolved?.pathname.match(/v2-[0-9a-f]+/i)?.[0] ?? resolved?.pathname;
    if (!key) throw new CliError('知乎回读图片缺少可核对的地址');
    return [String(index), key];
  }));
}

const imagesMatch = (entry, snapshot) => JSON.stringify(entry.images) === JSON.stringify(imageKeys(snapshot));

async function finish(dir, entry, snapshot, previewHash) {
  entry.phase = 'published';
  entry.draft_id = snapshot.id;
  entry.article_id = snapshot.id;
  entry.url = zhihuUrl(snapshot.id);
  entry.output_hash = previewHash;
  entry.pending_output_hash = null;
  entry.remote_content_hash = snapshot.fingerprint;
  entry.images = imageKeys(snapshot);
  await saveEntry(dir, entry);
  return entry;
}

async function adopt({ dir, entry, client, remoteId, sourceUrl }) {
  zhihuUrl(remoteId);
  if ((entry.draft_id && entry.draft_id !== remoteId) || (entry.article_id && entry.article_id !== remoteId)) {
    throw new CliError('该条目已经绑定另一个知乎文章 ID');
  }
  for (const item of await listEntries(dir)) {
    if (item.error) throw new CliError(`无法核对已有状态文件 ${item.id}`);
    if (item.id !== entry.id && [item.entry.draft_id, item.entry.article_id].includes(remoteId)) {
      throw new CliError(`知乎文章 ${remoteId} 已绑定至 ${item.entry.source}`);
    }
  }
  const current = await client.inspect(remoteId, { sourceUrl });
  checkSnapshot(current, remoteId, { owner: true, published: entry.article_id ? true : undefined });
  if (!current.links?.includes(sourceUrl)) throw new CliError('知乎文章缺少匹配的原文链接，无法认领');
  if (current.published) return finish(dir, entry, current, null);
  entry.draft_id = remoteId;
  entry.url = zhihuUrl(remoteId, false);
  entry.phase = 'drafted';
  entry.output_hash = null;
  entry.pending_output_hash = null;
  entry.remote_content_hash = current.fingerprint;
  entry.images = imageKeys(current);
  await saveEntry(dir, entry);
  return entry;
}

async function stage({ dir, entry, client, article, previewHash }) {
  if (entry.article_id) throw new CliError('已发布文章请使用 --update');
  if (entry.phase === 'creating' && !entry.draft_id) {
    throw new CliError('此前创建结果待核对，请用 adopt 认领已生成的草稿');
  }
  if (!entry.draft_id) {
    entry.phase = 'creating';
    await saveEntry(dir, entry);
    let id;
    try {
      id = await client.createDraft(article.title);
    } catch (error) {
      if (error.code === 'ZHIHU_BEFORE_CREATE') {
        entry.phase = 'selected';
        await saveEntry(dir, entry);
      }
      throw error;
    }
    entry.url = zhihuUrl(id, false);
    entry.draft_id = id;
    await saveEntry(dir, entry);
  } else if (entry.phase === 'drafted') {
    const current = await client.inspect(entry.draft_id);
    checkSnapshot(current, entry.draft_id, { owner: true, published: false });
    if (entry.remote_content_hash && entry.remote_content_hash !== current.fingerprint) {
      throw new CliError('知乎远端草稿内容已变化，请核对后用 adopt 更新记录');
    }
    if (entry.output_hash === previewHash && await client.matches(current, article)) return entry;
  }
  entry.phase = 'creating';
  await saveEntry(dir, entry);
  const verified = await client.writeDraft(entry.draft_id, article, { update: false });
  checkSnapshot(verified, entry.draft_id, { owner: true, published: false });
  if (!await client.matches(verified, article)) throw new CliError('知乎草稿回读与预览不一致');
  entry.phase = 'drafted';
  entry.output_hash = previewHash;
  entry.remote_content_hash = verified.fingerprint;
  entry.images = imageKeys(verified);
  await saveEntry(dir, entry);
  return entry;
}

export async function runZhihuOperation({ dir, entry, client, article, action, sourceUrl, previewHash, remoteId }) {
  if (action === 'adopt') return adopt({ dir, entry, client, remoteId, sourceUrl });
  if (!previewHash || !article) throw new CliError('知乎远端操作需要有效预览');
  if (!['draft', 'publish', 'update'].includes(action)) throw new CliError('未知的知乎操作');

  const update = action === 'update';
  if (entry.phase === 'publishing' || entry.phase === 'republishing') {
    const id = entry.article_id ?? entry.draft_id;
    if (entry.pending_output_hash !== previewHash) throw new CliError('此前公开提交待核对，请使用 status 查看后用 adopt 恢复记录');
    const current = await client.inspect(id, { publicOnly: true });
    if (current?.published && imagesMatch(entry, current) && await client.matches(current, article)) {
      checkSnapshot(current, id, { published: true });
      return finish(dir, entry, current, previewHash);
    }
    throw new CliError(`此前公开提交待核对，请在知乎查看 ${zhihuUrl(id)}，核对后使用 adopt`);
  }

  if (action === 'publish' && entry.phase === 'published') return entry;
  const priorImages = entry.images;
  if (update) {
    if (entry.phase !== 'published' || !entry.article_id || !entry.remote_content_hash) {
      throw new CliError('知乎更新需要已登记、已回读的正式文章');
    }
    const current = await client.inspect(entry.article_id, { publicOnly: true });
    checkSnapshot(current, entry.article_id, { published: true });
    if (current.fingerprint !== entry.remote_content_hash) {
      throw new CliError('知乎远端已发布正文发生变化，请核对后用 adopt 更新记录');
    }
    if (entry.output_hash === previewHash && await client.matches(current, article)) return entry;
    const verified = await client.writeDraft(entry.article_id, article, { update: true });
    checkSnapshot(verified, entry.article_id, { owner: true, published: true });
    if (!await client.matches(verified, article)) throw new CliError('知乎更新稿与预览不一致');
    entry.images = imageKeys(verified);
  } else {
    await stage({ dir, entry, client, article, previewHash });
    if (action === 'draft') return entry;
  }

  const id = update ? entry.article_id : entry.draft_id;
  entry.phase = update ? 'republishing' : 'publishing';
  entry.pending_output_hash = previewHash;
  await saveEntry(dir, entry);
  let verified;
  try {
    verified = await client.publish(id, article, { update });
  } catch (err) {
    if (err.code === 'ZHIHU_RATE_LIMIT') {
      entry.phase = update ? 'published' : 'drafted';
      entry.pending_output_hash = null;
      if (update) entry.images = priorImages;
      await saveEntry(dir, entry);
    }
    throw err;
  }
  checkSnapshot(verified, id, { published: true });
  if (!imagesMatch(entry, verified) || !await client.matches(verified, article)) throw new CliError('知乎正式页与预览不一致，发布结果待核对');
  return finish(dir, entry, verified, previewHash);
}
