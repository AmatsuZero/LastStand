import { setTimeout as pause } from 'node:timers/promises';

export const MERMAID_MODULE = 'https://cdn.jsdelivr.net/npm/mermaid@11.12.0/dist/mermaid.esm.min.mjs';

function renderPage(source) {
  const encoded = Buffer.from(source).toString('base64');
  return `<!doctype html><meta charset="utf-8"><title>Mermaid</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline'; img-src data:; font-src data:">
<div id="diagram"></div>
<script type="module">
  try {
    const { default: mermaid } = await import(${JSON.stringify(MERMAID_MODULE)});
    const source = new TextDecoder().decode(Uint8Array.from(atob('${encoded}'), c => c.charCodeAt(0)));
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false,
      flowchart: { htmlLabels: false }, theme: 'default', fontFamily: 'Arial, sans-serif' });
    const { svg } = await mermaid.render('diagram-svg', source, document.getElementById('diagram'));
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const graph = doc.documentElement;
    if (graph.localName !== 'svg' || graph.querySelector('foreignObject, script, image')) {
      throw new Error('流程图含无法安全栅格化的元素');
    }
    const [, , width, height] = graph.getAttribute('viewBox').trim().split(/\\s+/).map(Number);
    if (!(width > 0 && height > 0)) throw new Error('流程图尺寸无效');
    const scale = Math.min(2, 1600 / width, 2400 / height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(width * scale));
    canvas.height = Math.max(1, Math.ceil(height * scale));
    graph.setAttribute('width', canvas.width);
    graph.setAttribute('height', canvas.height);
    const image = new Image();
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(graph));
    await image.decode();
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0);
    window.syndicateDiagram = { png: canvas.toDataURL('image/png').split(',')[1] };
  } catch (error) {
    window.syndicateDiagram = { error: String(error.message || error) };
  }
</script>`;
}

export async function renderMermaid(source, browser, { timeout = 45_000 } = {}) {
  const encodedPage = Buffer.from(renderPage(source)).toString('base64');
  const tab = await browser.openTab(`data:text/html;charset=utf-8;base64,${encodedPage}`);
  try {
    const deadline = Date.now() + timeout;
    do {
      const result = await browser.evaluate('return window.syndicateDiagram || null;');
      if (result?.error) throw new Error(`Mermaid 渲染失败：${result.error}`);
      if (result?.png) {
        if (!/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(result.png)) throw new Error('Mermaid 未生成有效 PNG');
        return result.png;
      }
      await pause(350);
    } while (Date.now() < deadline);
    throw new Error('Mermaid 渲染超时');
  } finally {
    await browser.closeTab(tab);
  }
}
