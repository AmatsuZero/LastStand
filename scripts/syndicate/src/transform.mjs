// 掘金 mermaid 渲染器对边标签 |...| 里的中文全角标点解析失败（整块消失）。
// 只替换 mermaid 围栏内、边标签内的全角标点；节点标签里的全角斜杠等原样保留。
const EDGE_PUNCT = { '：': ': ', '、': ' ', '，': ', ' };
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg)\b/i;
// 绝对 URL、协议相对、站根路径、锚点都不属于 Page Bundle 附件。
const NON_RELATIVE = /^(?:[a-z][a-z\d+.-]*:|\/\/|\/|#)/i;

function fixMermaidEdgeLabels(text) {
  return text.replace(/```mermaid([^\r\n]*)\r?\n([\s\S]*?)```/g, (_, info, body) => {
    // [^|\r\n]：不允许跨行配对，避免节点标签里的孤立竖线与下一行边标签误配。
    const fixed = body.replace(/\|([^|\r\n]*)\|/g, (_, label) =>
      '|' + label.replace(/[：、，]/g, (ch) => EDGE_PUNCT[ch]) + '|'
    );
    return '```mermaid' + info + '\n' + fixed + '```';
  });
}

// .RenderShortcodes 会把脚注的 <link>/<script> 保留成两行原始 HTML。
function stripFootnoteAssets(text) {
  // <script> 可能在同一行带显式 </script>（真实导出就是这样），要一并吃掉。
  return text.replace(/^\s*<(?:link|script)\b[^>]*>(?:<\/(?:link|script)>)?\s*$/gm, '');
}

// 非图片 Page Bundle 附件走本站绝对 URL；图片留给 CLI 上传 CDN。
// Hugo 的 .RenderShortcodes 产出的是裸相对路径（captions.mp4），不一定带 ./，两种都要认。
function absolutizeAttachments(text, pagePermalink) {
  if (!pagePermalink) return text;
  return text.replace(/\]\(([^)\s]+)\)/g, (match, rel) => {
    if (NON_RELATIVE.test(rel) || IMAGE_EXT.test(rel)) return match;
    return `](${new URL(rel, pagePermalink).href})`;
  });
}

// 短代码应已被 Hugo 展开；残留说明导出异常，宁可失败也不静默透传。
function rejectUnknownShortcodes(text) {
  const found = text.match(/\{\{<\s*([\w-]+)/g) || [];
  if (found.length) throw new Error(`未知短代码: ${found.join(', ')}（实现时应对照白名单放行已知项）`);
  return text;
}

export function transform(markdown, opts = {}) {
  let out = stripFootnoteAssets(markdown);
  out = rejectUnknownShortcodes(out);
  out = absolutizeAttachments(out, opts.pagePermalink);
  out = fixMermaidEdgeLabels(out);
  return out;
}
