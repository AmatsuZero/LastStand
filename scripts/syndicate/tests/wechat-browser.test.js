import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CliError } from '../src/args.js';
import {
  SELECTORS,
  WECHAT_ORIGIN,
  buildEditUrl,
  createWechatClient,
  extractToken,
  wechatContentShape,
  wechatFingerprint,
} from '../src/wechat-browser.js';

const TOKEN = '9876543210';

let originalConsoleLog;
test.before(() => {
  originalConsoleLog = console.log;
  console.log = () => {};
});
test.after(() => {
  console.log = originalConsoleLog;
});
const APPMSGID = '100001234';
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

const BASE_HTML = '<section><h2>小节标题</h2><p>正文内容 429 与验证码说明</p><table><tr><th>列A</th></tr><tr><td>值1</td></tr></table><pre><code>const x = 1;</code></pre><p>SYNDICATE_ASSET_1</p></section>';
const BASE_SHAPE = {
  text: '小节标题正文内容429与验证码说明列A值1constx=1;',
  markers: 0,
  links: [],
  headings: ['小节标题'],
  tables: [[['列A'], ['值1']]],
  code: ['constx=1;'],
  images: [
    {
      url: 'https://mmbiz.qpic.cn/mmbiz_png/abc123/640?wx_fmt=png&tp=webp#imgIndex=0',
      loaded: true,
      width: 800,
      height: 600,
    },
  ],
};

function makePage(overrides = {}) {
  return {
    url: `${WECHAT_ORIGIN}/cgi-bin/appmsg`,
    origin: WECHAT_ORIGIN,
    pathname: '/cgi-bin/appmsg',
    href: `${WECHAT_ORIGIN}/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&isNew=0&type=10&createType=0&appmsgid=${APPMSGID}&token=${TOKEN}&lang=zh_CN`,
    appmsgid: APPMSGID,
    isLogin: false,
    isHome: false,
    isEditor: true,
    isDraftList: false,
    missing: false,
    hasCover: true,
    saved: true,
    saving: false,
    visible: true,
    title: '微信文章标题',
    author: '主线程之外',
    digest: '文章摘要内容',
    notices: [],
    securityCheck: false,
    drafts: [],
    shape: BASE_SHAPE,
    ...overrides,
  };
}

/**
 * Fake ChromeSession matching scripts/syndicate/src/chrome-cdp.js.
 * Supports per-test evaluate scripts (array of page snapshots or custom handler).
 */
function fakeSession({
  pages = [],
  onEvaluate,
  onNavigate,
  onOpenTab,
  onSetFileInputFiles,
} = {}) {
  const calls = [];
  const tabs = new Map();
  let currentTab = null;
  let seq = 0;
  let pageReads = 0;
  const queue = [...pages];
  let lastPage = queue[0] ?? makePage();

  const session = {
    calls,
    tabs,
    get currentTab() { return currentTab; },
    get pageReads() { return pageReads; },

    async openTab(url = 'about:blank') {
      calls.push({ method: 'openTab', url });
      const id = `tab-${++seq}`;
      tabs.set(id, { url });
      currentTab = id;
      onOpenTab?.(url, id);
      return id;
    },

    async selectTab(id) {
      calls.push({ method: 'selectTab', id });
      assert.ok(tabs.has(id), `selectTab called with unknown tab ${id}`);
      currentTab = id;
    },

    async closeTab(id = currentTab) {
      calls.push({ method: 'closeTab', id });
      tabs.delete(id);
      if (currentTab === id) currentTab = tabs.keys().next().value ?? null;
    },

    async navigate(url, id = currentTab) {
      calls.push({ method: 'navigate', url, id });
      if (id && tabs.has(id)) tabs.get(id).url = url;
      onNavigate?.(url, id);
    },

    async bringToFront(id = currentTab) {
      calls.push({ method: 'bringToFront', id });
    },

    async setFileInputFiles(selector, files, id = currentTab) {
      calls.push({ method: 'setFileInputFiles', selector, files, id });
      if (onSetFileInputFiles) return onSetFileInputFiles(selector, files, id);
      return undefined;
    },

    async evaluate(expression, id = currentTab) {
      calls.push({ method: 'evaluate', expression, id });
      if (onEvaluate) {
        const custom = await onEvaluate(expression, id, { calls, pageReads });
        if (custom !== undefined) return custom;
      }
      if (expression.includes('__WECHAT_READ_PAGE__')) {
        pageReads += 1;
        if (queue.length) lastPage = queue.shift();
        return lastPage;
      }
      return true;
    },

    async close() {
      calls.push({ method: 'close' });
    },
  };

  return session;
}

