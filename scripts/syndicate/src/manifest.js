import { readFile, readdir, writeFile, rename, mkdir, open } from 'node:fs/promises';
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
    remote_content_hash: null, previous_article_id: null, images: {}, overrides,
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

// status 用：列出目录下所有 .json 状态文件。解析失败不抛出，而是随条目返回
// error，让 status --check 能逐条报告 schema 非法而不是整体崩掉。
export async function listEntries(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const out = [];
  for (const file of names.filter((n) => n.endsWith('.json')).sort()) {
    const full = path.join(dir, file);
    const id = file.slice(0, -'.json'.length);
    try {
      out.push({ id, file: full, entry: JSON.parse(await readFile(full, 'utf8')) });
    } catch (err) {
      out.push({ id, file: full, entry: null, error: err });
    }
  }
  return out;
}
