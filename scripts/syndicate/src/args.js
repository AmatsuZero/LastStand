// CLI 输入校验：纯函数，便于单测；不读状态文件、不碰远端。
// 任何 --* 参数必须显式列在白名单里，否则拒绝。拼写错误（如 --dry-run）
// 绝不能被当成"非 --yes 参数"过滤掉后静默发布。

export class CliError extends Error {}

// 设计 v4 §4.2：掘金 draft create 必填 title/category/至少 1 个 tag，
// --brief 实测需 50–100 字。select 提供显式 overrides 入口，否则整条链路
// 在 publish --yes 的 draft create 处必然失败（导出模板只有正文，无 H1 可推断标题）。
export const SELECT_OVERRIDE_FLAGS = ['--brief', '--title', '--category', '--tags', '--cover'];

export const WECHAT_SELECT_FLAGS = ['--title', '--digest', '--author', '--cover', '--cover-bg', '--cover-prompt'];
export const WECHAT_PREVIEW_FLAGS = ['--cover-provider', '--regen-cover'];
export const WECHAT_DEFAULT_AUTHOR = '主线程之外';
export const WECHAT_TITLE_MAX = 64;
export const WECHAT_DIGEST_MAX = 120;
export const WECHAT_COVER_PROVIDERS = ['auto', 'mflux', 'gradient'];
export const X_SELECT_FLAGS = ['--title', '--cover'];
export const XHS_SELECT_FLAGS = [
  '--title', '--cover-title', '--subtitle', '--font', '--theme',
  '--keep-style', '--no-keep-style', '--cover', '--cover-bg', '--cover-prompt',
];
export const XHS_PREVIEW_FLAGS = ['--cover-provider', '--regen-cover'];
export const XHS_FONTS = [
  'system-v1', 'source-han-serif-v1', 'huiwen-genwanmin-v1',
  'hanchan-fangkai-v1', 'tsanger-jinkai-v1', 'dy-mingb-v1',
];
export const XHS_THEMES = [
  'default', 'gray', 'cream', 'green', 'blue', 'pink', 'dark-blue', 'dark-green',
];
export const XHS_DEFAULT_FONT = 'system-v1';
export const XHS_DEFAULT_THEME = 'default';

const XHS_SELECT_VALUE_FLAGS = XHS_SELECT_FLAGS.filter((f) => f !== '--keep-style' && f !== '--no-keep-style');

const PLATFORMS = ['juejin', 'zhihu', 'wechat', 'x', 'xhs'];

// 每个命令允许的标志。空数组表示该命令不接受任何标志。
const ALLOWED_FLAGS = {
  select: SELECT_OVERRIDE_FLAGS,
  preview: [],
  publish: ['--yes', '--update'],
  status: ['--check'],
  draft: [],
  adopt: [],
};

// 需要取值的标志（与布尔标志区分）。
const VALUE_FLAGS = {
  select: SELECT_OVERRIDE_FLAGS,
  preview: [],
  publish: [],
  status: [],
};

const ALL_VALUE_FLAGS = {
  select: [...new Set([...SELECT_OVERRIDE_FLAGS, ...WECHAT_SELECT_FLAGS, ...X_SELECT_FLAGS, ...XHS_SELECT_VALUE_FLAGS])],
  preview: ['--cover-provider'],
};

function allowedFlagsFor(cmd, platform) {
  if (platform === 'wechat') {
    if (cmd === 'select') return WECHAT_SELECT_FLAGS;
    if (cmd === 'preview') return WECHAT_PREVIEW_FLAGS;
    if (cmd === 'publish') return [];
  }
  if (platform === 'zhihu' && cmd === 'select') {
    return ['--title'];
  }
  if (platform === 'x') {
    if (cmd === 'select') return X_SELECT_FLAGS;
    if (cmd === 'publish') return [];
  }
  if (platform === 'xhs') {
    if (cmd === 'select') return XHS_SELECT_FLAGS;
    if (cmd === 'preview') return XHS_PREVIEW_FLAGS;
    if (cmd === 'publish') return [];
  }
  return ALLOWED_FLAGS[cmd] ?? [];
}

function valueFlagsFor(cmd, platform) {
  if (platform === 'wechat') {
    if (cmd === 'select') return WECHAT_SELECT_FLAGS;
    if (cmd === 'preview') return ['--cover-provider'];
  }
  if (platform === 'zhihu' && cmd === 'select') {
    return ['--title'];
  }
  if (platform === 'x' && cmd === 'select') {
    return X_SELECT_FLAGS;
  }
  if (platform === 'xhs') {
    if (cmd === 'select') return XHS_SELECT_VALUE_FLAGS;
    if (cmd === 'preview') return ['--cover-provider'];
  }
  return VALUE_FLAGS[cmd] ?? [];
}

