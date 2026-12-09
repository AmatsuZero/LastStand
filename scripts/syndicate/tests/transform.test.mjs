import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transform } from '../src/transform.mjs';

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

test('图片相对链接保留给 CLI 上传，不被绝对化', () => {
  const out = transform('![截图](./demo.png)', { pagePermalink: 'https://amatsuzero.github.io/LastStand/posts/swift-android-subtitle-sdk/' });
  assert.match(out, /\]\(\.\/demo\.png\)/);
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

test('非脚注的裸 <link>/<script> 正文行原样保留', () => {
  const input = '<link rel="canonical" href="https://example.com/post/">\n<script defer src="https://example.com/app.js"></script>\n\n正文';
  const out = transform(input);
  assert.match(out, /<link rel="canonical" href="https:\/\/example\.com\/post\/">/);
  assert.match(out, /<script defer src="https:\/\/example\.com\/app\.js"><\/script>/);
  assert.match(out, /正文/);
});