async function withTempFiles(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'syndicate-wechat-browser-'));
  try {
    const coverFile = path.join(dir, 'cover.png');
    const assetFile = path.join(dir, 'diagram.png');
    await writeFile(coverFile, PNG_BYTES);
    await writeFile(assetFile, PNG_BYTES);
    await fn({ dir, coverFile, assetFile });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('WECHAT_ORIGIN matches mp.weixin.qq.com', () => {
  assert.equal(WECHAT_ORIGIN, 'https://mp.weixin.qq.com');
});

test('extractToken reads token from logged-in URL and rejects login/non-WeChat URLs', () => {
  assert.equal(
    extractToken('https://mp.weixin.qq.com/cgi-bin/home?t=home/index&token=12345&lang=zh_CN'),
    '12345',
  );
  assert.equal(
    extractToken('https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&token=998877&lang=zh_CN'),
    '998877',
  );
  assert.equal(extractToken('https://mp.weixin.qq.com/'), null);
  assert.equal(extractToken('https://mp.weixin.qq.com/cgi-bin/loginpage?t=wxm2-login&lang=zh_CN'), null);
  assert.equal(extractToken('https://mp.weixin.qq.com/cgi-bin/loginpage?token=12345'), null);
  assert.equal(extractToken('https://mp.weixin.qq.com/cgi-bin/home?token=&lang=zh_CN'), null);
  assert.equal(extractToken('https://evil.example.com/cgi-bin/home?token=12345'), null);
  assert.equal(extractToken('not-a-url'), null);
  assert.equal(extractToken(''), null);
});

test('buildEditUrl builds new and existing edit URLs and validates appmsgid', () => {
  const newUrl = new URL(buildEditUrl(TOKEN));
  assert.equal(newUrl.origin, WECHAT_ORIGIN);
  assert.equal(newUrl.pathname, '/cgi-bin/appmsg');
  assert.equal(newUrl.searchParams.get('t'), 'media/appmsg_edit_v2');
  assert.equal(newUrl.searchParams.get('action'), 'edit');
  assert.equal(newUrl.searchParams.get('isNew'), '1');
  assert.equal(newUrl.searchParams.get('token'), TOKEN);
  assert.equal(newUrl.searchParams.get('appmsgid'), null);

  const editUrl = new URL(buildEditUrl(TOKEN, APPMSGID));
  assert.equal(editUrl.searchParams.get('isNew'), '0');
  assert.equal(editUrl.searchParams.get('appmsgid'), APPMSGID);
  assert.equal(editUrl.searchParams.get('token'), TOKEN);

  assert.throws(() => buildEditUrl(TOKEN, `https://mp.weixin.qq.com/?token=${TOKEN}`), CliError);
  assert.throws(() => buildEditUrl(''), CliError);
});

test('ensureLogin returns token immediately when already logged in', async () => {
  const homePage = makePage({
    href: `${WECHAT_ORIGIN}/cgi-bin/home?t=home/index&token=${TOKEN}&lang=zh_CN`,
    pathname: '/cgi-bin/home',
    isHome: true,
    isEditor: false,
    appmsgid: null,
  });
  let waited = 0;
  const session = fakeSession({ pages: [homePage] });
  const client = createWechatClient({
    session,
    timeout: 500,
    interval: 0,
    onWaitLogin: () => { waited += 1; },
  });

  const token = await client.ensureLogin();
  assert.equal(token, TOKEN);
  assert.equal(waited, 0);
  assert.equal(session.calls.some((c) => c.method === 'bringToFront'), false);
});

test('ensureLogin brings window to front, calls onWaitLogin, polls until QR redirect succeeds', async () => {
  const loginPage = makePage({
    href: `${WECHAT_ORIGIN}/`,
    pathname: '/',
    isLogin: true,
    isEditor: false,
    appmsgid: null,
  });
  const homePage = makePage({
    href: `${WECHAT_ORIGIN}/cgi-bin/home?t=home/index&token=${TOKEN}&lang=zh_CN`,
    pathname: '/cgi-bin/home',
    isHome: true,
    isEditor: false,
    appmsgid: null,
  });
  let waited = 0;
  const session = fakeSession({ pages: [loginPage, loginPage, homePage] });
  const client = createWechatClient({
    session,
    timeout: 1_000,
    interval: 1,
    onWaitLogin: () => { waited += 1; },
  });

  const token = await client.ensureLogin();
  assert.equal(token, TOKEN);
  assert.equal(waited, 1);
  assert.equal(session.calls.filter((c) => c.method === 'bringToFront').length, 1);
});

test('ensureLogin throws CliError on timeout', async () => {
  const loginPage = makePage({
    href: `${WECHAT_ORIGIN}/`,
    pathname: '/',
    isLogin: true,
    isEditor: false,
    appmsgid: null,
  });
  const session = fakeSession({ pages: [loginPage] });
  const client = createWechatClient({ session, timeout: 15, interval: 5 });

  await assert.rejects(() => client.ensureLogin(), (err) => {
    assert.ok(err instanceof CliError);
    assert.equal(err.code, 'WECHAT_LOGIN_TIMEOUT');
    return true;
  });
});

test('wechatFingerprint strips query string and fragment from mmbiz.qpic.cn URLs and tracks hasCover/whitespace', () => {
  const base = {
    title: '标题\u200b测试',
    digest: '摘要 文本',
    author: '主线程之外',
    hasCover: true,
    shape: {
      text: '正文 \u200c 内容\ufeff',
      markers: 0,
      headings: ['小节 一'],
      tables: [[['A', 'B']]],
      code: ['const a = 1;'],
      images: [
        { url: 'https://mmbiz.qpic.cn/mmbiz_png/abc123/640?wx_fmt=png&tp=webp#imgIndex=0', loaded: true },
      ],
    },
  };
  const sameDifferentQuery = {
    ...base,
    title: '标题测试',
    digest: '摘要文本',
    shape: {
      ...base.shape,
      text: '正文内容',
      headings: ['小节一'],
      code: ['consta=1;'],
      images: [
        { url: 'https://mmbiz.qpic.cn/mmbiz_png/abc123/640?wx_fmt=jpeg&from=appmsg&wxfrom=5#imgIndex=3', loaded: true },
      ],
    },
  };
  const sameNoQuery = {
    ...base,
    shape: {
      ...base.shape,
      images: [{ url: 'https://mmbiz.qpic.cn/mmbiz_png/abc123/640', loaded: true }],
    },
  };
  const noCover = { ...base, hasCover: false };
  const diffDigest = { ...base, digest: '不同摘要' };
  const diffAuthor = { ...base, author: '其他作者' };
  const diffImage = {
    ...base,
    shape: {
      ...base.shape,
      images: [{ url: 'https://mmbiz.qpic.cn/mmbiz_png/xyz999/640?wx_fmt=png', loaded: true }],
    },
  };

  assert.equal(wechatFingerprint(base), wechatFingerprint(sameDifferentQuery));
  assert.equal(wechatFingerprint(base), wechatFingerprint(sameNoQuery));
  assert.notEqual(wechatFingerprint(base), wechatFingerprint(noCover));
  assert.notEqual(wechatFingerprint(base), wechatFingerprint(diffDigest));
  assert.notEqual(wechatFingerprint(base), wechatFingerprint(diffAuthor));
  assert.notEqual(wechatFingerprint(base), wechatFingerprint(diffImage));
});

test('wechatContentShape normalizes shape/snapshot objects and strips image query strings', () => {
  const projected = wechatContentShape({
    shape: {
      text: '你好 \u200b 世界',
      markers: 1,
      headings: ['标题 1'],
      tables: [[['甲 ', ' 乙']]],
      code: ['let x = 1;'],
      images: [{ url: 'https://mmbiz.qpic.cn/mmbiz_png/img1/640?wx_fmt=png#imgIndex=0', loaded: true }],
    },
  });
  assert.equal(projected.text, '你好世界');
  assert.equal(projected.markers, 1);
  assert.deepEqual(projected.headings, ['标题1']);
  assert.deepEqual(projected.tables, [[['甲', '乙']]]);
  assert.deepEqual(projected.code, ['letx=1;']);
  assert.equal(projected.images[0].url, 'https://mmbiz.qpic.cn/mmbiz_png/img1/640');
});

test('matches requires hasCover, zero leftover markers, exact counts, and mmbiz.qpic.cn host', () => {
  const client = createWechatClient({ session: fakeSession() });
  const expected = {
    title: '微信文章标题',
    digest: '文章摘要内容',
    author: '主线程之外',
    html: BASE_HTML,
    assetCount: 1,
  };
  const validSnapshot = {
    id: APPMSGID,
    title: expected.title,
    digest: expected.digest,
    author: expected.author,
    hasCover: true,
    shape: BASE_SHAPE,
  };

  assert.equal(client.matches(validSnapshot, expected), true);

  // Review Focus #4: missing cover must fail even if body text and images match.
  assert.equal(client.matches({ ...validSnapshot, hasCover: false }, expected), false);

  // Leftover SYNDICATE_ASSET_ marker must fail.
  assert.equal(
    client.matches({ ...validSnapshot, shape: { ...BASE_SHAPE, markers: 1 } }, expected),
    false,
  );
  assert.equal(
    client.matches({ ...validSnapshot, shape: { ...BASE_SHAPE, text: `${BASE_SHAPE.text}SYNDICATE_ASSET_1` } }, expected),
    false,
  );

  // Non-mmbiz.qpic.cn image must fail.
  for (const badUrl of [
    'https://pic1.zhimg.com/v2-abc.png',
    'https://raw.githubusercontent.com/u/r/main/a.png',
    'https://mmbiz.qpic.cn.evil.com/mmbiz_png/abc/640',
    'http://mmbiz.qpic.cn/mmbiz_png/abc/640',
    'blob:https://mp.weixin.qq.com/1234',
  ]) {
    assert.equal(
      client.matches({
        ...validSnapshot,
        shape: { ...BASE_SHAPE, images: [{ url: badUrl, loaded: true }] },
      }, expected),
      false,
      `expected matches() to reject ${badUrl}`,
    );
  }

  // Unloaded image or mismatched count must fail.
  assert.equal(
    client.matches({
      ...validSnapshot,
      shape: { ...BASE_SHAPE, images: [{ url: BASE_SHAPE.images[0].url, loaded: false }] },
    }, expected),
    false,
  );
  assert.equal(
    client.matches({
      ...validSnapshot,
      shape: { ...BASE_SHAPE, images: [] },
    }, expected),
    false,
  );

  // Mismatched metadata/body must fail.
  assert.equal(client.matches({ ...validSnapshot, title: '错误标题' }, expected), false);
  assert.equal(client.matches({ ...validSnapshot, digest: '错误摘要' }, expected), false);
  assert.equal(client.matches({ ...validSnapshot, author: '错误作者' }, expected), false);
  assert.equal(
    client.matches({ ...validSnapshot, shape: { ...BASE_SHAPE, headings: ['不同标题'] } }, expected),
    false,
  );
});

test('listDrafts returns deduplicated numeric draft entries using in-memory token', async () => {
  const listPage = makePage({
    href: `${WECHAT_ORIGIN}/cgi-bin/appmsg?begin=0&count=20&type=77&action=list_card&token=${TOKEN}&lang=zh_CN`,
    pathname: '/cgi-bin/appmsg',
    isEditor: false,
    isDraftList: true,
    appmsgid: null,
    drafts: [
      { id: '100001', title: '草稿一' },
      { id: '100001', title: '草稿一' },
      { id: 'bad-id?token=123', title: '非法' },
      { id: '100002', title: '草稿二' },
    ],
  });
  const session = fakeSession({ pages: [listPage, listPage] });
  const client = createWechatClient({ session, timeout: 500, interval: 0 });

  const drafts = await client.listDrafts();
  assert.deepEqual(drafts, [
    { id: '100001', title: '草稿一' },
    { id: '100002', title: '草稿二' },
  ]);
  const navCall = session.calls.find((c) => c.method === 'navigate');
  assert.ok(navCall?.url.includes(`token=${TOKEN}`));
  assert.ok(navCall?.url.includes('type=77'));
});

test('createDraft returns pure numeric appmsgid and tags pre-create errors', async () => {
  const newEditor = makePage({
    href: `${WECHAT_ORIGIN}/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&isNew=1&type=10&createType=0&token=${TOKEN}&lang=zh_CN`,
    appmsgid: null,
    title: '',
    hasCover: false,
    shape: { ...BASE_SHAPE, text: '', headings: [], tables: [], code: [], images: [] },
  });
  const savedEditor = makePage({ appmsgid: APPMSGID, title: '新建草稿标题' });
  const session = fakeSession({ pages: [newEditor, newEditor, savedEditor] });
  const client = createWechatClient({ session, timeout: 500, interval: 0 });

  const id = await client.createDraft('新建草稿标题');
  assert.equal(id, APPMSGID);
  assert.match(id, /^[1-9]\d*$/);

  const failingSession = fakeSession({
    pages: [makePage({
      href: `${WECHAT_ORIGIN}/`,
      isLogin: true,
      isEditor: false,
      appmsgid: null,
    })],
  });
  const failingClient = createWechatClient({ session: failingSession, timeout: 15, interval: 5 });
  await assert.rejects(() => failingClient.createDraft('标题'), (err) => {
    assert.ok(err instanceof CliError);
    assert.equal(err.code, 'WECHAT_BEFORE_CREATE');
    return true;
  });

  const rateLimitedSession = fakeSession({
    pages: [makePage({ notices: ['操作过于频繁，请稍后再试'] })],
  });
  const rateLimitedClient = createWechatClient({ session: rateLimitedSession, timeout: 500, interval: 0 });
  await assert.rejects(() => rateLimitedClient.createDraft('标题'), (err) => {
    assert.ok(err instanceof CliError);
    assert.equal(err.code, 'WECHAT_RATE_LIMIT');
    return true;
  });
});

test('writeDraft uploads cover, pastes HTML, uploads assets, saves, reopens edit URL, and never leaks token', async () => {
  await withTempFiles(async ({ coverFile, assetFile }) => {
    const initialEditor = makePage({
      hasCover: false,
      saved: true,
      shape: { text: '', markers: 0, links: [], headings: [], tables: [], code: [], images: [] },
    });
    const afterCover = makePage({
      hasCover: true,
      shape: { text: '', markers: 0, links: [], headings: [], tables: [], code: [], images: [] },
    });
    const afterPaste = makePage({
      hasCover: true,
      shape: { ...BASE_SHAPE, markers: 1, images: [] },
    });
    const afterAsset = makePage({
      hasCover: true,
      saved: true,
      shape: BASE_SHAPE,
    });
    const readback = makePage({
      hasCover: true,
      saved: true,
      shape: BASE_SHAPE,
    });

    const pages = [
      initialEditor, // ensureLogin
      initialEditor, // wait editor ready
      afterCover,    // wait cover preview
      afterPaste,    // verify marker ready / after html paste
      afterAsset,    // wait uploaded mmbiz.qpic.cn image
      afterAsset,    // wait saved
      readback,      // reopen edit tab readback
    ];
    const session = fakeSession({ pages });
    const client = createWechatClient({ session, timeout: 500, interval: 0 });

    const snapshot = await client.writeDraft(APPMSGID, {
      title: '微信文章标题',
      digest: '文章摘要内容',
      author: '主线程之外',
      html: BASE_HTML,
      coverFile,
      assets: [
        {
          marker: 'SYNDICATE_ASSET_1',
          filePath: assetFile,
          filename: 'diagram.png',
          mime: 'image/png',
        },
      ],
    });

    // Returned snapshot must be pure and never leak token anywhere.
    assert.equal(snapshot.id, APPMSGID);
    assert.equal(snapshot.hasCover, true);
    assert.equal(snapshot.title, '微信文章标题');
    assert.equal(snapshot.digest, '文章摘要内容');
    assert.equal(snapshot.author, '主线程之外');
    assert.equal(JSON.stringify(snapshot).includes(TOKEN), false);
    assert.equal(JSON.stringify(snapshot).includes('token='), false);
    assert.equal(snapshot.fingerprint, wechatFingerprint(snapshot));

    // Verify cover upload happened via setFileInputFiles.
    const fileCall = session.calls.find((c) => c.method === 'setFileInputFiles');
    assert.ok(fileCall);
    assert.deepEqual(fileCall.files, [coverFile]);

    // Verify HTML paste and image paste both used DataTransfer + ClipboardEvent('paste').
    const expressions = session.calls
      .filter((c) => c.method === 'evaluate')
      .map((c) => c.expression);
    assert.ok(expressions.some((expr) => expr.includes("new DataTransfer()") && expr.includes("setData('text/html'")));
    assert.ok(expressions.some((expr) => expr.includes("transfer.items.add(file)") && expr.includes("ClipboardEvent('paste'")));

    // Verify edit URL was reopened with in-memory token and old tab closed.
    const openCalls = session.calls.filter((c) => c.method === 'openTab');
    const reopenCall = openCalls.find((c) => c.url.includes(`appmsgid=${APPMSGID}`) && c.url.includes(`token=${TOKEN}`));
    assert.ok(reopenCall, 'expected writeDraft to reopen edit URL with in-memory token');
    assert.ok(session.calls.some((c) => c.method === 'closeTab'));
  });
});

test('writeDraft throws if editor readback does not match expected content', async () => {
  const initialEditor = makePage({ hasCover: true, shape: BASE_SHAPE });
  const badReadback = makePage({ hasCover: false, shape: BASE_SHAPE });
  const session = fakeSession({
    pages: [initialEditor, initialEditor, initialEditor, badReadback],
  });
  const client = createWechatClient({ session, timeout: 500, interval: 0 });

  await assert.rejects(
    () => client.writeDraft(APPMSGID, {
      title: '微信文章标题',
      digest: '文章摘要内容',
      author: '主线程之外',
      html: '<section><h2>小节标题</h2><p>正文内容 429 与验证码说明</p><table><tr><th>列A</th></tr><tr><td>值1</td></tr></table><pre><code>const x = 1;</code></pre></section>',
      assets: [],
    }),
    CliError,
  );
});

test('rate-limit and security-check notices throw immediately without retry', async () => {
  const cases = [
    { notices: ['操作过于频繁，请稍后再试'], expectedCode: 'WECHAT_RATE_LIMIT' },
    { notices: ['请先完成安全验证后再继续'], expectedCode: 'WECHAT_SECURITY_CHECK' },
    { notices: ['请输入验证码'], expectedCode: 'WECHAT_SECURITY_CHECK' },
    { notices: [], securityCheck: true, expectedCode: 'WECHAT_SECURITY_CHECK' },
  ];

  for (const tc of cases) {
    const blockedPage = makePage({
      notices: tc.notices,
      securityCheck: Boolean(tc.securityCheck),
    });
    const session = fakeSession({ pages: [blockedPage, makePage()] });
    const client = createWechatClient({ session, timeout: 500, interval: 10 });

    await assert.rejects(
      () => client.ensureLogin(),
      (err) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, tc.expectedCode);
        return true;
      },
    );
    assert.equal(session.pageReads, 1, `expected no retry for ${tc.expectedCode}`);
  }
});

