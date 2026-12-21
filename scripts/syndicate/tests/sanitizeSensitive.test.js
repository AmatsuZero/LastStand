import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeSensitiveTopics } from '../src/sanitizeSensitive.js';

test('网络/代理/Gradle：删翻墙小节、替换敏感词', () => {
  const input = [
    '- Clash Verge Rev（混合端口 7897），全局代理在 ~/.zshenv；',
    '- 两个机场订阅；',
    '### 3. ~/.zshrc 里 chatgpt 命令报错',
    'chatgpt 命令的内容',
    '### 4. ChatGPT 桌面端「正在重新连接」',
    'ChatGPT 内容',
    '### 5. git clone GitHub 失败',
    '机场共享 IP 被 OpenAI 封禁（IP 级）。免费机场无解，需付费 / 住宅 IP。',
    '换 Clash 订阅 = 自定义规则可能全丢（每订阅一套规则）。',
    '在跨境链路上容易因 RESET 中断。',
    '192.168.0.0/16 网段和 192.168.75.x。',
  ].join('\n');
  const out = sanitizeSensitiveTopics(input, 'https://amatsuzero.github.io/LastStand/posts/ugreen-notes/network-proxy-gradle-troubleshooting/');
  assert.match(out, /本地代理客户端（混合端口 7897）/);
  assert.match(out, /两套代理配置/);
  assert.match(out, /共享出口 IP 被目标服务限制（IP 级）/);
  assert.match(out, /公网链路/);
  assert.match(out, /内网网段/);
  assert.doesNotMatch(out, /chatgpt 命令报错/);
  assert.doesNotMatch(out, /ChatGPT 桌面端/);
  assert.doesNotMatch(out, /Clash|机场|跨境|住宅 IP|192\.168/);
});

test('3D球场项目(三)：侵权表述改版权合规', () => {
  const input = '理论上这个技术是可行的，但这就涉及版权问题了，这么做差不多就是把比赛现场一比一还原了，这个是会被告侵权的。';
  const out = sanitizeSensitiveTopics(input, 'https://amatsuzero.github.io/LastStand/posts/cocostennis/part-three/');
  assert.match(out, /赛事版权授权/);
  assert.doesNotMatch(out, /被告侵权/);
});

test('其他文章不受影响', () => {
  const input = 'Clash 和机场订阅是测试内容，侵权也是。';
  assert.equal(sanitizeSensitiveTopics(input, 'https://amatsuzero.github.io/LastStand/posts/other/'), input);
  assert.equal(sanitizeSensitiveTopics(input, ''), input);
});
