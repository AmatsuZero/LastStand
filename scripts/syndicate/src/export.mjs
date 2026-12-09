import { copyFile, readFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const run = promisify(execFile);

export function buildExportCommand({ root, out }) {
  return `hugo --config hugo.toml,scripts/syndicate/hugo-export.toml -d ${out}`;
}

export async function exportArticles({ root, out }) {
  const layout = path.join(root, 'layouts/index.spike.json');
  await copyFile(path.join(root, 'scripts/syndicate/src/export-template.json'), layout);
  try {
    await run('hugo', ['--config', 'hugo.toml,scripts/syndicate/hugo-export.toml', '-d', out], { cwd: root });
    return JSON.parse(await readFile(path.join(out, 'spike.json'), 'utf8'));
  } finally {
    await rm(layout, { force: true }); // 绝不残留到生产构建
  }
}