test('article body text containing 429 or 验证码 does not trigger false block', async () => {
  const page = makePage({ notices: [], securityCheck: false });
  const session = fakeSession({ pages: [page, page] });
  const client = createWechatClient({ session, timeout: 500, interval: 0 });

  const snapshot = await client.inspectDraft(APPMSGID);
  assert.ok(snapshot);
  assert.equal(snapshot.id, APPMSGID);
  assert.equal(JSON.stringify(snapshot).includes(TOKEN), false);
});

test('inspectDraft returns null when draft is missing or deleted', async () => {
  const homePage = makePage({
    href: `${WECHAT_ORIGIN}/cgi-bin/home?t=home/index&token=${TOKEN}&lang=zh_CN`,
    isHome: true,
    isEditor: false,
    appmsgid: null,
  });
  const missingPage = makePage({
    isEditor: false,
    missing: true,
    shape: null,
  });
  const session = fakeSession({ pages: [homePage, missingPage] });
  const client = createWechatClient({ session, timeout: 500, interval: 0 });

  assert.equal(await client.inspectDraft(APPMSGID), null);
  await assert.rejects(() => client.inspectDraft(`https://mp.weixin.qq.com/?token=${TOKEN}`), CliError);
});

test('writeDraft does not race async saving transition when first poll after save reports !saving', async () => {
  const html = '<section><h2>小节标题</h2><p>正文内容 429 与验证码说明</p><table><tr><th>列A</th></tr><tr><td>值1</td></tr></table><pre><code>const x = 1;</code></pre></section>';
  const shapeNoImg = { ...BASE_SHAPE, images: [] };
  const initialEditor = makePage({ hasCover: true, saved: true, saving: false, shape: shapeNoImg });
  const poll1NotSavingYet = makePage({ hasCover: true, saved: true, saving: false, saveConfirmed: false, shape: shapeNoImg });
  const poll2AsyncSaving = makePage({ hasCover: true, saved: false, saving: true, saveConfirmed: false, shape: shapeNoImg });
  const poll3SaveDone = makePage({ hasCover: true, saved: true, saving: false, saveConfirmed: false, shape: shapeNoImg });
  const readback = makePage({ hasCover: true, saved: true, saving: false, shape: shapeNoImg });

  const pages = [
    initialEditor,     // 1: ensureLogin
    initialEditor,     // 2: wait editor ready
    poll1NotSavingYet, // 3: save poll 1 (must NOT complete here)
    poll2AsyncSaving,  // 4: save poll 2 (flips saving=true asynchronously)
    poll3SaveDone,     // 5: save poll 3 (saving transitioned true -> false)
    readback,          // 6: reopen edit tab readback
  ];

  let readsBeforeReopen = null;
  const session = fakeSession({
    pages,
    onOpenTab: (url) => {
      if (url.includes(`appmsgid=${APPMSGID}`)) {
        readsBeforeReopen = session.pageReads;
      }
    },
  });
  const client = createWechatClient({ session, timeout: 500, interval: 0 });

  const snapshot = await client.writeDraft(APPMSGID, {
    title: '微信文章标题',
    digest: '文章摘要内容',
    author: '主线程之外',
    html,
    assets: [],
  });

  assert.equal(snapshot.id, APPMSGID);
  assert.equal(readsBeforeReopen, 5, 'expected writeDraft to wait past poll 1 and poll 2 (saving=true) before reopening readback tab');
  assert.equal(session.pageReads, 6);
});

