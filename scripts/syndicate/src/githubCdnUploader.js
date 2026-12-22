// 图床适配器：把本地 PNG 推到独立 GitHub 仓库，返回 jsDelivr CDN 公开 URL。
// 符合 upload(localPath, sha) → publicUrl 接口，可被其它图床适配器替换。
//
// 为什么独立仓库：图片只服务掘金外发，不进 LastStand 仓库/页面；jsDelivr 对 GitHub
// 仓库提供全球 CDN，国内可达（实测 cdn.jsdelivr.net/gh/... 返回 200）。
// 用 sha 命名 → URL 稳定、重复发布不堆图；按 sha 幂等推送。

import { execFile } from 'node:child_process';
import { copyFile, mkdir, access, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_REPO = 'AmatsuZero/LastStand-assets';
export const CDN_PREFIX = 'https://cdn.jsdelivr.net/gh/';

async function exists(p) {
  try { await access(p); return true; } catch { return false; }
}

/**
 * 创建 uploader：upload(localPath, sha) → publicUrl。
 * opts: { repo, branch, user, token, cwd } —— cwd 为临时克隆目录的父目录。
 * 用 HTTPS + token 克隆（避免在 CI/无 ssh 环境依赖 ssh key）。
 */
export function createGithubCdnUploader({
  repo = DEFAULT_REPO,
  branch = 'main',
  token = process.env.GITHUB_TOKEN,
  cwd,
} = {}) {
  if (!token) throw new Error('GitHub CDN 上传需要 GITHUB_TOKEN（仓库写权限）');
  const repoUrl = `https://x-access-token:${token}@github.com/${repo}.git`;
  let initPromise;

  async function ensureRepo() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const dir = path.join(cwd, 'assets-repo');
      if (await exists(path.join(dir, '.git'))) {
        // 已有克隆：拉取远端（首次初始化后 origin/<branch> 已存在）。
        await execFileAsync('git', ['fetch', 'origin', branch], { cwd: dir });
        await execFileAsync('git', ['reset', '--hard', `origin/${branch}`], { cwd: dir });
      } else {
        // 新仓库可能为空（无 main 分支）：clone 空仓库不会建立分支，需 init + 首次提交。
        await mkdir(dir, { recursive: true });
        try {
          await execFileAsync('git', ['clone', '--depth', '1', '--branch', branch, repoUrl, dir], { cwd });
        } catch {
          // 空仓库：git init，配置远端，建一个初始提交并推送建立分支。
          await execFileAsync('git', ['init', '-b', branch], { cwd: dir });
          await execFileAsync('git', ['remote', 'add', 'origin', repoUrl], { cwd: dir });
          await writeFile(path.join(dir, '.gitkeep'), '');
          await execFileAsync('git', ['add', '.gitkeep'], { cwd: dir });
          await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
          await execFileAsync('git', ['push', '-u', 'origin', branch], { cwd: dir });
        }
      }
      await execFileAsync('git', ['config', 'user.email', 'syndicate@local'], { cwd: dir });
      await execFileAsync('git', ['config', 'user.name', 'syndicate'], { cwd: dir });
      return dir;
    })();
    return initPromise;
  }

  return {
    async upload(localPath, sha) {
      const dir = await ensureRepo();
      const fileName = `${sha}.png`;
      const target = path.join(dir, fileName);
      // 幂等：sha 已存在则跳过提交，URL 不变。
      if (!(await exists(target))) {
        await copyFile(localPath, target);
        await execFileAsync('git', ['add', fileName], { cwd: dir });
        // 没有变化时不产生空提交（git commit 会失败，忽略即可）。
        try {
          await execFileAsync('git', ['commit', '-m', `add ${fileName}`], { cwd: dir });
        } catch { /* nothing to commit */ }
        await execFileAsync('git', ['push', 'origin', branch], { cwd: dir });
      }
      return `${CDN_PREFIX}${repo}@${branch}/${fileName}`;
    },
  };
}
