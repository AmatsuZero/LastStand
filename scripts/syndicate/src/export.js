import { copyFile, readFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const defaultRun = promisify(execFile);

// 唯一的命令构造来源：返回结构化 spec，避免 shell 字符串拼接带来的注入面。
export function buildExportCommand({ out }) {
  return {
    cmd: 'hugo',
    args: ['--config', 'hugo.toml,scripts/syndicate/hugo-export.toml', '-d', out],
  };
}

export async function exportArticles({ root, out }, run = defaultRun) {
  const layout = path.join(root, 'layouts/index.spike.json');
  await copyFile(path.join(root, 'scripts/syndicate/src/export-template.json'), layout);
  try {
    const { cmd, args } = buildExportCommand({ out });
    await run(cmd, args, { cwd: root });
    return JSON.parse(await readFile(path.join(out, 'spike.json'), 'utf8'));
  } finally {
    await rm(layout, { force: true }); // 绝不残留到生产构建
  }
}
