import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transform, sanitizeCorporate } from '../src/transform.js';

test('多词配置占位符作为文字显示，代码围栏保持源码', () => {
  const source = '使用 <Project Access Token>。\n\n```text\n<Specs Token>\n```';
  assert.equal(transform(source), '使用 &lt;Project Access Token&gt;。\n\n```text\n<Specs Token>\n```');
});

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

test('剥离 footnotes 的 link/script 资源引用', () => {
  const out = transform('  <link rel="stylesheet" href="./footnotes.css">\n<script defer src="./footnotes.js"></script>\n\n正文');
  assert.equal(out.includes('footnotes.css'), false);
  assert.equal(out.includes('footnotes.js'), false);
  assert.equal(out.includes('正文'), true);
});

test('mermaid 边标签全角标点替换为半角，节点标签原样保留', () => {
  const input = '```mermaid\nflowchart TD\n    H["宿主 App／文本框"] <-->|WebKit IPC：页面、策略、事件| W["WebContent Process／DOM 与 JavaScript"]\n```';
  const out = transform(input);
  assert.match(out, /H\["宿主 App／文本框"\]/);        // 节点全角斜杠保留
  assert.match(out, /WebKit IPC: 页面 策略 事件/);      // 边标签标点已替换
  assert.doesNotMatch(out, /：|、|，/);
});

test('完整 flowchart fixture：所有边标签被修复，节点全角斜杠全部原样保留', () => {
  const out = transform(fixture('mermaid-full.md'));
  assert.match(out, /WebKit IPC: 页面 策略 事件/);
  assert.doesNotMatch(out, /：|、|，/);
  for (const node of [
    '宿主 App／文本框',
    '键盘扩展／WebKit UI Process',
    'WebContent Process／DOM 与 JavaScript',
    'Network Process／网络与存储',
    'GPU Process／图形及部分媒体工作',
    '系统媒体服务／设备与会话',
  ]) {
    assert.ok(out.includes(node), `节点标签被改动: ${node}`);
  }
  assert.match(out, /U -\.-> G/); // 无标签的边保持原样
});

test('只改边标签：节点内标点、孤立竖线不动，全角逗号也半角化', () => {
  const input = '```mermaid\nflowchart TD\n    K["请求者：签名身份、键盘扩展类型"] --> D["单独一根 | 竖线：保留"]\n    D -->|许可有效：通过、无异常，继续| T["向获准会话交付音频"]\n```';
  const out = transform(input);
  assert.match(out, /请求者：签名身份、键盘扩展类型/);
  assert.match(out, /单独一根 \| 竖线：保留/);
  assert.match(out, /\|许可有效: 通过 无异常, 继续\|/);
});

test('非 mermaid 围栏原样保留', () => {
  const input = '```sequenceDiagram\n    U->>A: 打开主 App：开始听写、授权\n```\n```mermaid\nflowchart TD\n    A -->|边：标签| B\n```';
  const out = transform(input);
  assert.match(out, /U->>A: 打开主 App：开始听写、授权/);
  assert.match(out, /\|边: 标签\|/);
});

test('站内文章链接回链本站 permalink', () => {
  const out = transform('[上篇](https://amatsuzero.github.io/LastStand/posts/swift-on-android/)');
  assert.match(out, /amatsuzero\.github\.io\/LastStand/);
});

test('非图片附件相对链接改绝对 URL', () => {
  const out = transform('[字幕](./captions.mp4)', { pagePermalink: 'https://amatsuzero.github.io/LastStand/posts/swift-android-subtitle-sdk/' });
  assert.match(out, /https:\/\/amatsuzero\.github\.io\/LastStand\/posts\/swift-android-subtitle-sdk\/captions\.mp4/);
});

test('无 ./ 前缀的附件相对链接也绝对化（Hugo 真实导出切片）', () => {
  const base = 'https://amatsuzero.github.io/LastStand/posts/swift-android-subtitle-sdk/';
  const out = transform('[下载样片](captions.mp4)对照[参考 SRT](expected.srt)，见[样本](hls-vod.zip)', { pagePermalink: base });
  for (const file of ['captions.mp4', 'expected.srt', 'hls-vod.zip']) {
    assert.ok(out.includes(`${base}${file}`), `${file} 未被绝对化`);
  }
});

test('图片相对链接也绝对化：避免掘金 CLI 在 mkdtemp 草稿目录按相对路径读图 ENOENT', () => {
  const base = 'https://amatsuzero.github.io/LastStand/posts/swift-android-subtitle-sdk/';
  const out = transform('![截图](./demo.png)与![架构](shared-core.png)', { pagePermalink: base });
  assert.match(out, new RegExp(`\\]\\(${base}demo\\.png\\)`));
  assert.match(out, new RegExp(`\\]\\(${base}shared-core\\.png\\)`));
  assert.doesNotMatch(out, /\]\(\.\/demo\.png\)/);
});