test('writeDraft waits for pre-existing mmbiz.qpic.cn count + 1 when pasted asset starts as blob:', async () => {
  await withTempFiles(async ({ assetFile }) => {
    const existingImg = {
      url: 'https://mmbiz.qpic.cn/mmbiz_png/existing001/640?wx_fmt=png',
      loaded: true,
      width: 600,
      height: 400,
    };
    const blobImg = {
      url: 'blob:https://mp.weixin.qq.com/pending-upload-1',
      loaded: true,
      width: 800,
      height: 600,
    };
    const secondImg = {
      url: 'https://mmbiz.qpic.cn/mmbiz_png/uploaded002/640?wx_fmt=png',
      loaded: true,
      width: 800,
      height: 600,
    };

    const htmlWithExisting = '<section><h2>小节标题</h2><p>正文内容 429 与验证码说明</p>'
      + '<table><tr><th>列A</th></tr><tr><td>值1</td></tr></table>'
      + '<pre><code>const x = 1;</code></pre>'
      + `<img src="${existingImg.url}" /><p>SYNDICATE_ASSET_1</p></section>`;

    const initialEditor = makePage({
      hasCover: true,
      shape: { text: '', markers: 0, links: [], headings: [], tables: [], code: [], images: [] },
    });
    const afterPaste = makePage({
      hasCover: true,
      shape: { ...BASE_SHAPE, markers: 1, images: [existingImg] },
    });
    const whileBlobUploading = makePage({
      hasCover: true,
      shape: { ...BASE_SHAPE, markers: 0, images: [existingImg, blobImg] },
    });
    const afterSecondUploaded = makePage({
      hasCover: true,
      saved: true,
      saving: false,
      saveConfirmed: true,
      shape: { ...BASE_SHAPE, markers: 0, images: [existingImg, secondImg] },
    });
    const readback = makePage({
      hasCover: true,
      saved: true,
      saving: false,
      shape: { ...BASE_SHAPE, markers: 0, images: [existingImg, secondImg] },
    });

    const pages = [
      initialEditor,       // 1: ensureLogin
      initialEditor,       // 2: wait editor ready
      afterPaste,          // 3: markers ready (beforeCount = 1)
      whileBlobUploading,  // 4: asset poll 1 (blob: only, okCount=1 < 2 -> keep waiting)
      afterSecondUploaded, // 5: asset poll 2 (okCount=2 >= 2 -> complete)
      afterSecondUploaded, // 6: save confirmed
      readback,            // 7: readback tab
    ];

    let readsBeforeSaveClick = null;
    const session = fakeSession({
      pages,
      onEvaluate: (expression, _id, ctx) => {
        if (expression.includes('btn.click()')) {
          readsBeforeSaveClick = ctx.pageReads;
        }
        return undefined;
      },
    });
    const client = createWechatClient({ session, timeout: 500, interval: 0 });

    const snapshot = await client.writeDraft(APPMSGID, {
      title: '微信文章标题',
      digest: '文章摘要内容',
      author: '主线程之外',
      html: htmlWithExisting,
      assets: [
        {
          marker: 'SYNDICATE_ASSET_1',
          filePath: assetFile,
          filename: 'diagram.png',
          mime: 'image/png',
        },
      ],
    });

    assert.equal(readsBeforeSaveClick, 5, 'expected writeDraft to wait past blob: placeholder until 2nd mmbiz.qpic.cn image loaded');
    assert.equal(snapshot.shape.images.length, 2);
  });
});