/**
 * 解析命令参数：先拒绝未知标志，再返回位置参数、标志与取值。
 * 未知标志一律抛错；取值缺失（或取到下个标志）也抛错，避免静默吞掉。
 * 对没有取值标志的命令，返回对象仍只有 { flags, positionals }，保持既有调用形状。
 * @returns {{ flags: string[], positionals: string[], values?: Record<string,string>, platform?: string }}
 */
export function parseCommandArgs(cmd, args = []) {
  let platform;
  const remaining = [];
  const allValueFlags = ALL_VALUE_FLAGS[cmd] ?? [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--platform' && Object.hasOwn(ALLOWED_FLAGS, cmd)) {
      if (platform) throw new CliError('重复指定 --platform');
      platform = args[++i];
      if (!PLATFORMS.includes(platform)) {
        throw new CliError('平台必须是 juejin、zhihu、wechat、x 或 xhs');
      }
      continue;
    }
    remaining.push(a);
    if (allValueFlags.includes(a) && i + 1 < args.length && typeof args[i + 1] === 'string' && !args[i + 1].startsWith('--')) {
      remaining.push(args[++i]);
    }
  }

  const effectivePlatform = platform ?? 'juejin';
  const allowed = allowedFlagsFor(cmd, effectivePlatform);
  const valueFlags = valueFlagsFor(cmd, effectivePlatform);
  const flags = [];
  const values = {};
  const positionals = [];

  for (let i = 0; i < remaining.length; i++) {
    const a = remaining[i];
    if (typeof a === 'string' && a.startsWith('--')) {
      if (effectivePlatform === 'wechat' && cmd === 'publish' && (a === '--yes' || a === '--update')) {
        throw new CliError(`微信公众号 v1 仅支持推送到草稿箱，不支持 ${a}（请改用 draft）`);
      }
      if (effectivePlatform === 'x' && cmd === 'publish' && (a === '--yes' || a === '--update')) {
        throw new CliError(`X Articles v1 仅支持推送到草稿箱，不支持 ${a}（请改用 draft，预览后人工点发布）`);
      }
      if (effectivePlatform === 'xhs' && cmd === 'publish' && (a === '--yes' || a === '--update')) {
        throw new CliError(`小红书长文 v1 仅支持推送到草稿箱，不支持 ${a}（请改用 draft，预览后人工点发布）`);
      }
      if (!allowed.includes(a)) {
        if (effectivePlatform === 'zhihu' && cmd === 'select') {
          throw new CliError(`知乎 select 不接受 ${a}`);
        }
        const hint = allowed.length
          ? `有效标志: ${allowed.join(', ')}`
          : '该命令不接受标志';
        throw new CliError(`${cmd} 不识别的标志: ${a}（${hint}）`);
      }
      flags.push(a);
      if (valueFlags.includes(a)) {
        const value = remaining[i + 1];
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

  if ((cmd === 'draft' || cmd === 'adopt') && !['zhihu', 'wechat', 'x', 'xhs'].includes(platform)) {
    throw new CliError(`${cmd} 用于知乎、微信公众号、X Articles 或小红书，请指定 --platform zhihu、wechat、x 或 xhs`);
  }
  if ((effectivePlatform === 'wechat' || effectivePlatform === 'xhs') && cmd === 'preview' && values['cover-provider'] !== undefined) {
    if (!WECHAT_COVER_PROVIDERS.includes(values['cover-provider'])) {
      throw new CliError(
        `--cover-provider 必须是 ${WECHAT_COVER_PROVIDERS.join(' | ')}，收到: ${values['cover-provider']}`,
      );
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

/** 校验公众号草稿 appmsgid：仅接受 1–25 位非零开头的纯数字，绝不接受含 token= 的 URL。 */
export function parseWechatAppMsgId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!/^[1-9]\d{0,24}$/.test(id)) {
    throw new CliError(`无效的微信公众号草稿 ID: ${value}（需为 1–25 位非零开头纯数字）`);
  }
  return id;
}

/** 解析 X Articles ID 或 URL（edit/article/status 链接），返回纯数字 ID 字符串。 */
export function parseXArticleId(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (/^[1-9]\d{9,24}$/.test(raw)) return raw;
  const m = /^https:\/\/(?:x|twitter)\.com\/(?:compose\/articles\/edit\/|[^/]+\/(?:article|status)\/)([1-9]\d{9,24})(?:[/?#]|$)/i.exec(raw);
  if (m) return m[1];
  throw new CliError(`无效的 X Articles ID 或链接: ${value}`);
}

export const xEditUrl = (id) => `https://x.com/compose/articles/edit/${parseXArticleId(id)}`;

/** 把微信 select 的标志取值规范化为 entry.overrides，缺省 author 默认「主线程之外」。 */
export function wechatOverridesFromFlags(values = {}) {
  const overrides = {};
  if (typeof values.title === 'string' && values.title.trim()) overrides.title = values.title.trim();
  if (typeof values.digest === 'string' && values.digest.trim()) overrides.digest = values.digest.trim();
  overrides.author = typeof values.author === 'string' && values.author.trim()
    ? values.author.trim()
    : WECHAT_DEFAULT_AUTHOR;
  if (typeof values.cover === 'string' && values.cover.trim()) overrides.cover = values.cover.trim();
  if (typeof values['cover-bg'] === 'string' && values['cover-bg'].trim()) overrides.cover_bg = values['cover-bg'].trim();
  if (typeof values['cover-prompt'] === 'string' && values['cover-prompt'].trim()) {
    overrides.cover_prompt = values['cover-prompt'].trim();
  }
  return overrides;
}

/** 按 Unicode 码点校验微信标题（<= 64）与摘要（<= 120），绝不做静默截断。 */
export function validateWechatOverrides(overrides = {}) {
  const issues = [];
  if (overrides.title !== undefined) {
    if (typeof overrides.title !== 'string' || !overrides.title.trim()) {
      issues.push('overrides.title 不能为空');
    } else {
      const len = [...overrides.title].length;
      if (len > WECHAT_TITLE_MAX) {
        issues.push(`overrides.title 长度 ${len} 字，不能超过 ${WECHAT_TITLE_MAX} 字`);
      }
    }
  }
  if (overrides.digest !== undefined) {
    if (typeof overrides.digest !== 'string') {
      issues.push('overrides.digest 须为字符串');
    } else {
      const len = [...overrides.digest].length;
      if (len > WECHAT_DIGEST_MAX) {
        issues.push(`overrides.digest 长度 ${len} 字，不能超过 ${WECHAT_DIGEST_MAX} 字`);
      }
    }
  }
  if (overrides.author !== undefined && (typeof overrides.author !== 'string' || !overrides.author.trim())) {
    issues.push('overrides.author 不能为空');
  }
  return issues;
}

/** 校验小红书长文草稿 UUID：仅接受标准小写 UUID，拒绝带账号前缀或大写/畸形格式。 */
export function parseXhsDraftUuid(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    throw new CliError(`无效的小红书草稿 UUID: ${value}`);
  }
  return id;
}

/** 把小红书 select 的标志取值规范化为 entry.overrides，补全 font/theme/keep_style 默认值。 */
export function xhsOverridesFromFlags(flags = [], values = {}) {
  const flagList = Array.isArray(flags) ? flags : [];
  const hasKeepStyle = flagList.includes('--keep-style');
  const hasNoKeepStyle = flagList.includes('--no-keep-style');
  if (hasKeepStyle && hasNoKeepStyle) {
    throw new CliError('--keep-style 与 --no-keep-style 互斥，请只指定其一');
  }
  const overrides = {};
  if (typeof values.title === 'string' && values.title.trim()) overrides.title = values.title.trim();
  if (typeof values['cover-title'] === 'string' && values['cover-title'].trim()) {
    overrides.cover_title = values['cover-title'].trim();
  }
  if (typeof values.subtitle === 'string' && values.subtitle.trim()) overrides.subtitle = values.subtitle.trim();
  overrides.font = typeof values.font === 'string' && values.font.trim()
    ? values.font.trim()
    : XHS_DEFAULT_FONT;
  overrides.theme = typeof values.theme === 'string' && values.theme.trim()
    ? values.theme.trim()
    : XHS_DEFAULT_THEME;
  overrides.keep_style = hasNoKeepStyle ? false : true;
  if (typeof values.cover === 'string' && values.cover.trim()) overrides.cover = values.cover.trim();
  if (typeof values['cover-bg'] === 'string' && values['cover-bg'].trim()) overrides.cover_bg = values['cover-bg'].trim();
  if (typeof values['cover-prompt'] === 'string' && values['cover-prompt'].trim()) {
    overrides.cover_prompt = values['cover-prompt'].trim();
  }
  return overrides;
}

/** 校验小红书长文 overrides：字体、主题、keep_style 与非空标题/封面标题。 */
export function validateXhsOverrides(overrides = {}) {
  const o = overrides ?? {};
  const issues = [];
  if (o.title !== undefined && (typeof o.title !== 'string' || !o.title.trim())) {
    issues.push('overrides.title 不能为空');
  }
  if (o.cover_title !== undefined && (typeof o.cover_title !== 'string' || !o.cover_title.trim())) {
    issues.push('overrides.cover_title 不能为空');
  }
  if (o.font !== undefined && (typeof o.font !== 'string' || !XHS_FONTS.includes(o.font))) {
    issues.push(`overrides.font 必须是 ${XHS_FONTS.join(' | ')}，收到: ${o.font}`);
  }
  if (o.theme !== undefined && (typeof o.theme !== 'string' || !XHS_THEMES.includes(o.theme))) {
    issues.push(`overrides.theme 必须是 ${XHS_THEMES.join(' | ')}，收到: ${o.theme}`);
  }
  if (o.keep_style !== undefined && typeof o.keep_style !== 'boolean') {
    issues.push('overrides.keep_style 须为布尔值');
  }
  return issues;
}
