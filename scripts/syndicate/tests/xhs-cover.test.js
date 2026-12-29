import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { MFLUX_MODEL } from '../src/wechat-cover.js';
import {
  XHS_COVER_WIDTH,
  XHS_COVER_HEIGHT,
  XHS_COVER_RENDER_VERSION,
  XHS_MFLUX_BG_WIDTH,
  XHS_MFLUX_BG_HEIGHT,
  buildXhsCoverPrompt,
  buildXhsGradientCoverSvg,
  buildXhsCoverOverlayHtml,
  generateXhsCover,
} from '../src/xhs-cover.js';

// Minimal valid 1x1 PNG buffer for fixtures and fake renderOverlay output.
const FAKE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
  0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x00, 0x03, 0x00, 0x01, 0x00, 0x05, 0xfe,
  0xd4, 0xef, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
  0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const FAKE_BG_PNG = Buffer.concat([FAKE_PNG, Buffer.from('xhs-bg-marker')]);
const FAKE_CUSTOM_PNG = Buffer.concat([FAKE_PNG, Buffer.from('xhs-custom-marker')]);
const NO_TEXT_CONSTRAINT = 'no text, no letters, no watermark, no logo, clean minimal editorial tech atmosphere';

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xhs-cover-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('exports expected XHS 9:15 cover constants', () => {
  assert.equal(XHS_COVER_WIDTH, 1080);
  assert.equal(XHS_COVER_HEIGHT, 1800);
  assert.equal(XHS_COVER_RENDER_VERSION, '2');
  assert.equal(XHS_MFLUX_BG_WIDTH, 768);
  assert.equal(XHS_MFLUX_BG_HEIGHT, 1280);
  assert.equal(MFLUX_MODEL, process.env.SYNDICATE_MFLUX_MODEL || 'z-image-turbo');
});

test('buildXhsCoverPrompt matches THEME_RULES with vertical 3:4 framing and no wechat horizontal wording', () => {
  const prompt = buildXhsCoverPrompt({
    title: '彻底排查 iOS 内存泄漏与崩溃',
    digest: '记录一次线上内存暴涨问题的定位过程。',
    tags: ['iOS', '调试', '原创'],
    categories: ['工程实践'],
  });

  assert.ok(prompt.includes('vertical 9:15'));
  assert.ok(prompt.includes('upper half'));
  assert.ok(prompt.includes(NO_TEXT_CONSTRAINT));
  assert.ok(prompt.includes('frosted glass mobile architecture planes'));
  assert.ok(!prompt.includes('wide cinematic'));
  assert.ok(!prompt.includes('left for layout balance'));
  assert.doesNotMatch(prompt, /[\u4e00-\u9fff]/);

  const fallbackPrompt = buildXhsCoverPrompt({
    title: '完全未知领域的杂谈',
    digest: '无主题关键词命中。',
  });
  assert.ok(fallbackPrompt.includes('vertical 9:15'));
  assert.ok(fallbackPrompt.includes('upper half'));
  assert.ok(fallbackPrompt.includes('abstract dark slate geometric planes'));
  assert.ok(fallbackPrompt.includes(NO_TEXT_CONSTRAINT));
});

test('buildXhsCoverPrompt preserves customPrompt and appends no-text constraint', () => {
  const prompt = buildXhsCoverPrompt({
    title: '忽略标题',
    customPrompt: 'minimalist vertical slate waves with cobalt light',
  });
  assert.ok(prompt.startsWith('minimalist vertical slate waves with cobalt light'));
  assert.ok(prompt.includes(NO_TEXT_CONSTRAINT));
  assert.ok(!prompt.includes('wide cinematic'));

  const deduped = buildXhsCoverPrompt({
    customPrompt: `minimalist prism, ${NO_TEXT_CONSTRAINT}`,
  });
  assert.equal(deduped.split(NO_TEXT_CONSTRAINT).length - 1, 1);
});

test('buildXhsGradientCoverSvg generates deterministic 1080x1440 vertical SVG without baked text', () => {
  const svgA = buildXhsGradientCoverSvg({ title: '测试标题不应写入 SVG', category: '技术', seed: 98765 });
  const svgB = buildXhsGradientCoverSvg({ title: '另一个标题', category: '工程', seed: 98765 });
  const svgC = buildXhsGradientCoverSvg({ title: '测试标题不应写入 SVG', category: '技术', seed: 12345 });

  assert.equal(svgA, svgB);
  assert.notEqual(svgA, svgC);
  assert.match(svgA, /<svg\b[^>]*width="1080"[^>]*height="1800"/);
  assert.match(svgA, /viewBox="0 0 1080 1800"/);
  assert.doesNotMatch(svgA, /<script\b/i);
  assert.doesNotMatch(svgA, /<foreignObject\b/i);
  assert.doesNotMatch(svgA, /测试标题不应写入 SVG/);
});

