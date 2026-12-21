import { test } from 'node:test';
import assert from 'node:assert/strict';
import { degradeArchDiagrams } from '../src/degradeDiagram.js';

test('架构图降级：层标题/说明/节点/箭头转 Markdown，其他内容不变', () => {
  const html = [
    '正文前',
    '<div class="arch-diagram arch-pf5">',
    '  <div class="layer">',
    '    <div class="layer-title">业务层 SwiftUI</div>',
    '    <div class="layer-sub">§四 — 把 Cocos View 包成组件</div>',
    '    <div class="row">',
    '      <div class="node">InMatchTop3DLiveView</div>',
    '      <div class="node event">QS3DCourtEventBroker</div>',
    '    </div>',
    '  </div>',
    '  <div class="arrow down"></div>',
    '</div>',
    '正文后',
  ].join('\n');
  const out = degradeArchDiagrams(html);
  assert.match(out, /^正文前/);
  assert.match(out, /#### 业务层 SwiftUI/);
  assert.match(out, /§四 — 把 Cocos View 包成组件/);
  assert.match(out, /- \*\*InMatchTop3DLiveView\*\*/);
  assert.match(out, /`event` \*\*QS3DCourtEventBroker\*\*/);
  assert.match(out, /↓/);
  assert.doesNotMatch(out, /<div/);
  assert.match(out, /正文后$/);
});

test('架构图降级：name+desc / strong+span 两种节点都保留说明', () => {
  const html = [
    '<div class="arch-diagram dataflow">',
    '<div class="node coordinator">',
    '<div class="name">ScenePlayer</div><div class="desc">章节调度 + 超时检查</div>',
    '</div>',
    '<div class="node core"><strong>CocosView</strong><span>渲染承载</span></div>',
    '</div>',
  ].join('\n');
  const out = degradeArchDiagrams(html);
  assert.match(out, /`coordinator` \*\*ScenePlayer\*\* — 章节调度 \+ 超时检查/);
  assert.match(out, /`core` \*\*CocosView\*\* — 渲染承载/);
});

test('架构图降级：无 arch-diagram 时原样返回', () => {
  assert.equal(degradeArchDiagrams('普通正文 **加粗**'), '普通正文 **加粗**');
  assert.equal(degradeArchDiagrams(null), null);
});

test('pc-helper-diagram 降级：图标题加粗、节点成列表、连接符独立', () => {
  const html = [
    '<div class="pc-helper-diagram" style="border:1px solid #334155;">',
    '  <div style="font-weight:700">图 1｜整体技术架构</div>',
    '  <div style="display:flex;flex-wrap:wrap;">',
    '    <div style="border:1px solid #60a5fa;">Renderer 进程<br/>Vue UI</div>',
    '    <div style="font-weight:700;color:#60a5fa;">⇄ IPC ⇄</div>',
    '    <div style="border:1px solid #60a5fa;">Main 进程<br/>Node + Native</div>',
    '  </div>',
    '</div>',
  ].join('\n');
  const out = degradeArchDiagrams('正文\n' + html + '\n正文后');
  assert.match(out, /\*\*图 1｜整体技术架构\*\*/);
  assert.match(out, /- Renderer 进程 Vue UI/);
  assert.match(out, /- Main 进程 Node \+ Native/);
  assert.match(out, /⇄ IPC ⇄/);
  assert.doesNotMatch(out, /<div/);
  assert.match(out, /正文后$/);
});
