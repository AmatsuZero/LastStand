// 把 Cocos 系列手写的 <div class="arch-diagram"> 架构图降级成 Markdown。
// 背景：这些图靠 <style> 里的 CSS 类上色和排版，博客站有 PaperMod 加载样式所以好看；
// 掘金为防 XSS 过滤 <style>/内联样式，只剩裸 <div> 文本节点 → 布局/颜色全丢，
// 变成一堆没有层级的可读性很差的文字（实测用户截图）。源文件不改，只在发布产物层降级。
//
// 解析策略：按行扫描，用 <div>/</div> 计数定位一个 arch-diagram 块的完整范围；
// 块内按语义 class 映射到 Markdown 结构，保留层/组/节点/说明/箭头/连线的全部信息。

const ARCH_START = /<div class="arch-diagram\b/;
// PC 开播助手的手写架构图（同为内联样式卡片，掘金会过滤样式变裸文本）。
const PC_HELPER_START = /<div class="pc-helper-diagram\b/;

function clean(s) {
  return s
    .replace(/<[^>]+>/g, '') // 去所有标签
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

// 找到从 lines[start] 的 <div class="arch-diagram"> 开始的完整块结束行（div 配平）。
function findBlockEnd(lines, start) {
  let depth = 0;
  for (let i = start; i < lines.length; i++) {
    depth += (lines[i].match(/<div\b/g) || []).length;
    depth -= (lines[i].match(/<\/div>/g) || []).length;
    if (depth <= 0) return i;
  }
  return lines.length - 1;
}

// 把一个 arch-diagram 块（纯 HTML 字符串）转成 Markdown 行数组。
function degradeBlock(block) {
  const lines = block.split('\n');
  const out = [];
  let i = 0;
  // 收集紧随其后的兄弟节点内容：有些标签（node/state）带跨行的 name/desc/strong+span。
  const collect = (startLine) => {
    let depth = 0;
    const buf = [];
    for (let j = startLine; j < lines.length; j++) {
      buf.push(lines[j]);
      depth += (lines[j].match(/<div\b/g) || []).length;
      depth -= (lines[j].match(/<\/div>/g) || []).length;
      if (depth <= 0) break;
    }
    return { text: buf.join(' '), end: startLine + buf.length - 1 };
  };

  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line || line.startsWith('<!--')) { i++; continue; }

    // 层标题
    const title = line.match(/<div class="layer-title"[^>]*>([\s\S]*?)<\/div>/);
    if (title) { out.push(`\n#### ${clean(title[1])}`); i++; continue; }

    // 层说明
    const sub = line.match(/<div class="layer-sub"[^>]*>([\s\S]*?)<\/div>/);
    if (sub) { out.push(`> ${clean(sub[1])}`); i++; continue; }

    // 分组标题 / 连线标题 / 暂停标题
    const gtitle = line.match(/<div class="(?:group-title|links-title|pause-title)"[^>]*>([\s\S]*?)<\/div>/);
    if (gtitle) { out.push(`\n**${clean(gtitle[1])}**`); i++; continue; }

    // 箭头：<div class="arrow..."> 或 <div class="arrow-down">，可能带 label / 内嵌 glyph
    const arrow = line.match(/<div class="(?:arrow[^"]*|arrow-down)"[^>]*>([\s\S]*?)<\/div>/);
    if (arrow) {
      const body = arrow[1] || (lines[i + 1] || '');
      let label = clean((body.match(/<span class="label"[^>]*>([\s\S]*?)<\/span>/) || body.match(/<div class="label"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || '');
      // glyph（▼/→）不做箭头方向重复，只用统一 ↓
      if (/class="(?:right|bidi)"/.test(line)) label = (label || '') ;
      out.push(`↓${label ? ' ' + label : ''}`);
      i++; continue;
    }

    // 纯文本注释行（如 ACE/双误说明带 <span> 的 div）
    const note = line.match(/<div style="[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    if (note && !/<div/.test(note[1])) { out.push(clean(note[1])); i++; continue; }

    // 节点 / 状态：name+desc、strong+span、或纯文本
    if (/<div class="(?:node|state)\b/.test(line)) {
      const { text, end } = collect(i);
      const nameM = text.match(/<div class="name"[^>]*>([\s\S]*?)<\/div>/);
      const descM = text.match(/<div class="desc"[^>]*>([\s\S]*?)<\/div>/);
      const strongM = text.match(/<strong>([\s\S]*?)<\/strong>/);
      const spanM = text.match(/<span>([\s\S]*?)<\/span>/);
      const typeM = text.match(/class="(?:node|state)[^"]*\b(entry|event|coordinator|state|branch|terminal|core|relay|changed|added)\b/);
      let name = clean((nameM || strongM || [])[1] || '');
      let desc = clean((descM || spanM || [])[1] || '');
      if (!name) {
        // 纯文本节点：去掉 class 属性后取文本
        const plain = clean(text.replace(/<div class="node[^"]*"[^>]*>/, '').replace(/<\/div>/g, ''));
        name = plain; desc = '';
      }
      if (name) {
        const tag = typeM ? `\`${typeM[1]}\` ` : '';
        // 同块内的 label/back span（如三向分流的「普通回合」「↻ 回到 ServeState」）作为前缀保留
        const labels = [...text.matchAll(/<span class="(?:label|back)"[^>]*>([\s\S]*?)<\/span>/g)]
          .map((m) => clean(m[1])).filter(Boolean);
        const prefix = labels.length ? labels.join(' / ') + '：' : '';
        out.push(`- ${prefix}${tag}**${name}**${desc ? ' — ' + desc : ''}`);
      }
      i = end + 1; continue;
    }

    // <ul><li> 连线说明等：原样保留为 Markdown 列表项
    const li = line.match(/<li>([\s\S]*?)<\/li>/);
    if (li) { out.push(`- ${clean(li[1])}`); i++; continue; }

    // <span class="label/back/..."> 等散落文本：合并进上一行
    const span = line.match(/<span[^>]*>([\s\S]*?)<\/span>/);
    if (span) {
      const txt = clean(span[1]);
      if (txt && out.length && !out[out.length - 1].startsWith('-')) {
        out[out.length - 1] += ` ${txt}`;
      }
      i++; continue;
    }

    i++;
  }
  return out;
}

// 把一张 pc-helper-diagram 块降级成 Markdown。
// 结构：首行「图 N｜标题」；其后每个 <div style="display:flex..."> 是一行节点链，
// 行内每个 <div>/<span> 是一个节点，夹着 → / ⇄ / + 等连接符。
function degradePcHelperBlock(block) {
  const lines = block.split('\n');
  const out = [];
  let pending = []; // 当前 flex 行累积的节点/连接符
  const flush = () => {
    if (!pending.length) return;
    for (const t of pending) {
      // 连接符（→/⇄/⇆/+/↔ 等纯符号或含 IPC 的短串）单独成行，其余作为节点项
      if (/^[→⇄⇆↔+↕↓↑\s]+$|^(⇄[^⇄]*⇄)$/.test(t)) out.push(`  ${t}`);
      else out.push(`- ${t}`);
    }
    out.push(''); // 分组之间空行
    pending = [];
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    // 图标题（第一行 div）
    const heading = line.match(/^<div\b[^>]*>(图\s*\d+｜[^<]+)<\/div>$/);
    if (heading) { flush(); out.push(`\n**${clean(heading[1])}**`); continue; }
    // flex 行容器闭合：flush 这一行的节点
    if (/^<\/div>\s*$/.test(line)) { flush(); continue; }
    // 外层/flex 容器开标签本身（无文本）：跳过
    if (/^<div\b[^>]*>\s*$/.test(line)) continue;
    // 行内节点 <div>/<span>：提取文本（<br/> 转空格），累积到当前 flex 行
    const cells = [...line.matchAll(/<(?:div|span)\b[^>]*>([\s\S]*?)<\/(?:div|span)>/g)];
    if (cells.length) {
      for (const m of cells) {
        const t = clean(m[1].replace(/<br\s*\/?>/gi, ' '));
        if (t) pending.push(t);
      }
      continue;
    }
    // 兜底：纯文本行
    flush();
    const txt = clean(line);
    if (txt) out.push(txt);
  }
  flush();
  return out;
}

/**
 * 把文本里所有手写架构图块（arch-diagram / pc-helper-diagram）降级成 Markdown。
 * 其他内容不变。只在发布产物层调用，源文件不受影响。
 */
export function degradeArchDiagrams(text) {
  if (typeof text !== 'string' || (!ARCH_START.test(text) && !PC_HELPER_START.test(text))) return text;
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (ARCH_START.test(lines[i])) {
      const end = findBlockEnd(lines, i);
      out.push(...degradeBlock(lines.slice(i, end + 1).join('\n')));
      i = end + 1;
    } else if (PC_HELPER_START.test(lines[i])) {
      const end = findBlockEnd(lines, i);
      out.push(...degradePcHelperBlock(lines.slice(i, end + 1).join('\n')));
      i = end + 1;
    } else {
      out.push(lines[i]);
      i++;
    }
  }
  return out.join('\n');
}
