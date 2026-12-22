import { degradeArchDiagrams } from './degradeDiagram.js';
import { sanitizeSensitiveTopics } from './sanitizeSensitive.js';
import { extractHtmlBlocks } from './htmlBlockToImage.js';

// 掘金 mermaid 渲染器对边标签 |...| 里的中文全角标点解析失败（整块消失）。
// 只替换 mermaid 围栏内、边标签内的全角标点；节点标签里的全角斜杠等原样保留。
const EDGE_PUNCT = { '：': ': ', '、': ' ', '，': ', ' };
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg)\b/i;
// 绝对 URL、协议相对、站根路径、锚点都不属于 Page Bundle 附件。
const NON_RELATIVE = /^(?:[a-z][a-z\d+.-]*:|\/\/|\/|#)/i;
export const isAnglePlaceholder = (value) => /^<[A-Z][\w-]*(?: [A-Z][\w-]*)+>$/.test(value);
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
// 只认这两条精确资源：link 配 footnotes.css、script 配 footnotes.js；
// <script> 真实导出同一行带显式 </script>，要一并吃掉。
const FOOTNOTE_ASSET = /^[ \t]*<(?:link\b[^>]*\bhref\s*=\s*["']?\.\/footnotes\.css["']?[^>]*>|script\b[^>]*\bsrc\s*=\s*["']?\.\/footnotes\.js["']?[^>]*>(?:<\/script>)?)[ \t]*$/gim;

function stripFootnoteAssets(text) {
  // 按围栏代码块切分：捕获组让奇数下标是代码块，整段原样保留。
  // 于是 ```html 示例里的 <link rel="preconnect"> 不会被误删。
  return text
    .split(/(```[\s\S]*?```)/)
    .map((segment, i) => (i % 2 === 1 ? segment : segment.replace(FOOTNOTE_ASSET, '')))
    .join('');
}

// 所有相对引用（图片与非图片附件）都改成本站绝对 URL。
// 图片此前留给 CLI 上传 CDN，但掘金 CLI 的 scanImages 会把相对路径按草稿文件
// 所在 mkdtemp 目录解析 → ENOENT，draft create 直接失败。解析为 https URL 后
// scanImages 跳过（localImagePath 对 http(s) 返回 undefined），图片回源 LastStand。
// 图片不上传 Juejin CDN、images 映射暂不落盘，是 v1 的已知取舍。
function absolutizeAttachments(text, pagePermalink) {
  if (!pagePermalink) return text;
  return text.replace(/\]\(([^)\s]+)\)/g, (match, rel) => {
    if (NON_RELATIVE.test(rel)) return match;
    return `](${new URL(rel, pagePermalink).href})`;
  });
}

// Hugo 的 {{< video src="captions.mp4" >}} 经 .RenderShortcodes 展开为
// <video src="captions.mp4" controls muted></video>，不是 Markdown 链接，
// 上面的 ](...) 规则碰不到。单独绝对化 <video>/<source> 的 src 属性。
const MEDIA_TAG = /<(video|source)\b[^>]*>/gi;

// 掘金不支持裸 HTML <video> 标签（防 XSS 会过滤/不渲染），但视频资源 URL 本身可访问。
// 降级为可点击链接：去掉无效 HTML，让读者能打开/下载样片。保留周围说明文字。
function downgradeVideoTag(text) {
  return text
    .split(/(```[\s\S]*?```)/)
    .map((segment, i) => {
      if (i % 2 === 1) return segment; // 代码块里的示例不降级
      return segment.replace(/<video\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>\s*<\/video>/gi,
        (_, src) => `[▶ 查看样片](${src})`);
    })
    .join('');
}

// Hugo 的 {{< youtube ID >}} 短代码展开成「<div style="position:relative;..."><iframe src="youtube.com/embed/ID"...></iframe></div>」。
// 掘金防 XSS 会过滤带 allow 属性的 iframe 和内联样式，只剩裸标签或空白。降级成可点击链接，
// 读者仍能打开视频。按代码块切分，代码块里的示例 iframe 原样保留。
function downgradeYoutubeIframe(text) {
  return text
    .split(/(```[\s\S]*?```)/)
    .map((segment, i) => {
      if (i % 2 === 1) return segment;
      // 整块匹配包裹 div + iframe（允许换行与缩进），从 embed/ID 提取视频 ID。
      return segment.replace(
        /<div\b[^>]*style\s*=\s*["'][^"']*padding-bottom[^"']*["'][^>]*>\s*<iframe\b[^>]*\bsrc\s*=\s*["']https:\/\/www\.youtube\.com\/embed\/([\w-]+)[^"']*["'][^>]*>\s*<\/iframe>\s*<\/div>/gi,
        (_, id) => `[▶ 观看视频](https://www.youtube.com/watch?v=${id})`,
      );
    })
    .join('');
}

function absolutizeMediaSrc(text, pagePermalink) {
  if (!pagePermalink) return text;
  return text
    .split(/(```[\s\S]*?```)/)
    .map((segment, i) => {
      if (i % 2 === 1) return segment; // 代码块里的示例不改写
      return segment.replace(MEDIA_TAG, (tag) =>
        tag.replace(/\b(src\s*=\s*)(["'])([^"']*)\2/gi, (match, key, quote, value) => {
          if (NON_RELATIVE.test(value) || IMAGE_EXT.test(value)) return match;
          return `${key}${quote}${new URL(value, pagePermalink).href}${quote}`;
        }),
      );
    })
    .join('');
}

// 设计 §4.2：非白名单原始 HTML 报错，不静默透传。
// 白名单含短代码展开产物（video/source/details/summary）与文章手写的架构图卡片容器
// （div/span 等）；这些标签是真实现有文章的内容，已人工确认。脚注 link/script 已剥离。
// 关键：正则必须排除 Markdown 自动链接 <https://...>、文本占位符 <Project Access Token>
// 和 heredoc <<EOF——它们的尖括号不是 HTML 标签。
// Hugo .RenderShortcodes 展开短代码、代码高亮、手绘架构卡片后产生的合法 HTML 全集。
// 这里不是"放行一切"——真正的校验在 Markdown→HTML 由 Hugo 完成，外发侧只需保证
// 不出现脚本/样式注入类标签（script/link/style/form 等仍拒绝）。
const ALLOWED_RAW_TAGS = new Set([
  'video', 'source', 'iframe', 'pre', 'code', 'details', 'summary',
  'div', 'span', 'br', 'hr', 'a', 'p', 'ul', 'ol', 'li', 'b', 'i', 'em', 'strong',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'figure', 'figcaption', 'img',
  'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'header', 'footer',
]);

function rejectNonWhitelistedHtml(text) {
  return text.split(/(```[\s\S]*?```)/).map((fenced, i) => {
    if (i % 2 === 1) return fenced;
    return fenced.split(/(`[^`\r\n]*`)/).map((span, j) => {
      if (j % 2 === 1) return span;
      return span.replace(/<\/?[a-zA-Z][\w-]*[^\r\n>]*>/g, (tag) => {
        // <https://...> 自动链接、<<EOF、<Project Access Token> 等不是 HTML 标签
        if (/^<?<?https?:/i.test(tag) || tag.startsWith('<<')) return tag;
        // <Project Access Token> / <Jenkins-Controller 地址>：标签名后是空格分隔的词、
        // 没有 = 或 / 属性语法 → 文本占位符，转义尖括号后按文字显示。
        const inner = tag.replace(/^<\/?/, '').replace(/>$/, '');
        if (/^[a-zA-Z][\w-]*\s+/.test(inner) && !/[=/]/.test(inner)) {
          return `&lt;${inner}&gt;`;
        }
        const m = tag.match(/^<\/?([a-zA-Z][\w-]*)/);
        if (!m) return tag;
        const name = m[1].toLowerCase();
        if (!ALLOWED_RAW_TAGS.has(name)) {
          throw new Error(`非白名单原始 HTML: ${tag}（设计 §4.2：需人工确认）`);
        }
        return tag;
      });
    }).join('');
  }).join('');
}

// 短代码应已被 Hugo 展开；残留说明导出异常，宁可失败也不静默透传。
function rejectUnknownShortcodes(text) {
  // Hugo 两种短代码写法都要认：{{< name >}} 与 {{% name %}}。
  const found = text.match(/\{\{[<%]\s*([\w-]+)/g) || [];
  if (found.length) throw new Error(`未知短代码: ${found.join(', ')}（实现时应对照白名单放行已知项）`);
  return text;
}

// 设计 §4.2：文首插回链，既导流也降低重复内容稀释原站 SEO。
// title 可缺省；permalink 为 Hugo 给的绝对地址。
function prependBacklink(text, { permalink, title } = {}) {
  if (!permalink) return text;
  const label = title ? `本文首发于 [${title}](${permalink})` : `本文首发于 ${permalink}`;
  return `> ${label}\n\n${text.replace(/^\s*/, '')}`;
}

// 绿联工作笔记外发脱敏：只替换能定位到具体公司/项目的专有名词，
// 通用技术词（内网/内部/公司/Nexus/BLFD/MR 编号）保留——它们不指向具体公司，
// 且文章大量用它们讲通用场景，替换会破坏叙事。源文件不改，仅作用于发布产物。
// 顺序敏感：长词/域名先于短词，避免 ugreenhome 被 ugreen 先截断。
const CORP_RULES = [
  [/ugreeniot\.com/gi, 'corp.example.com'],
  [/ugreensmart\.com/gi, 'corp.example.com'],
  [/ugreenhome/gi, 'mainapp'],
  [/ugreen001/gi, 'builduser'],
  [/ugreen/gi, 'corp'],
];

export function sanitizeCorporate(text) {
  if (!text) return text;
  // 完整 URL（文首回链、外链）保持原样：permalink 里的 ugreen-notes 是站点真实路径，
  // 脱敏会让它变成 404。正文里裸域名（npm.ugreeniot.com 等不带协议）仍照常脱敏。
  const urls = [];
  const masked = text.replace(/https?:\/\/[^\s)\]"'<>]+/g, (url) => {
    urls.push(url);
    return `\u0000URL${urls.length - 1}\u0000`;
  });
  let out = CORP_RULES.reduce((acc, [re, to]) => acc.replace(re, to), masked);
  out = out.replace(/\u0000URL(\d+)\u0000/g, (_, i) => urls[Number(i)]);
  return out;
}

export function transform(markdown, opts = {}) {
  let out = stripFootnoteAssets(markdown);
  out = rejectUnknownShortcodes(out);
  out = absolutizeAttachments(out, opts.pagePermalink);
  out = absolutizeMediaSrc(out, opts.pagePermalink);
  out = downgradeVideoTag(out);
  out = downgradeYoutubeIframe(out);
  // 通用图片化：opts.htmlBlocks 提供时，把标记 class 的 HTML 块抽成占位符（存进数组），
  // 交给 renderArticle 异步渲染成 PNG 并替换。未启用时走原来的 Markdown 降级（行为不变）。
  if (opts.htmlBlocks) out = extractHtmlBlocks(out, opts.htmlBlockClasses, opts.htmlBlocks);
  // 手写架构图卡片在掘金只显示裸文本，降级成 Markdown 结构（保留层/节点/箭头）。
  // 图片化时块已被抽走，这里找不到块，原样返回。
  out = degradeArchDiagrams(out);
  out = rejectNonWhitelistedHtml(out);
  out = fixMermaidEdgeLabels(out);
  out = prependBacklink(out, opts.backlink);
  if (opts.sanitize) out = sanitizeCorporate(out);
  // 审核拒稿后的主题级改写（仅 permalink 匹配的两篇，产物层）。
  out = sanitizeSensitiveTopics(out, opts.pagePermalink);
  return out;
}