test('SELECTORS.coverInput and SELECTORS.imageInput contain no unscoped bare file inputs', () => {
  for (const key of ['coverInput', 'imageInput']) {
    const parts = SELECTORS[key].split(',').map((s) => s.trim()).filter(Boolean);
    assert.ok(parts.length > 0, `${key} should have at least one selector`);
    for (const part of parts) {
      assert.doesNotMatch(
        part,
        /^input\b/i,
        `${key} contains unscoped selector: ${part}`,
      );
      assert.ok(
        /\s/.test(part),
        `${key} selector should be scoped to a container: ${part}`,
      );
    }
  }
});

test('transport errors from openTab, navigate, and evaluate redact token= and preserve error.code', async () => {
  const secret = 'SECRET123';

  // openTab failure in ensureLogin
  const openTabFailSession = fakeSession({
    onOpenTab: () => {
      const err = new Error(`Failed to open https://mp.weixin.qq.com/cgi-bin/home?token=${secret}&lang=zh_CN`);
      err.code = 'WECHAT_RATE_LIMIT';
      throw err;
    },
  });
  const openTabFailClient = createWechatClient({ session: openTabFailSession, timeout: 500, interval: 0 });
  await assert.rejects(() => openTabFailClient.ensureLogin(), (err) => {
    assert.ok(err instanceof CliError);
    assert.equal(err.code, 'WECHAT_RATE_LIMIT');
    assert.ok(!err.message.includes(secret), `token leaked: ${err.message}`);
    assert.ok(err.message.includes('token=[REDACTED]'));
    return true;
  });

  // navigate failure in inspectDraft
  const navFailSession = fakeSession({
    pages: [makePage()],
    onNavigate: () => {
      throw new Error(`Navigation failed: https://mp.weixin.qq.com/cgi-bin/appmsg?appmsgid=${APPMSGID}&token=${secret}&lang=zh_CN`);
    },
  });
  const navFailClient = createWechatClient({ session: navFailSession, timeout: 500, interval: 0 });
  await assert.rejects(() => navFailClient.inspectDraft(APPMSGID), (err) => {
    assert.ok(err instanceof CliError);
    assert.ok(!err.message.includes(secret), `token leaked: ${err.message}`);
    assert.ok(err.message.includes('token=[REDACTED]'));
    return true;
  });

  // navigate failure in writeDraft
  const writeNavFailSession = fakeSession({
    pages: [makePage()],
    onNavigate: () => {
      throw new Error(`Navigate boom ?token=${secret}`);
    },
  });
  const writeNavFailClient = createWechatClient({ session: writeNavFailSession, timeout: 500, interval: 0 });
  await assert.rejects(() => writeNavFailClient.writeDraft(APPMSGID, { title: 't', html: '<p>x</p>' }), (err) => {
    assert.ok(err instanceof CliError);
    assert.ok(!err.message.includes(secret), `token leaked: ${err.message}`);
    assert.ok(err.message.includes('token=[REDACTED]'));
    return true;
  });

  // post-save evaluate failure in writeDraft
  const evalFailSession = fakeSession({
    pages: [makePage({ shape: { ...BASE_SHAPE, images: [] } })],
    onEvaluate: (expression) => {
      if (expression.includes('btn.click()')) {
        const err = new Error(`Evaluate failed at ?token=${secret}&x=1`);
        err.code = 'WECHAT_SECURITY_CHECK';
        throw err;
      }
      return undefined;
    },
  });
  const evalFailClient = createWechatClient({ session: evalFailSession, timeout: 500, interval: 0 });
  await assert.rejects(
    () => evalFailClient.writeDraft(APPMSGID, {
      title: '微信文章标题',
      digest: '文章摘要内容',
      author: '主线程之外',
      html: '<section><p>x</p></section>',
      assets: [],
    }),
    (err) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, 'WECHAT_SECURITY_CHECK');
      assert.ok(!err.message.includes(secret), `token leaked: ${err.message}`);
      assert.ok(err.message.includes('token=[REDACTED]'));
      return true;
    },
  );
});

