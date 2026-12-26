import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  COVER_WIDTH,
  COVER_HEIGHT,
  COVER_RENDER_VERSION,
  MFLUX_MODEL,
  buildCoverPrompt,
  deriveCoverSeed,
  buildGradientCoverSvg,
  buildCoverOverlayHtml,
  generateWechatCover,
} from '../src/wechat-cover.js';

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

const FAKE_BG_PNG = Buffer.concat([FAKE_PNG, Buffer.from('bg-marker')]);
const FAKE_CUSTOM_PNG = Buffer.concat([FAKE_PNG, Buffer.from('custom-marker')]);
const NO_TEXT_CONSTRAINT = 'no text, no letters, no watermark, no logo, clean minimal editorial tech atmosphere';

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wechat-cover-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('exports expected cover constants', () => {
  assert.equal(COVER_WIDTH, 900);
  assert.equal(COVER_HEIGHT, 383);
  assert.equal(COVER_RENDER_VERSION, '1');
  assert.equal(MFLUX_MODEL, process.env.SYNDICATE_MFLUX_MODEL || 'z-image-turbo');
});

test('buildCoverPrompt always appends no-text constraint and omits raw Chinese title text', () => {
  const prompt = buildCoverPrompt({
    title: '彻底排查 iOS 内存泄漏与崩溃',
    digest: '记录一次线上内存暴涨问题的定位过程。',
    tags: ['iOS', '调试', '原创'],
    categories: ['工程实践'],
  });

  assert.ok(prompt.includes(NO_TEXT_CONSTRAINT));
  assert.doesNotMatch(prompt, /[\u4e00-\u9fff]/);
  assert.ok(prompt.length > NO_TEXT_CONSTRAINT.length);
});

test('buildCoverPrompt handles customPrompt override while ensuring no-text reminder', () => {
  const prompt = buildCoverPrompt({
    title: '忽略我',
    customPrompt: 'minimalist dark blue geometric glass waves',
  });
  assert.ok(prompt.startsWith('minimalist dark blue geometric glass waves'));
  assert.ok(prompt.includes(NO_TEXT_CONSTRAINT));

  const alreadyConstrained = `abstract indigo prism, ${NO_TEXT_CONSTRAINT}`;
  const deduped = buildCoverPrompt({ customPrompt: alreadyConstrained });
  const occurrences = deduped.split(NO_TEXT_CONSTRAINT).length - 1;
  assert.equal(occurrences, 1);
});

test('deriveCoverSeed returns deterministic 31-bit unsigned integer', () => {
  const s1 = deriveCoverSeed('posts/a/index.md', 'prompt one');
  const s2 = deriveCoverSeed('posts/a/index.md', 'prompt one');
  const s3 = deriveCoverSeed('posts/b/index.md', 'prompt one');
  const s4 = deriveCoverSeed('posts/a/index.md', 'prompt two');

  assert.equal(s1, s2);
  assert.notEqual(s1, s3);
  assert.notEqual(s1, s4);
  for (const s of [s1, s3, s4]) {
    assert.ok(Number.isInteger(s));
    assert.ok(s >= 0 && s <= 0x7fffffff);
  }
});

test('buildGradientCoverSvg generates deterministic 900x383 clean SVG without scripts or baked text', () => {
  const svgA = buildGradientCoverSvg({ title: '测试标题不应写入 SVG', category: '技术', seed: 12345 });
  const svgB = buildGradientCoverSvg({ title: '另一个标题', category: '工程', seed: 12345 });
  const svgC = buildGradientCoverSvg({ title: '测试标题不应写入 SVG', category: '技术', seed: 54321 });

  assert.equal(svgA, svgB);
  assert.notEqual(svgA, svgC);
  assert.match(svgA, /<svg\b[^>]*width="900"[^>]*height="383"/);
  assert.match(svgA, /viewBox="0 0 900 383"/);
  assert.doesNotMatch(svgA, /<script\b/i);
  assert.doesNotMatch(svgA, /<foreignObject\b/i);
  assert.doesNotMatch(svgA, /测试标题不应写入 SVG/);
});