test('<video> 降级为可点击链接（掘金不渲染裸 video 标签），<source> 相对 src 绝对化', () => {
  const base = 'https://amatsuzero.github.io/LastStand/posts/swift-android-subtitle-sdk/';
  const input = [
    '<video src="captions.mp4" controls muted></video>',
    "<source src='expected.srt' kind='captions'>",
    '<video src="https://cdn.example.com/remote.mp4"></video>',
  ].join('\n');
  const out = transform(input, { pagePermalink: base });
  assert.match(out, new RegExp(`\\[▶ 查看样片\\]\\(${base}captions\\.mp4\\)`));
  assert.match(out, new RegExp(`\\[▶ 查看样片\\]\\(https:\\/\\/cdn\\.example\\.com\\/remote\\.mp4\\)`));
  assert.doesNotMatch(out, /<video/); // 降级后不应残留无效 HTML
  assert.match(out, new RegExp(`<source src='${base}expected\\.srt' kind='captions'>`));
});

test('代码块内的 <video src="x"> 示例不被改写', () => {
  const base = 'https://example.com/post/';
  const input = '```html\n<video src="captions.mp4"></video>\n```\n\n正文';
  const out = transform(input, { pagePermalink: base });
  assert.match(out, /<video src="captions\.mp4"><\/video>/);
  assert.match(out, /正文/);
});

test('未知短代码报错（< 与 % 两种形式）', () => {
  assert.throws(() => transform('{{< unknown-shortcode >}}'), /未知短代码/);
  assert.throws(() => transform('{{% unknown-shortcode %}}'), /未知短代码/);
  assert.throws(() => transform('{{% unknown-shortcode some="x" %}}'), /未知短代码/);
});

test('代码块内的 <link>/<script> 示例不被剥离（```html 的 preconnect）', () => {
  const input = [
    '正文前一段',
    '',
    '```html',
    '<link rel="preconnect" href="https://fonts.example.com">',
    '<script src="https://example.com/app.js"></script>',
    '```',
    '',
    '<link rel="stylesheet" href="./footnotes.css">',
    '<script defer src="./footnotes.js"></script>',
    '',
    '正文后一段',
  ].join('\n');
  const out = transform(input);
  assert.match(out, /<link rel="preconnect" href="https:\/\/fonts\.example\.com">/);
  assert.match(out, /<script src="https:\/\/example\.com\/app\.js"><\/script>/);
  assert.equal(out.includes('footnotes.css'), false);
  assert.equal(out.includes('footnotes.js'), false);
  assert.match(out, /正文前一段/);
  assert.match(out, /正文后一段/);
});

test('非白名单原始 HTML（裸 <link>/<script> 等）报错，不静默透传', () => {
  for (const input of [
    '<link rel="canonical" href="https://example.com/post/">\n\n正文',
    '<script defer src="https://example.com/app.js"></script>\n\n正文',
    '<style>body{color:red}</style>\n\n正文',
    '<form action="x"></form>\n\n正文',
  ]) {
    assert.throws(() => transform(input), /非白名单原始 HTML/);
  }
});

