// CLI 输入校验：纯函数，便于单测；不读状态文件、不碰远端。
// 任何 --* 参数必须显式列在白名单里，否则拒绝。拼写错误（如 --dry-run）
// 绝不能被当成"非 --yes 参数"过滤掉后静默发布。

export class CliError extends Error {}

// 设计 v4 §4.2：掘金 draft create 必填 title/category/至少 1 个 tag，
// --brief 实测需 50–100 字。select 提供显式 overrides 入口，否则整条链路
// 在 publish --yes 的 draft create 处必然失败（导出模板只有正文，无 H1 可推断标题）。
export const SELECT_OVERRIDE_FLAGS = ['--brief', '--title', '--category', '--tags', '--cover'];

// 每个命令允许的标志。空数组表示该命令不接受任何标志。
const ALLOWED_FLAGS = {
  select: SELECT_OVERRIDE_FLAGS,
  preview: [],
  publish: ['--yes', '--update'],
  status: ['--check'],
  draft: [],
  adopt: [],
};

// 需要取值的标志（与布尔标志区分）。只有 select 的 overrides 标志取值。
const VALUE_FLAGS = {
  select: SELECT_OVERRIDE_FLAGS,
  preview: [],
  publish: [],
  status: [],
};

/**
 * 解析命令参数：先拒绝未知标志，再返回位置参数、标志与取值。
 * 未知标志一律抛错；取值缺失（或取到下个标志）也抛错，避免静默吞掉。
 * 对没有取值标志的命令，返回对象仍只有 { flags, positionals }，保持既有调用形状。
 * @returns {{ flags: string[], positionals: string[], values?: Record<string,string> }}
 */
export function parseCommandArgs(cmd, args = []) {
  const allowed = ALLOWED_FLAGS[cmd] ?? [];
  const valueFlags = VALUE_FLAGS[cmd] ?? [];
  const flags = [];
  const values = {};
  const positionals = [];
  let platform;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--platform' && Object.hasOwn(ALLOWED_FLAGS, cmd)) {
      if (platform) throw new CliError('重复指定 --platform');
      platform = args[++i];
      if (platform !== 'juejin' && platform !== 'zhihu') {
        throw new CliError('平台必须是 juejin 或 zhihu');
      }
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--')) {
      if (!allowed.includes(a)) {
        const hint = allowed.length
          ? `有效标志: ${allowed.join(', ')}`
          : '该命令不接受标志';
        throw new CliError(`${cmd} 不识别的标志: ${a}（${hint}）`);
      }
      flags.push(a);
      if (valueFlags.includes(a)) {
        const value = args[i + 1];
        if (typeof value !== 'string' || value.startsWith('--')) {
          throw new CliError(`${cmd} 标志 ${a} 缺少取值`);
        }
        values[a.slice(2)] = value;
        i++; // 取值不是位置参数
      }
    } else {
      positionals.push(a);
    }
  }
  if ((cmd === 'draft' || cmd === 'adopt') && platform !== 'zhihu') {
    throw new CliError(`${cmd} 用于知乎，请指定 --platform zhihu`);
  }
  if (platform === 'zhihu' && cmd === 'select') {
    for (const flag of flags) {
      if (flag !== '--title') throw new CliError(`知乎 select 不接受 ${flag}`);
    }
  }
  const limit = cmd === 'status' ? 0 : cmd === 'adopt' ? 2 : 1;
  if (positionals.length > limit) throw new CliError(`${cmd} 的位置参数过多`);
  const result = { flags, positionals };
  if (valueFlags.length) result.values = values;
  if (platform) result.platform = platform;
  return result;
}

export function resolvePublishMode(flags) {
  const yes = flags.includes('--yes');
  const update = flags.includes('--update');
  if (yes && update) throw new CliError('--update 与 --yes 互斥：更新用 --update，首次发布用 --yes');
  if (yes) return 'publish';
  if (update) return 'update';
  return 'dry-run';
}

/** 把 select 的标志取值规范化为 entry.overrides（tags 拆成数组供 CLI join）。 */
export function overridesFromFlags(values = {}) {
  const overrides = {};
  if (typeof values.title === 'string' && values.title.trim()) overrides.title = values.title.trim();
  if (typeof values.brief === 'string' && values.brief.trim()) overrides.brief = values.brief.trim();
  if (typeof values.category === 'string' && values.category.trim()) overrides.category = values.category.trim();
  if (typeof values.cover === 'string' && values.cover.trim()) overrides.cover = values.cover.trim();
  if (typeof values.tags === 'string') {
    const tags = values.tags.split(',').map((t) => t.trim()).filter(Boolean);
    if (tags.length) overrides.tags = tags;
  }
  return overrides;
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
  const o = entry?.overrides ?? {};
  const brief = o.brief;
  if (typeof brief !== 'string' || !brief.trim()) {
    issues.push('overrides.brief 未设置（首次真发必填，50–100 字）');
  } else if (brief.length < BRIEF_MIN || brief.length > BRIEF_MAX) {
    // 用原始长度：这才是真正传给掘金 CLI --brief 的值。
    issues.push(`overrides.brief 长度 ${brief.length} 字，需 ${BRIEF_MIN}–${BRIEF_MAX} 字`);
  }
  if (typeof o.title !== 'string' || !o.title.trim()) {
    issues.push('overrides.title 未设置（首次真发必填）');
  }
  if (typeof o.category !== 'string' || !o.category.trim()) {
    issues.push('overrides.category 未设置（首次真发必填）');
  }
  if (!Array.isArray(o.tags) || !o.tags.length || o.tags.some((t) => typeof t !== 'string' || !t.trim())) {
    issues.push('overrides.tags 至少一项有效标签（首次真发必填）');
  }
  return issues;
}