test('buildCoverOverlayHtml escapes HTML special characters and uses adaptive title classes', () => {
  const shortHtml = buildCoverOverlayHtml({
    title: '短标题 <A&B> "C" \'D\'',
    category: '分类 <X&Y>',
    brand: '品牌 <Z>',
    bgDataUrl: 'data:image/png;base64,AAAA',
  });

  assert.ok(shortHtml.includes('width: 900px'));
  assert.ok(shortHtml.includes('height: 383px'));
  assert.ok(shortHtml.includes('data:image/png;base64,AAAA'));
  assert.ok(shortHtml.includes('短标题 &lt;A&amp;B&gt; &quot;C&quot; &#39;D&#39;'));
  assert.ok(shortHtml.includes('分类 &lt;X&amp;Y&gt;'));
  assert.ok(shortHtml.includes('品牌 &lt;Z&gt;'));
  assert.ok(!shortHtml.includes('<A&B>'));
  assert.ok(!shortHtml.includes('<X&Y>'));
  assert.ok(!shortHtml.includes('<Z>'));
  assert.match(shortHtml, /class="title title-short"/);

  const mediumHtml = buildCoverOverlayHtml({
    title: '深入理解现代编译器增量构建与缓存失效机制实践指南',
    category: '工程实践',
    bgDataUrl: 'data:image/png;base64,AAAA',
  });
  assert.ok(mediumHtml.includes('主线程之外'));
  assert.match(mediumHtml, /class="title title-medium"/);

  const longHtml = buildCoverOverlayHtml({
    title: '从零开始搭建高可靠跨平台持续集成流水线：构建缓存优化、签名隔离、灰度发布与全链路故障复盘记录',
    category: 'CI/CD',
    bgDataUrl: 'data:image/png;base64,AAAA',
  });
  assert.match(longHtml, /class="title title-long"/);

  const noCatHtml = buildCoverOverlayHtml({
    title: '无分类标题',
    category: '',
    bgDataUrl: 'data:image/png;base64,AAAA',
  });
  assert.ok(!noCatHtml.includes('class="category"'));
});

