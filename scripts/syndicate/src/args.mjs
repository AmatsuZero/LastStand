// CLI 输入校验：纯函数，便于单测；不读状态文件、不碰远端。
// 任何 --* 参数必须显式列在白名单里，否则拒绝。拼写错误（如 --dry-run）
// 绝不能被当成"非 --yes 参数"过滤掉后静默发布。

export class CliError extends Error {}

// 每个命令允许的标志。空数组表示该命令不接受任何标志。
const ALLOWED_FLAGS = {
  select: [],
  preview: [],
  publish: ['--yes'],
  status: ['--check'],
};

/**
 * 解析命令参数：先拒绝未知标志，再返回位置参数与标志。
 * @returns {{ flags: string[], positionals: string[] }}
 */
export function parseCommandArgs(cmd, args = []) {
  const allowed = ALLOWED_FLAGS[cmd] ?? [];
  const flags = args.filter((a) => typeof a === 'string' && a.startsWith('--'));
  const unknown = flags.filter((f) => !allowed.includes(f));
  if (unknown.length) {
    const hint = allowed.length
      ? `有效标志: ${allowed.join(', ')}`
      : '该命令不接受标志';
    throw new CliError(`${cmd} 不识别的标志: ${unknown.join(', ')}（${hint}）`);
  }
  return {
    flags,
    positionals: args.filter((a) => !String(a).startsWith('--')),
  };
}

// 设计 v4 §4.2：掘金 --brief 实测需 50–100 字，短了/超了都会被 createDraft 拒绝。
export const BRIEF_MIN = 50;
export const BRIEF_MAX = 100;

/**
 * 真发前校验必填 overrides。必须在 publishEntry 写 creating+nonce 之前调用：
 * 否则 createDraft 被拒后磁盘留下脏状态，重跑会走 nonce 认领路径。
 * @returns {string[]} 问题列表，空数组表示通过。
 */
export function validateOverrides(entry) {
  const issues = [];
  const brief = entry?.overrides?.brief;
  if (typeof brief !== 'string' || !brief.trim()) {
    issues.push('overrides.brief 未设置（首次真发必填，50–100 字）');
    return issues;
  }
  // 用原始长度：这才是真正传给掘金 CLI --brief 的值。
  if (brief.length < BRIEF_MIN || brief.length > BRIEF_MAX) {
    issues.push(`overrides.brief 长度 ${brief.length} 字，需 ${BRIEF_MIN}–${BRIEF_MAX} 字`);
  }
  return issues;
}