test('普通 <div>/<details> 放行，arch-diagram 降级，<https://> 与 <占位符> 不误判', () => {
  const out = transform([
    '<div class="card"><div class="node">节点</div></div>',
    '<details><summary>展开</summary>内容</details>',
    '<div class="arch-diagram"><div class="layer"><div class="layer-title">层</div></div></div>',
    '参考：<https://developer.android.com/media/media3/exoplayer>',
    '术语 <Project Access Token> 与 heredoc <<EOF 都是文本。',
  ].join('\n'));
  assert.match(out, /<div class="card">/); // 普通 div 仍走白名单放行
  assert.match(out, /<details><summary>展开<\/summary>内容<\/details>/);
  assert.match(out, /#### 层/); // arch-diagram 被降级成 Markdown
  assert.doesNotMatch(out, /arch-diagram/);
  assert.match(out, /<https:\/\/developer\.android\.com\/media\/media3\/exoplayer>/);
  assert.match(out, /&lt;Project Access Token&gt;/);
});

test('<video> 降级不报错，代码块/行内代码里的 HTML 片段仍原样保留', () => {
  const input = [
    '<video src="captions.mp4" controls muted></video>',
    '',
    '```html',
    '<div class="room"><script src="x.js"></script></div>',
    '```',
    '',
    '正文里的 `jni/<abi>/*.so` 与 `` `<div>` `` 都是行内代码，原样保留。',
  ].join('\n');
  const out = transform(input, { pagePermalink: 'https://example.com/post/' });
  assert.match(out, /\[▶ 查看样片\]\(https:\/\/example\.com\/post\/captions\.mp4\)/);
  assert.match(out, /<div class="room"><script src="x\.js"><\/script><\/div>/);
  assert.match(out, /`jni\/<abi>\/\*\.so`/);
  assert.match(out, /`` `<div>` ``/);
});

test('5 篇候选的真实切片：footnotes 资源剥离、<video> 降级为链接，转换不报错', () => {
  const keyboard = '  <link rel="stylesheet" href="./footnotes.css">\n<script defer src="./footnotes.js"></script>\n\n正文[^a]\n\n[^a]: 脚注';
  const subtitle = '<video src="captions.mp4" controls muted></video>\n\n![架构](shared-core.png)';
  const base = 'https://amatsuzero.github.io/LastStand/posts/swift-android-subtitle-sdk/';
  assert.doesNotMatch(transform(keyboard, { pagePermalink: base }), /footnotes\.(css|js)/);
  assert.match(transform(subtitle, { pagePermalink: base }), /\[▶ 查看样片\]\(https:\/\/amatsuzero\.github\.io\/LastStand\/posts\/swift-android-subtitle-sdk\/captions\.mp4\)/);
});

test('backlink：文首插入带标题的回链，无 permalink 时不插入', () => {
  const base = 'https://amatsuzero.github.io/LastStand/posts/x/';
  const out = transform('正文', { backlink: { permalink: base, title: '标题' } });
  assert.match(out, /^> 本文首发于 \[标题\]\(https:\/\/amatsuzero\.github\.io\/LastStand\/posts\/x\/\)\n\n正文/);
  assert.equal(transform('正文', { backlink: {} }), '正文');
});

test('sanitizeCorporate：公司专有名词脱敏，通用技术词保留', () => {
  const input = [
    'UgreenHome 主工程依赖 ugreenhome-shared 共享库，制品在 npm.ugreeniot.com 与 ugreensmart.com。',
    '路径 /opt/ugreen 下用户 ugreen001，开关 ugreen.enableIos=false。',
    '内网 Nexus 上有 maven-ugreenhome-release；MR !87 与 pipeline 7190 是叙事锚点。',
    'Nexus、BLFD、内网、内部 Wiki、公司 SNAPSHOT 都是通用技术词，应原样保留。',
  ].join('\n');
  const out = sanitizeCorporate(input);
  assert.doesNotMatch(out, /ugreen/i);
  assert.match(out, /mainapp 主工程依赖 mainapp-shared 共享库/);
  assert.match(out, /npm\.corp\.example\.com 与 corp\.example\.com/);
  assert.match(out, /\/opt\/corp 下用户 builduser/);
  assert.match(out, /corp\.enableIos=false/);
  // 通用词保留
  assert.match(out, /内网 Nexus 上有 maven-mainapp-release/);
  assert.match(out, /Nexus、BLFD、内网、内部 Wiki、公司 SNAPSHOT/);
  // 完整 URL（回链）保持原样，不被 corp 替换破坏
  assert.match(sanitizeCorporate('回链 https://amatsuzero.github.io/LastStand/posts/ugreen-notes/x/'),
    /https:\/\/amatsuzero\.github\.io\/LastStand\/posts\/ugreen-notes\/x\//);
});

test('sanitizeCorporate：transform 的 opts.sanitize 开关，默认不脱敏', () => {
  const input = '正文提到 UgreenHome。';
  assert.match(transform(input), /UgreenHome/);
  assert.doesNotMatch(transform(input, { sanitize: true }), /UgreenHome/);
  assert.match(transform(input, { sanitize: true }), /mainapp/);
});

test('youtube iframe 降级为可点击链接（掘金过滤 iframe/内联样式），代码块内保留', () => {
  const input = [
    '**视频：**',
    '<div style="position: relative; padding-bottom: 56.25%; height: 0; overflow: hidden;">',
    '\t\t\t<iframe allow="accelerometer; autoplay" loading="eager" src="https://www.youtube.com/embed/bSfcTeEvDpc?autoplay=0&amp;controls=1" style="position: absolute; top: 0;" title="YouTube video"></iframe>',
    '\t\t</div>',
    '',
    '```html',
    '<iframe src="https://www.youtube.com/embed/KEEPme"></iframe>',
    '```',
  ].join('\n');
  const out = transform(input);
  assert.match(out, /\[▶ 观看视频\]\(https:\/\/www\.youtube\.com\/watch\?v=bSfcTeEvDpc\)/);
  assert.doesNotMatch(out, /youtube\.com\/embed\/bSfcTeEvDpc/);
  assert.match(out, /<iframe src="https:\/\/www\.youtube\.com\/embed\/KEEPme"><\/iframe>/); // 代码块保留
});