test('buildXhsCoverOverlayHtml renders 1080x1440 layout, escapes HTML, and conditionally renders subtitle', () => {
  const withSub = buildXhsCoverOverlayHtml({
    title: '短标题 <A&B> "C" \'D\'',
    subtitle: '副标题 <S&1> "quote"',
    category: '分类 <X&Y>',
    brand: '品牌 <Z>',
    bgDataUrl: 'data:image/png;base64,AAAA',
  });

  assert.ok(withSub.includes('width: 1080px'));
  assert.ok(withSub.includes('height: 1800px'));
  assert.ok(withSub.includes('data:image/png;base64,AAAA'));
  assert.ok(withSub.includes('短标题 &lt;A&amp;B&gt; &quot;C&quot; &#39;D&#39;'));
  assert.ok(withSub.includes('副标题 &lt;S&amp;1&gt; &quot;quote&quot;'));
  assert.ok(withSub.includes('分类 &lt;X&amp;Y&gt;'));
  assert.ok(withSub.includes('品牌 &lt;Z&gt;'));
  assert.ok(!withSub.includes('<A&B>'));
  assert.ok(!withSub.includes('<S&1>'));
  assert.ok(!withSub.includes('<X&Y>'));
  assert.ok(!withSub.includes('<Z>'));
  assert.match(withSub, /class="title title-short"/);
  assert.match(withSub, /class="subtitle"/);

  const withoutSub = buildXhsCoverOverlayHtml({
    title: '深入理解现代编译器增量构建与缓存失效机制实践指南',
    subtitle: '   ',
    category: '',
    bgDataUrl: 'data:image/png;base64,BBBB',
  });
  assert.ok(withoutSub.includes('主线程之外'));
  assert.match(withoutSub, /class="title title-medium"/);
  assert.ok(!withoutSub.includes('class="subtitle"'));
  assert.ok(!withoutSub.includes('class="category"'));

  const longHtml = buildXhsCoverOverlayHtml({
    title: '从零开始搭建高可靠跨平台持续集成流水线：构建缓存优化、签名隔离、灰度发布与全链路故障复盘记录',
    bgDataUrl: 'data:image/png;base64,CCCC',
  });
  assert.match(longHtml, /class="title title-long"/);
});

test('generateXhsCover rejects unsupported provider values', async () => {
  await withTempDir(async (dir) => {
    for (const bad of ['none', 'ollama', 'unknown']) {
      await assert.rejects(
        () => generateXhsCover({
          outDir: path.join(dir, bad),
          source: 'posts/test/index.md',
          title: '测试文章',
          provider: bad,
          root: dir,
        }),
        /cover-provider|provider/,
      );
    }
  });
});

test('priority 1: coverPath straight fits to 1080x1440 without text overlay and skips mflux', async () => {
  await withTempDir(async (dir) => {
    const outDir = path.join(dir, 'out');
    const coverPath = path.join(dir, 'custom.png');
    await writeFile(coverPath, FAKE_CUSTOM_PNG);

    let runCalled = false;
    let capturedHtml = '';
    let capturedOpts = null;

    const result = await generateXhsCover({
      outDir,
      source: 'posts/test/index.md',
      title: '不应出现在封面上的标题',
      subtitle: '不应出现的副标题',
      categories: ['不应出现'],
      coverPath,
      coverBgPath: path.join(dir, 'ignored-bg.png'),
      provider: 'mflux',
      root: dir,
      run: async () => {
        runCalled = true;
      },
      renderOverlay: async (html, session, opts) => {
        capturedHtml = html;
        capturedOpts = opts;
        assert.equal(session, undefined);
        return FAKE_PNG;
      },
    });

    assert.equal(runCalled, false);
    assert.equal(result.resolvedProvider, 'custom');
    assert.equal(result.bgFile, null);
    assert.equal(result.prompt, null);
    assert.equal(result.seed, null);
    assert.equal(result.warning, null);
    assert.equal(result.coverFile, path.join(outDir, 'cover.png'));
    assert.deepEqual(result.coverPng, FAKE_PNG);
    assert.deepEqual(capturedOpts, { width: 1080, height: 1800, scale: 1 });
    assert.ok(capturedHtml.includes(`data:image/png;base64,${FAKE_CUSTOM_PNG.toString('base64')}`));
    assert.ok(!capturedHtml.includes('不应出现在封面上的标题'));
    assert.ok(!capturedHtml.includes('不应出现的副标题'));
    assert.ok(!capturedHtml.includes('class="title'));
    assert.ok(!capturedHtml.includes('主线程之外'));
    assert.deepEqual(await readFile(result.coverFile), FAKE_PNG);
  });
});

