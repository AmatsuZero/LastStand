import { readFile, writeFile, rename, mkdir, open } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export function makeId() {
  return `synd-${randomBytes(4).toString('hex')}`;
}

export function createEntry({ id, source, overrides = {} }) {
  return {
    version: 1, id, source, phase: 'selected', nonce: null,
    draft_id: null, article_id: null, url: null,
    output_hash: null, meta_hash: null, pending_output_hash: null,
    remote_content_hash: null, images: {}, overrides,
  };
}

const entryPath = (dir, id) => path.join(dir, `${id}.json`);

// 设计 v4 §6：fsync(tmp) → rename → fsync(dir)。只 rename 不刷目录项，
// 断电后可能丢掉这次改名，状态回退到旧值并触发重复发文。
async function fsyncPath(target) {
  const handle = await open(target, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function saveEntry(dir, entry) {
  await mkdir(dir, { recursive: true });
  const finalPath = entryPath(dir, entry.id);
  const tmp = `${finalPath}.tmp`;
  const text = JSON.stringify(entry, null, 2) + '\n';
  await writeFile(tmp, text, 'utf8');
  await fsyncPath(tmp);
  await rename(tmp, finalPath);
  await fsyncPath(dir);
}

export async function loadEntry(dir, id) {
  return JSON.parse(await readFile(entryPath(dir, id), 'utf8'));
}