test('generateWechatCover rejects unsupported provider values', async () => {
  await withTempDir(async (dir) => {
    for (const bad of ['none', 'ollama', 'unknown']) {
      await assert.rejects(
        () => generateWechatCover({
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

test('priority 1: coverPath straight fits to 900x383 without title overlay and never calls mflux', async () => {
  await withTempDir(async (dir) => {
    const outDir = path.join(dir, 'out');
    const coverPath = path.join(dir, 'custom.png');
    await writeFile(coverPath, FAKE_CUSTOM_PNG);

    let runCalled = false;
    let capturedHtml = '';
    let capturedOpts = null;

    const result = await generateWechatCover({
      outDir,
      source: 'posts/test/index.md',
      title: '不应出现在封面上的标题',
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
    assert.deepEqual(capturedOpts, { width: 900, height: 383, scale: 1 });
    assert.ok(capturedHtml.includes(`data:image/png;base64,${FAKE_CUSTOM_PNG.toString('base64')}`));
    assert.ok(!capturedHtml.includes('不应出现在封面上的标题'));
    assert.ok(!capturedHtml.includes('不应出现'));
    assert.ok(!capturedHtml.includes('class="title'));
    assert.ok(!capturedHtml.includes('主线程之外'));

    const saved = await readFile(result.coverFile);
    assert.deepEqual(saved, FAKE_PNG);
  });
});

test('priority 2: coverBgPath renders overlay with base64 data URL and title without calling mflux', async () => {
  await withTempDir(async (dir) => {
    const outDir = path.join(dir, 'out');
    const coverBgPath = path.join(dir, 'bg.png');
    await writeFile(coverBgPath, FAKE_BG_PNG);

    let runCalled = false;
    let capturedHtml = '';
    const result = await generateWechatCover({
      outDir,
      source: 'posts/test/index.md',
      title: '使用自定义背景图 <测试>',
      categories: ['工程笔记'],
      coverBgPath,
      provider: 'mflux',
      root: dir,
      run: async () => {
        runCalled = true;
      },
      renderOverlay: async (html, _session, opts) => {
        capturedHtml = html;
        assert.deepEqual(opts, { width: 900, height: 383, scale: 1 });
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
    assert.ok(capturedHtml.includes('工程笔记'));
    assert.deepEqual(await readFile(result.coverFile), FAKE_PNG);
  });
});

test('priority 3: mflux invokes uv-run.sh with expected args, caches metadata, and regenCover forces rebuild', async () => {
  const prevModel = process.env.SYNDICATE_MFLUX_MODEL;
  const prevQuant = process.env.SYNDICATE_MFLUX_QUANTIZE;
  delete process.env.SYNDICATE_MFLUX_MODEL;
  delete process.env.SYNDICATE_MFLUX_QUANTIZE;

  try {
    await withTempDir(async (dir) => {
      const outDir = path.join(dir, 'out');
      const calls = [];
      let capturedHtml = '';

      const run = async (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        const outputIdx = args.indexOf('--output');
        await writeFile(args[outputIdx + 1], FAKE_BG_PNG);
      };
      const renderOverlay = async (html) => {
        capturedHtml = html;
        return FAKE_PNG;
      };

      const params = {
        outDir,
        source: 'content/posts/demo/index.md',
        title: 'Swift 并发与 Actor 隔离实践',
        digest: '探讨现代 Swift 并发模型',
        tags: ['Swift', 'iOS'],
        categories: ['技术'],
        provider: 'auto',
        root: dir,
        run,
        renderOverlay,
      };

      const first = await generateWechatCover(params);
      assert.equal(first.resolvedProvider, 'mflux');
      assert.equal(first.warning, null);
      assert.equal(first.bgFile, path.join(outDir, 'cover-bg.png'));
      assert.equal(calls.length, 1);

      const expectedPrompt = buildCoverPrompt(params);
      const expectedSeed = deriveCoverSeed(params.source, expectedPrompt);
      assert.equal(first.prompt, expectedPrompt);
      assert.equal(first.seed, expectedSeed);
      assert.equal(calls[0].cmd, path.join(dir, 'scripts/uv-run.sh'));
      assert.ok(calls[0].opts.maxBuffer >= 16 * 1024 * 1024, 'expected mflux maxBuffer >= 16 MiB');
      assert.deepEqual(calls[0].args, [
        '--group', 'wechat-cover',
        'mflux-generate-z-image-turbo',
        '--model', 'z-image-turbo',
        '--prompt', expectedPrompt,
        '--width', '1056',
        '--height', '448',
        '--steps', '8',
        '--seed', String(expectedSeed),
        '--quantize', '4',
        '--output', path.join(outDir, 'cover-bg.tmp.png'),
      ]);
      assert.ok(capturedHtml.includes(`data:image/png;base64,${FAKE_BG_PNG.toString('base64')}`));

      const meta = JSON.parse(await readFile(path.join(outDir, 'cover-bg.json'), 'utf8'));
      const expectedKey = createHash('sha256')
        .update(`${expectedPrompt}z-image-turbo1056448${expectedSeed}4${COVER_RENDER_VERSION}`)
        .digest('hex');
      assert.deepEqual(meta, { key: expectedKey, file: 'cover-bg.png' });

      // Second call hits cache: run must NOT be called again.
      const second = await generateWechatCover(params);
      assert.equal(second.resolvedProvider, 'mflux');
      assert.equal(second.warning, null);
      assert.equal(calls.length, 1);

      // regenCover: true forces re-running mflux.
      const third = await generateWechatCover({ ...params, regenCover: true });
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

test('mflux honors SYNDICATE_MFLUX_MODEL and SYNDICATE_MFLUX_QUANTIZE env overrides', async () => {
  const prevModel = process.env.SYNDICATE_MFLUX_MODEL;
  const prevQuant = process.env.SYNDICATE_MFLUX_QUANTIZE;
  process.env.SYNDICATE_MFLUX_MODEL = 'custom-turbo';
  process.env.SYNDICATE_MFLUX_QUANTIZE = '4';

  try {
    await withTempDir(async (dir) => {
      const outDir = path.join(dir, 'out');
      let seenArgs = [];
      await generateWechatCover({
        outDir,
        source: 'posts/env/index.md',
        title: '环境变量覆盖',
        provider: 'mflux',
        root: dir,
        run: async (_cmd, args) => {
          seenArgs = args;
          await writeFile(args[args.indexOf('--output') + 1], FAKE_BG_PNG);
        },
        renderOverlay: async () => FAKE_PNG,
      });

      assert.equal(seenArgs[seenArgs.indexOf('--model') + 1], 'custom-turbo');
      assert.equal(seenArgs[seenArgs.indexOf('--quantize') + 1], '4');
    });
  } finally {
    if (prevModel === undefined) delete process.env.SYNDICATE_MFLUX_MODEL;
    else process.env.SYNDICATE_MFLUX_MODEL = prevModel;
    if (prevQuant === undefined) delete process.env.SYNDICATE_MFLUX_QUANTIZE;
    else process.env.SYNDICATE_MFLUX_QUANTIZE = prevQuant;
  }
});

test('provider auto falls back to gradient with warning when mflux fails; provider mflux throws', async () => {
  await withTempDir(async (dir) => {
    const outDirAuto = path.join(dir, 'out-auto');
    let capturedHtml = '';

    const autoResult = await generateWechatCover({
      outDir: outDirAuto,
      source: 'posts/fail/index.md',
      title: '回退测试',
      categories: ['运维'],
      provider: 'auto',
      root: dir,
      run: async () => {
        throw new Error('mflux executable missing');
      },
      renderOverlay: async (html) => {
        capturedHtml = html;
        return FAKE_PNG;
      },
    });

    assert.equal(autoResult.resolvedProvider, 'gradient');
    assert.equal(autoResult.bgFile, null);
    assert.ok(autoResult.warning && autoResult.warning.includes('mflux executable missing'));
    assert.ok(capturedHtml.includes('data:image/svg+xml;base64,'));
    assert.deepEqual(await readFile(autoResult.coverFile), FAKE_PNG);

    const outDirStrict = path.join(dir, 'out-strict');
    await assert.rejects(
      () => generateWechatCover({
        outDir: outDirStrict,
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

test('provider auto falls back when mflux exits without writing background file', async () => {
  await withTempDir(async (dir) => {
    const result = await generateWechatCover({
      outDir: path.join(dir, 'out'),
      source: 'posts/no-output/index.md',
      title: '缺少输出文件',
      provider: 'auto',
      root: dir,
      run: async () => {},
      renderOverlay: async () => FAKE_PNG,
    });
    assert.equal(result.resolvedProvider, 'gradient');
    assert.ok(result.warning);
  });
});

test('provider gradient uses buildGradientCoverSvg and never calls mflux', async () => {
  await withTempDir(async (dir) => {
    const outDir = path.join(dir, 'out');
    let runCalled = false;
    let capturedHtml = '';
    const params = {
      outDir,
      source: 'posts/grad/index.md',
      title: '纯渐变封面',
      categories: ['架构'],
      provider: 'gradient',
      root: dir,
      run: async () => {
        runCalled = true;
      },
      renderOverlay: async (html) => {
        capturedHtml = html;
        return FAKE_PNG;
      },
    };

    const result = await generateWechatCover(params);
    assert.equal(runCalled, false);
    assert.equal(result.resolvedProvider, 'gradient');
    assert.equal(result.bgFile, null);
    assert.equal(result.warning, null);

    const expectedSvg = buildGradientCoverSvg({
      title: params.title,
      category: params.categories[0],
      seed: result.seed,
    });
    const expectedDataUrl = `data:image/svg+xml;base64,${Buffer.from(expectedSvg, 'utf8').toString('base64')}`;
    assert.ok(capturedHtml.includes(expectedDataUrl));
    assert.deepEqual(await readFile(result.coverFile), FAKE_PNG);
  });
});

test('cache miss when coverPrompt changes or cover-bg.json is invalid', async () => {
  await withTempDir(async (dir) => {
    const outDir = path.join(dir, 'out');
    let calls = 0;
    const run = async (_cmd, args) => {
      calls++;
      await writeFile(args[args.indexOf('--output') + 1], FAKE_BG_PNG);
    };
    const renderOverlay = async () => FAKE_PNG;

    await generateWechatCover({
      outDir,
      source: 'posts/cache/index.md',
      title: '缓存失效测试',
      coverPrompt: 'minimalist glass waves in deep navy',
      provider: 'mflux',
      root: dir,
      run,
      renderOverlay,
    });
    assert.equal(calls, 1);

    await generateWechatCover({
      outDir,
      source: 'posts/cache/index.md',
      title: '缓存失效测试',
      coverPrompt: 'abstract metallic circuit board dusk lighting',
      provider: 'mflux',
      root: dir,
      run,
      renderOverlay,
    });
    assert.equal(calls, 2);

    await writeFile(path.join(outDir, 'cover-bg.json'), '{broken json', 'utf8');
    await generateWechatCover({
      outDir,
      source: 'posts/cache/index.md',
      title: '缓存失效测试',
      coverPrompt: 'abstract metallic circuit board dusk lighting',
      provider: 'mflux',
      root: dir,
      run,
      renderOverlay,
    });
    assert.equal(calls, 3);
  });
});

test('non-PNG mflux output falls back in auto, throws in mflux, cleans temp file, and never poisons cache', async () => {
  await withTempDir(async (dir) => {
    const outDirAuto = path.join(dir, 'out-auto');
    const corrupt = Buffer.from('not-a-valid-png-payload');

    const autoResult = await generateWechatCover({
      outDir: outDirAuto,
      source: 'posts/corrupt/index.md',
      title: '损坏输出回退',
      provider: 'auto',
      root: dir,
      run: async (_cmd, args) => {
        const out = args[args.indexOf('--output') + 1];
        assert.ok(out.endsWith('cover-bg.tmp.png'));
        await writeFile(out, corrupt);
      },
      renderOverlay: async () => FAKE_PNG,
    });

    assert.equal(autoResult.resolvedProvider, 'gradient');
    assert.match(autoResult.warning, /PNG/);
    await assert.rejects(() => readFile(path.join(outDirAuto, 'cover-bg.tmp.png')), { code: 'ENOENT' });
    await assert.rejects(() => readFile(path.join(outDirAuto, 'cover-bg.png')), { code: 'ENOENT' });
    await assert.rejects(() => readFile(path.join(outDirAuto, 'cover-bg.json')), { code: 'ENOENT' });

    const outDirStrict = path.join(dir, 'out-strict');
    await assert.rejects(
      () => generateWechatCover({
        outDir: outDirStrict,
        source: 'posts/corrupt/index.md',
        title: '损坏输出报错',
        provider: 'mflux',
        root: dir,
        run: async (_cmd, args) => {
          await writeFile(args[args.indexOf('--output') + 1], corrupt);
        },
        renderOverlay: async () => FAKE_PNG,
      }),
      /PNG/,
    );
    await assert.rejects(() => readFile(path.join(outDirStrict, 'cover-bg.tmp.png')), { code: 'ENOENT' });
    await assert.rejects(() => readFile(path.join(outDirStrict, 'cover-bg.png')), { code: 'ENOENT' });
    await assert.rejects(() => readFile(path.join(outDirStrict, 'cover-bg.json')), { code: 'ENOENT' });
  });
});

test('failed regenCover preserves prior valid cache and corrupt cover-bg.png is treated as cache miss', async () => {
  await withTempDir(async (dir) => {
    const outDir = path.join(dir, 'out');
    let calls = 0;
    const base = {
      outDir,
      source: 'posts/cache-guard/index.md',
      title: '缓存保护',
      provider: 'mflux',
      root: dir,
      renderOverlay: async () => FAKE_PNG,
    };

    await generateWechatCover({
      ...base,
      run: async (_cmd, args) => {
        calls++;
        await writeFile(args[args.indexOf('--output') + 1], FAKE_BG_PNG);
      },
    });
    assert.equal(calls, 1);
    const savedMeta = await readFile(path.join(outDir, 'cover-bg.json'), 'utf8');

    // Failed regenCover with non-PNG leaves prior valid cover-bg.png and cover-bg.json intact.
    await assert.rejects(
      () => generateWechatCover({
        ...base,
        regenCover: true,
        run: async (_cmd, args) => {
          calls++;
          await writeFile(args[args.indexOf('--output') + 1], Buffer.from('corrupt-bytes'));
        },
      }),
      /PNG/,
    );
    assert.equal(calls, 2);
    assert.deepEqual(await readFile(path.join(outDir, 'cover-bg.png')), FAKE_BG_PNG);
    assert.equal(await readFile(path.join(outDir, 'cover-bg.json'), 'utf8'), savedMeta);
    await assert.rejects(() => readFile(path.join(outDir, 'cover-bg.tmp.png')), { code: 'ENOENT' });

    // If cover-bg.png on disk is corrupted externally, readCachedBg treats it as a cache miss.
    await writeFile(path.join(outDir, 'cover-bg.png'), Buffer.from('external-corruption'));
    await generateWechatCover({
      ...base,
      run: async (_cmd, args) => {
        calls++;
        await writeFile(args[args.indexOf('--output') + 1], FAKE_BG_PNG);
      },
    });
    assert.equal(calls, 3);
    assert.deepEqual(await readFile(path.join(outDir, 'cover-bg.png')), FAKE_BG_PNG);
  });
});