test('priority 2: coverBgPath renders 1080x1440 overlay with escaped title and subtitle', async () => {
  await withTempDir(async (dir) => {
    const outDir = path.join(dir, 'out');
    const coverBgPath = path.join(dir, 'bg.png');
    await writeFile(coverBgPath, FAKE_BG_PNG);

    let runCalled = false;
    let capturedHtml = '';
    const result = await generateXhsCover({
      outDir,
      source: 'posts/test/index.md',
      title: '使用自定义背景图 <测试>',
      subtitle: '副标题 <补充说明>',
      categories: ['工程笔记'],
      coverBgPath,
      provider: 'mflux',
      root: dir,
      run: async () => {
        runCalled = true;
      },
      renderOverlay: async (html, _session, opts) => {
        capturedHtml = html;
        assert.deepEqual(opts, { width: 1080, height: 1800, scale: 1 });
        return FAKE_PNG;
      },
    });

    assert.equal(runCalled, false);
    assert.equal(result.resolvedProvider, 'cover-bg');
    assert.equal(result.bgFile, coverBgPath);
    assert.equal(result.prompt, null);
    assert.equal(result.seed, null);
    assert.equal(result.warning, null);
    assert.ok(capturedHtml.includes(`data:image/png;base64,${FAKE_BG_PNG.toString('base64')}`));
    assert.ok(capturedHtml.includes('使用自定义背景图 &lt;测试&gt;'));
    assert.ok(capturedHtml.includes('副标题 &lt;补充说明&gt;'));
    assert.ok(capturedHtml.includes('工程笔记'));
    assert.deepEqual(await readFile(result.coverFile), FAKE_PNG);
  });
});

test('priority 3: mflux invokes uv-run.sh with 768x1024, caches cover-bg, hits cache, and regenCover forces rebuild', async () => {
  const prevModel = process.env.SYNDICATE_MFLUX_MODEL;
  const prevQuant = process.env.SYNDICATE_MFLUX_QUANTIZE;
  delete process.env.SYNDICATE_MFLUX_MODEL;
  delete process.env.SYNDICATE_MFLUX_QUANTIZE;

  try {
    await withTempDir(async (dir) => {
      const outDir = path.join(dir, 'out');
      const calls = [];
      let capturedHtml = '';
      let capturedOpts = null;

      const run = async (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        const outputIdx = args.indexOf('--output');
        await writeFile(args[outputIdx + 1], FAKE_BG_PNG);
      };
      const renderOverlay = async (html, _session, opts) => {
        capturedHtml = html;
        capturedOpts = opts;
        return FAKE_PNG;
      };

      const params = {
        outDir,
        source: 'content/posts/demo/index.md',
        title: 'Swift 并发与 Actor 隔离实践',
        subtitle: '踩坑复盘',
        digest: '探讨现代 Swift 并发模型',
        tags: ['Swift', 'iOS'],
        categories: ['技术'],
        provider: 'mflux',
        root: dir,
        run,
        renderOverlay,
      };

      const first = await generateXhsCover(params);
      assert.equal(first.resolvedProvider, 'mflux');
      assert.equal(first.warning, null);
      assert.equal(first.bgFile, path.join(outDir, 'cover-bg.png'));
      assert.equal(calls.length, 1);

      const expectedPrompt = buildXhsCoverPrompt(params);
      assert.equal(first.prompt, expectedPrompt);
      assert.equal(typeof first.seed, 'number');
      assert.equal(calls[0].cmd, path.join(dir, 'scripts/uv-run.sh'));
      assert.ok(calls[0].opts.maxBuffer >= 16 * 1024 * 1024);
      assert.deepEqual(calls[0].args, [
        '--group', 'wechat-cover',
        'mflux-generate-z-image-turbo',
        '--model', 'z-image-turbo',
        '--prompt', expectedPrompt,
        '--width', '768',
        '--height', '1280',
        '--steps', '8',
        '--seed', String(first.seed),
        '--quantize', '4',
        '--output', path.join(outDir, 'cover-bg.tmp.png'),
      ]);
      assert.deepEqual(capturedOpts, { width: 1080, height: 1800, scale: 1 });
      assert.ok(capturedHtml.includes(`data:image/png;base64,${FAKE_BG_PNG.toString('base64')}`));
      assert.ok(capturedHtml.includes('踩坑复盘'));

      const meta = JSON.parse(await readFile(path.join(outDir, 'cover-bg.json'), 'utf8'));
      const expectedKey = createHash('sha256')
        .update(`${expectedPrompt}z-image-turbo7681280${first.seed}4${XHS_COVER_RENDER_VERSION}`)
        .digest('hex');
      assert.deepEqual(meta, { key: expectedKey, file: 'cover-bg.png' });

      // Cache hit skips run.
      const second = await generateXhsCover(params);
      assert.equal(second.resolvedProvider, 'mflux');
      assert.equal(second.warning, null);
      assert.equal(calls.length, 1);

      // regenCover: true forces re-running mflux.
      const third = await generateXhsCover({ ...params, regenCover: true });
      assert.equal(third.resolvedProvider, 'mflux');
      assert.equal(calls.length, 2);
    });
  } finally {
    if (prevModel === undefined) delete process.env.SYNDICATE_MFLUX_MODEL;
    else process.env.SYNDICATE_MFLUX_MODEL = prevModel;
    if (prevQuant === undefined) delete process.env.SYNDICATE_MFLUX_QUANTIZE;
    else process.env.SYNDICATE_MFLUX_QUANTIZE = prevQuant;
  }
});