test('writeDraft marker selection skips digit-extended prefix matches like SYNDICATE_ASSET_10', async () => {
  await withTempFiles(async ({ assetFile }) => {
    let selectExpr = '';
    const session = fakeSession({
      pages: [
        makePage({ hasCover: true, shape: { text: '', markers: 0, links: [], headings: [], tables: [], code: [], images: [] } }),
        makePage({ hasCover: true, shape: { text: '', markers: 0, links: [], headings: [], tables: [], code: [], images: [] } }),
        makePage({ hasCover: true, shape: { ...BASE_SHAPE, markers: 1, images: [] } }),
        makePage({ hasCover: true, shape: BASE_SHAPE }),
        makePage({ hasCover: true, shape: BASE_SHAPE }),
        makePage({ hasCover: true, shape: BASE_SHAPE }),
      ],
      onEvaluate: (expression) => {
        if (expression.includes('createTreeWalker')) {
          selectExpr = expression;
        }
        return undefined;
      },
    });
    const client = createWechatClient({ session, timeout: 500, interval: 0 });
    await client.writeDraft(APPMSGID, {
      title: '微信文章标题',
      digest: '文章摘要内容',
      author: '主线程之外',
      html: BASE_HTML,
      assets: [{ marker: 'SYNDICATE_ASSET_1', filePath: assetFile, filename: 'diagram.png', mime: 'image/png' }],
    });

    assert.ok(selectExpr, 'expected select marker expression to be evaluated');

    const runSelect = (text) => {
      let selected = '';
      let visited = false;
      const node = { textContent: text };
      const editor = { focus() {}, dispatchEvent: () => true };
      const fn = new Function(
        'document', 'NodeFilter', 'getSelection', 'DataTransfer', 'File', 'ClipboardEvent', 'atob', 'Uint8Array',
        `return ${selectExpr}`,
      );
      return {
        ok: fn(
          {
            querySelector: () => editor,
            createTreeWalker: () => ({
              nextNode: () => {
                if (visited) return null;
                visited = true;
                return node;
              },
            }),
            createRange: () => ({
              start: 0,
              end: 0,
              setStart(_n, i) { this.start = i; },
              setEnd(_n, i) { this.end = i; },
            }),
            execCommand: () => true,
          },
          { SHOW_TEXT: 4 },
          () => ({
            removeAllRanges() { selected = ''; },
            addRange(r) { selected = text.slice(r.start, r.end); },
            toString() { return selected; },
          }),
          class { constructor() { this.items = { add() {} }; } },
          class { constructor() {} },
          class { constructor() { this.defaultPrevented = true; } },
          () => 'a',
          Uint8Array,
        ),
        selected,
      };
    };

    assert.equal(runSelect('SYNDICATE_ASSET_10').ok, false);
    assert.deepEqual(runSelect('SYNDICATE_ASSET_10 and SYNDICATE_ASSET_1'), {
      ok: true,
      selected: 'SYNDICATE_ASSET_1',
    });
    assert.deepEqual(runSelect('SYNDICATE_ASSET_1。'), {
      ok: true,
      selected: 'SYNDICATE_ASSET_1',
    });
  });
});

