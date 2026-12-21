// 掘金审核拒稿后的主题级改写（产物层，源文件不动）。
// 背景：两篇已发文章被掘金判「涉及敏感话题」下线（404），根因不是公司名脱敏
// （脱敏正常工作），而是主题本身——一篇围绕翻墙工具/机场订阅/跨境链路，一篇
// 有「一比一还原比赛现场会被告侵权」的断章取义风险。按用户确认的口径，在发布
// 产物层把敏感外壳换成中性技术表述、删掉纯翻墙小节，保留技术内核。
// 按 permalink 片段精确匹配，只作用于这两篇，不误伤其他文章的「代理/内网」技术语境。

const REWRITES = [
  {
    match: 'network-proxy-gradle-troubleshooting',
    // 删掉第 3、4 节（chatgpt 命令 / ChatGPT 桌面端重连）——纯翻墙场景。
    dropSections: [/### 3\. [\s\S]*?(?=### 5\.)/],
    replace: [
      [/Clash Verge Rev（混合端口 7897）/g, '本地代理客户端（混合端口 7897）'],
      [/两个机场订阅/g, '两套代理配置'],
      [/某订阅只有 1 个真实节点，对 GitHub 链路极差（18 B\/s，HTTP\/1\.1 也失败，不是协议 \/ 配置问题）/g,
        '某条链路对 GitHub 极差（18 B/s，HTTP/1.1 也失败，不是协议 / 配置问题）'],
      [/换另一订阅（多节点日本线路），实测/g, '换用另一条链路（多出口），实测'],
      [/机场共享 IP 被 OpenAI 封禁（IP 级）/g, '共享出口 IP 被目标服务限制（IP 级）'],
      [/免费机场无解，需付费 \/ 住宅 IP/g, '共享出口受限，需独立出口'],
      [/切到新订阅后，旧订阅时期配的自定义规则全丢（新订阅 rules 是空模板）/g,
        '切换配置后，之前配的自定义规则全丢（新配置 rules 是空模板）'],
      [/两个订阅都补规则/g, '两套配置都补规则'],
      [/不同订阅策略组名不同/g, '不同配置策略组名不同'],
      [/ChatGPT 桌面端：免费机场被封，需付费 \/ 住宅 IP；\n/g, ''],
      [/换 Clash 订阅 = 自定义规则可能全丢（每订阅一套规则）/g,
        '切换代理配置 = 自定义规则可能全丢（每套配置一套规则）'],
      [/GUI 应用不走 Clash，走终端继承的环境变量/g, 'GUI 应用不走代理，走终端继承的环境变量'],
      [/Clash 规则需在 UI 里「重新应用」一次/g, '代理规则需在客户端「重新应用」一次'],
      [/跨境链路/g, '公网链路'],
      [/（`192\.168\.0\.0\/16` 网段内）/g, '（内网网段）'],
      [/192\.168\.0\.0\/16/g, '内网网段'],
      [/192\.168\.75\.x/g, '内网地址'],
      [/Gradle `nonProxyHosts` 目前只含 `\*\.corp\.example\.com`/g, 'Gradle `nonProxyHosts` 目前只含内网域名'],
    ],
  },
  {
    match: '/posts/cocostennis/part-three/',
    replace: [
      [/但这就涉及版权问题了，这么做差不多就是把比赛现场一比一还原了，这个是会被告侵权的。/g,
        '但一比一还原直播画面涉及赛事版权授权，需要额外的合规评估，这条路我们没有走。'],
    ],
  },
];

/**
 * 按 permalink 对特定文章做主题级改写。其他文章原样返回。
 */
export function sanitizeSensitiveTopics(text, permalink = '') {
  if (typeof text !== 'string' || !permalink) return text;
  const rule = REWRITES.find((r) => permalink.includes(r.match));
  if (!rule) return text;
  let out = text;
  for (const re of rule.dropSections ?? []) out = out.replace(re, '');
  for (const [re, to] of rule.replace) out = out.replace(re, to);
  return out;
}