test('priority 4: provider gradient and auto fallback on mflux error', async () => {
  await withTempDir(async (dir) => {
    // Explicit gradient
    let gradRunCalled = false;
    let gradHtml = '';
    const gradParams = {
      outDir: path.join(dir, 'out-grad'),
      source: 'posts/grad/index.md',
      title: '纯渐变竖版封面',
      subtitle: '简洁排版',
      categories: ['架构'],
      provider: 'gradient',
      root: dir,
      run: async () => {
        gradRunCalled = true;
      },
      renderOverlay: async (html, _session, opts) => {
        gradHtml = html;
        assert.deepEqual(opts, { width: 1080, height: 1800, scale: 1 });
        return FAKE_PNG;
      },
    };
    const gradResult = await generateXhsCover(gradParams);
    assert.equal(gradRunCalled, false);
    assert.equal(gradResult.resolvedProvider, 'gradient');
    assert.equal(gradResult.bgFile, null);
    assert.equal(gradResult.warning, null);
    const expectedSvg = buildXhsGradientCoverSvg({
      title: gradParams.title,
      category: gradParams.categories[0],
      seed: gradResult.seed,
    });
    assert.ok(gradHtml.includes(`data:image/svg+xml;base64,${Buffer.from(expectedSvg, 'utf8').toString('base64')}`));
    assert.deepEqual(await readFile(gradResult.coverFile), FAKE_PNG);

    // provider: 'auto' falls back to gradient with non-null warning when run throws
    let autoHtml = '';
    const autoResult = await generateXhsCover({
      outDir: path.join(dir, 'out-auto'),
      source: 'posts/fail/index.md',
      title: '自动回退测试',
      categories: ['运维'],
      provider: 'auto',
      root: dir,
      run: async () => {
        throw new Error('mflux executable missing');
      },
      renderOverlay: async (html) => {
        autoHtml = html;
        return FAKE_PNG;
      },
    });
    assert.equal(autoResult.resolvedProvider, 'gradient');
    assert.equal(autoResult.bgFile, null);
    assert.ok(autoResult.warning && autoResult.warning.includes('mflux executable missing'));
    assert.ok(autoHtml.includes('data:image/svg+xml;base64,'));
    assert.deepEqual(await readFile(autoResult.coverFile), FAKE_PNG);

    // provider: 'mflux' rethrows when run throws
    await assert.rejects(
      () => generateXhsCover({
        outDir: path.join(dir, 'out-strict'),
        source: 'posts/fail/index.md',
        title: '严格模式测试',
        provider: 'mflux',
        root: dir,
        run: async () => {
          throw new Error('mflux OOM');
        },
        renderOverlay: async () => FAKE_PNG,
      }),
      /mflux OOM/,
    );
  });
});

test('buildXhsCoverOverlayHtml: sanitizes Chinese corporate category label', () => {
  const html = buildXhsCoverOverlayHtml({
    title: 'Swift Macro 实战',
    category: '绿联工作笔记',
  });
  assert.ok(html.includes('>工程笔记</div>'));
  assert.ok(!html.includes('绿联'));
});