test('SELECTORS.editor excludes #js_editor ProseMirror fallback and buildEditUrl uses type=77', () => {
  assert.doesNotMatch(SELECTORS.editor, /#js_editor\s+\.ProseMirror/);
  assert.doesNotMatch(SELECTORS.editor, /#js_editor\s+\[contenteditable="true"\]/);
  assert.equal(new URL(buildEditUrl(TOKEN, APPMSGID)).searchParams.get('type'), '77');
  assert.equal(new URL(buildEditUrl(TOKEN)).searchParams.get('type'), '77');
});

test('ensureLogin reuses existing mp.weixin.qq.com tab via listTabs without opening a new tab', async () => {
  const session = fakeSession({
    pages: [makePage({ isHome: true, isEditor: false })],
  });
  session.tabs.set('existing-wx', { url: `${WECHAT_ORIGIN}/cgi-bin/home?t=home/index` });
  session.listTabs = async () => [{ id: 'existing-wx', url: `${WECHAT_ORIGIN}/cgi-bin/home?t=home/index` }];

  const client = createWechatClient({ session, timeout: 1_000, interval: 0 });
  const token = await client.ensureLogin();

  assert.equal(token, TOKEN);
  assert.equal(session.calls.some((c) => c.method === 'openTab'), false);
  assert.equal(session.calls.some((c) => c.method === 'selectTab' && c.id === 'existing-wx'), true);
});

test('writeDraft fails fast when WeChat shows 内容结构检测 modal', async () => {
  const session = fakeSession({
    pages: [
      makePage({ isHome: true, isEditor: false }),
      makePage({
        isEditor: true,
        notices: ['内容结构检测\n第 2 段 行高异常'],
      }),
    ],
  });
  const client = createWechatClient({ session, timeout: 1_000, interval: 0 });
  await assert.rejects(
    () => client.writeDraft(APPMSGID, { title: 't', html: '<p>hi</p>' }),
    (err) => err instanceof CliError && err.code === 'WECHAT_CONTENT_STRUCTURE_WARNING',
  );
});
