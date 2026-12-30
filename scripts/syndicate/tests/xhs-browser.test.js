import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { CliError } from '../src/args.js';
import {
  XHS_EDIT_SUCCESS_PATH,
  XHS_INDEXED_DB_NAME,
  XHS_NOTE_MANAGER_PATH,
  XHS_PUBLISH_SUCCESS_PATH,
  XHS_PUBLISH_URL,
  XHS_UPLOADING_HINT,
  XHS_UPLOAD_TIMEOUT_HINT,
  buildReadStateExpr,
  buildResolveCoverInputSelectorExpr,
  buildSyncKeepStyleExpr,
  buildSyncTitleExpr,
  createXhsClient,
  isXhsPublishSuccess,
} from '../src/xhs-browser.js';

const EXISTING_UUID = '11111111-1111-4111-8111-111111111111';
const NEW_UUID = '429b31bc-1b9b-42b7-acb1-a189dfe92841';
const EXISTING_KEY = `html-article:acct-secret-id:${EXISTING_UUID}`;
const NEW_KEY = `html-article:acct-secret-id:${NEW_UUID}`;

const BASE_BUNDLE = {
  wechatUrl: 'https://mp.weixin.qq.com/s/AbCdEfGhIjKlMnOp',
  title: '小红书长文自定义标题',
  coverFile: '/tmp/xhs-preview/cover.png',
  keepStyle: true,
  font: 'source-han-serif-v1',
  theme: 'dark-blue',
};

function makeState(overrides = {}) {
  return {
    origin: 'https://creator.xiaohongshu.com',
    pathname: '/publish/publish',
    href: XHS_PUBLISH_URL,
    isLogin: false,
    riskText: '',
    hasEditor: false,
    hasUrlInput: false,
    hasImportButton: true,
    formatting: false,
    title: '公众号原标题',
    images: [],
    wordCount: 0,
    autoSaved: false,
    ...overrides,
  };
}

function createFakeSession({ evaluateHandler, setFileInputFilesHandler } = {}) {
  const calls = [];
  const tabs = new Set();
  let seq = 0;

  const session = {
    calls,
    async openTab(url) {
      const id = `tab-${++seq}`;
      tabs.add(id);
      calls.push({ op: 'openTab', url, tabId: id });
      return id;
    },
    async navigate(url, tabId) {
      calls.push({ op: 'navigate', url, tabId });
    },
    async evaluate(expression, tabId) {
      calls.push({ op: 'evaluate', expression, tabId });
      if (evaluateHandler) return evaluateHandler(expression, tabId, calls);
      return null;
    },
    async setFileInputFiles(selector, files, tabId) {
      calls.push({ op: 'setFileInputFiles', selector, files, tabId });
      if (setFileInputFilesHandler) return setFileInputFilesHandler(selector, files, tabId);
    },
    async bringToFront(tabId) {
      calls.push({ op: 'bringToFront', tabId });
    },
    async close() {
      calls.push({ op: 'close' });
    },
  };
  return session;
}

function makeCheckboxDom(initialChecked) {
  let clicks = 0;
  const checkbox = {
    type: 'checkbox',
    checked: initialChecked,
    click() {
      clicks += 1;
      this.checked = !this.checked;
    },
    closest() {
      return label;
    },
  };
  const label = {
    textContent: '保留原样式',
    innerText: '保留原样式',
    querySelector(sel) {
      if (sel.includes('checkbox')) return checkbox;
      return null;
    },
    getClientRects() {
      return [{ width: 100, height: 24 }];
    },
  };
  const document = {
    querySelectorAll(sel) {
      if (sel === 'label' || sel.includes('label')) return [label];
      if (sel.includes('checkbox')) return [checkbox];
      return [];
    },
  };
  return {
    checkbox,
    document,
    getClicks: () => clicks,
  };
}

function makeTitleDom(initialValue) {
  const events = [];
  let setterCalls = 0;
  function HTMLInputElement() {}
  HTMLInputElement.prototype = {};
  Object.defineProperty(HTMLInputElement.prototype, 'value', {
    get() { return this._val; },
    set(v) {
      setterCalls += 1;
      this._val = v;
    },
    configurable: true,
  });
  const input = Object.create(HTMLInputElement.prototype);
  input.tagName = 'INPUT';
  input._val = initialValue;
  input.dispatchEvent = (ev) => {
    events.push(ev.type);
  };
  function Event(type, opts) {
    this.type = type;
    this.bubbles = Boolean(opts?.bubbles);
  }
  const document = {
    querySelector(sel) {
      if (sel === '[placeholder=输入标题]') return input;
      return null;
    },
  };
  return {
    input,
    events,
    getSetterCalls: () => setterCalls,
    context: { document, HTMLInputElement, HTMLTextAreaElement: HTMLInputElement, Event },
  };
}

test('constants match verified Xiaohongshu creator URL and IndexedDB name', () => {
  assert.equal(
    XHS_PUBLISH_URL,
    'https://creator.xiaohongshu.com/publish/publish?source=official&from=tab_switch',
  );
  assert.equal(XHS_INDEXED_DB_NAME, 'new-article-drafts');
});

test('checkbox sync expression only clicks 保留原样式 when checked state differs', () => {
  const cases = [
    { initial: false, desired: true, expectClicks: 1, expectAfter: true },
    { initial: true, desired: true, expectClicks: 0, expectAfter: true },
    { initial: true, desired: false, expectClicks: 1, expectAfter: false },
    { initial: false, desired: false, expectClicks: 0, expectAfter: false },
  ];

  for (const c of cases) {
    const dom = makeCheckboxDom(c.initial);
    const result = vm.runInNewContext(buildSyncKeepStyleExpr(c.desired), { document: dom.document });
    assert.equal(result.found, true, `case ${JSON.stringify(c)}`);
    assert.equal(result.before, c.initial, `case ${JSON.stringify(c)}`);
    assert.equal(result.after, c.expectAfter, `case ${JSON.stringify(c)}`);
    assert.equal(result.clicked, c.expectClicks === 1, `case ${JSON.stringify(c)}`);
    assert.equal(dom.getClicks(), c.expectClicks, `case ${JSON.stringify(c)}`);
    assert.equal(dom.checkbox.checked, c.expectAfter, `case ${JSON.stringify(c)}`);
  }
});

test('title override expression updates value and dispatches input/change only when different', () => {
  const diffDom = makeTitleDom('公众号原标题');
  const diffResult = vm.runInNewContext(buildSyncTitleExpr('自定义标题'), diffDom.context);
  assert.deepEqual({ ...diffResult }, {
    found: true,
    before: '公众号原标题',
    after: '自定义标题',
    updated: true,
  });
  assert.equal(diffDom.input.value, '自定义标题');
  assert.equal(diffDom.getSetterCalls(), 1);
  assert.deepEqual(diffDom.events, ['input', 'change']);

  const sameDom = makeTitleDom('自定义标题');
  const sameResult = vm.runInNewContext(buildSyncTitleExpr('自定义标题'), sameDom.context);
  assert.deepEqual({ ...sameResult }, {
    found: true,
    before: '自定义标题',
    after: '自定义标题',
    updated: false,
  });
  assert.equal(sameDom.getSetterCalls(), 0);
  assert.deepEqual(sameDom.events, []);
});

test('cover input selector builder prefers 自定义封面 container input and falls back otherwise', () => {
  const attrs = new WeakMap();
  const makeInput = (id) => ({
    id,
    setAttribute(k, v) {
      const m = attrs.get(this) ?? new Map();
      m.set(k, v);
      attrs.set(this, m);
    },
    getAttribute(k) {
      return attrs.get(this)?.get(k) ?? null;
    },
    removeAttribute(k) {
      attrs.get(this)?.delete(k);
    },
  });

  const scopedInput = makeInput('scoped');
  const fallbackInput = makeInput('fallback');
  const container = {
    textContent: '自定义封面 上传图片',
    innerText: '自定义封面 上传图片',
    querySelector(sel) {
      if (sel.includes('input[type="file"]')) return scopedInput;
      return null;
    },
    getClientRects() { return [{ width: 200, height: 100 }]; },
  };
  const scopedDoc = {
    querySelectorAll(sel) {
      if (sel.includes('data-syndicate-xhs-cover-input')) return [];
      if (sel.includes('input[type="file"]')) return [fallbackInput, scopedInput];
      return [container];
    },
    querySelector(sel) {
      if (sel.includes('input[type="file"]')) return fallbackInput;
      return null;
    },
  };
  const scopedSel = vm.runInNewContext(buildResolveCoverInputSelectorExpr(), { document: scopedDoc });
  assert.equal(scopedSel, 'input[data-syndicate-xhs-cover-input="1"]');
  assert.equal(scopedInput.getAttribute('data-syndicate-xhs-cover-input'), '1');
  assert.equal(fallbackInput.getAttribute('data-syndicate-xhs-cover-input'), null);

  const fallbackDoc = {
    querySelectorAll() { return []; },
    querySelector(sel) {
      if (sel === 'input[type="file"][accept*="image/png"]') return fallbackInput;
      return null;
    },
  };
  const fallbackSel = vm.runInNewContext(buildResolveCoverInputSelectorExpr(), { document: fallbackDoc });
  assert.equal(fallbackSel, 'input[type="file"][accept*="image/png"]');
});

test('read state expression ignores risk keywords inside article editor body', () => {
  const editor = {
    innerText: '文章正文解释了验证码和 429 操作频繁的排查过程',
    textContent: '文章正文解释了验证码和 429 操作频繁的排查过程',
    querySelectorAll() { return []; },
  };
  const dialogContainingEditor = {
    innerText: editor.innerText,
    textContent: editor.textContent,
    contains(node) { return node === editor; },
    getClientRects() { return [{ width: 500, height: 400 }]; },
  };
  const doc = {
    body: { innerText: `自动保存于 10:00\n${editor.innerText}` },
    querySelector(sel) {
      if (sel === '[role=textbox][aria-label=长文正文]') return editor;
      if (sel === '[placeholder=输入标题]') return { value: '测试标题' };
      if (sel === '[placeholder="在输入框内粘贴链接"]') return null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('[role="dialog"]')) return [dialogContainingEditor];
      return [];
    },
  };
  const location = {
    origin: 'https://creator.xiaohongshu.com',
    pathname: '/publish/publish',
    href: XHS_PUBLISH_URL,
  };
  const state = vm.runInNewContext(buildReadStateExpr(), { document: doc, location });
  assert.equal(state.riskText, '');
  assert.equal(state.hasEditor, true);
  assert.equal(state.autoSaved, true);
  assert.equal(state.isLogin, false);
});

test('ensureLoggedIn polls on login redirect, brings window to front once, and throws XHS_LOGIN_REQUIRED on timeout', async () => {
  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) {
        return makeState({
          origin: 'https://creator.xiaohongshu.com',
          pathname: '/login',
          href: 'https://creator.xiaohongshu.com/login?redirect=/publish',
          isLogin: true,
        });
      }
      throw new Error(`unexpected evaluate: ${expr.slice(0, 60)}`);
    },
  });

  let loginPrompts = 0;
  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => session,
    timeout: 200,
    loginTimeout: 40,
    pollIntervalMs: 10,
    sleep: async () => {},
    onLoginRequired: () => { loginPrompts += 1; },
  });

  await assert.rejects(
    () => client.ensureLoggedIn(),
    (err) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, 'XHS_LOGIN_REQUIRED');
      assert.match(err.message, /登录/);
      return true;
    },
  );
  assert.equal(loginPrompts, 1);
  assert.equal(session.calls.filter((c) => c.op === 'bringToFront').length, 1);
  assert.equal(session.calls.some((c) => c.op === 'evaluate' && c.expression.includes('一键排版')), false);
  await client.close();
});

test('ensureLoggedIn succeeds after polling until QR login completes', async () => {
  let reads = 0;
  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) {
        reads += 1;
        return reads < 3
          ? makeState({ pathname: '/login', isLogin: true })
          : makeState({ pathname: '/publish/publish', isLogin: false });
      }
      throw new Error(`unexpected evaluate: ${expr.slice(0, 60)}`);
    },
  });

  let loginPrompts = 0;
  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => session,
    loginTimeout: 5_000,
    pollIntervalMs: 10,
    sleep: async () => {},
    onLoginRequired: () => { loginPrompts += 1; },
  });

  const state = await client.ensureLoggedIn();
  assert.equal(state.isLogin, false);
  assert.equal(reads, 3);
  assert.equal(loginPrompts, 1);
  assert.equal(session.calls.filter((c) => c.op === 'bringToFront').length, 1);
  await client.close();
});

test('ensureLoggedIn aborts immediately with XHS_RISK_CONTROL if risk fires during login polling', async () => {
  let reads = 0;
  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) {
        reads += 1;
        return reads === 1
          ? makeState({ pathname: '/login', isLogin: true })
          : makeState({ riskText: '请完成人机验证' });
      }
      throw new Error(`unexpected evaluate: ${expr.slice(0, 60)}`);
    },
  });

  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => session,
    loginTimeout: 60_000,
    pollIntervalMs: 10,
    sleep: async () => {},
  });

  await assert.rejects(
    () => client.ensureLoggedIn(),
    (err) => err instanceof CliError && err.code === 'XHS_RISK_CONTROL',
  );
  assert.equal(reads, 2);
  await client.close();
});

test('ensureLoggedIn throws cleanly on risk-control banner without clicking 一键排版', async () => {
  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) {
        return makeState({ riskText: '检测到操作频繁，请完成验证码验证' });
      }
      throw new Error(`unexpected evaluate: ${expr.slice(0, 60)}`);
    },
  });

  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => session,
    timeout: 200,
    pollIntervalMs: 10,
    sleep: async () => {},
  });

  await assert.rejects(
    () => client.ensureLoggedIn(),
    (err) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, 'XHS_RISK_CONTROL');
      assert.match(err.message, /验证码|操作频繁/);
      return true;
    },
  );
  assert.equal(session.calls.some((c) => c.op === 'evaluate' && c.expression.includes('一键排版')), false);
  await client.close();
});

test('importArticle executes full sequence, skips theme when keepStyle=true, and returns extracted UUID', async () => {
  const events = [];
  let saved = false;
  let editorReady = false;
  let urlFilled = false;
  let stateReadAfterFormat = 0;

  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) {
        if (editorReady) {
          stateReadAfterFormat += 1;
          return makeState({
            hasEditor: true,
            title: '公众号原标题',
            images: [{ complete: true, naturalWidth: 1080 }, { complete: true, naturalWidth: 800 }],
            wordCount: 1234,
            autoSaved: stateReadAfterFormat >= 2,
          });
        }
        return makeState({
          hasEditor: false,
          hasUrlInput: events.includes('click:导入文章') && !urlFilled,
          hasImportButton: events.includes('click:写长文'),
        });
      }
      if (expr.includes('__XHS_LIST_DRAFT_KEYS__')) {
        events.push(saved ? 'keys:after' : 'keys:before');
        return saved ? [EXISTING_KEY, NEW_KEY] : [EXISTING_KEY];
      }
      if (expr.includes('__XHS_CLICK_TEXT__')) {
        for (const label of ['写长文', '导入文章', '添加封面', '暂存离开']) {
          if (expr.includes(JSON.stringify(label))) {
            events.push(`click:${label}`);
            if (label === '暂存离开') saved = true;
            return true;
          }
        }
        return false;
      }
      if (expr.includes('__XHS_FILL_URL__')) {
        assert.ok(expr.includes(BASE_BUNDLE.wechatUrl));
        events.push('fill:url');
        urlFilled = true;
        return true;
      }
      if (expr.includes('__XHS_SYNC_KEEP_STYLE__')) {
        events.push('sync:keepStyle');
        return { found: true, before: false, after: true, clicked: true };
      }
      if (expr.includes('__XHS_CLICK_FORMAT__')) {
        events.push('click:一键排版');
        editorReady = true;
        return true;
      }
      if (expr.includes('__XHS_SYNC_TITLE__')) {
        events.push('sync:title');
        return { found: true, before: '公众号原标题', after: BASE_BUNDLE.title, updated: true };
      }
      if (expr.includes('__XHS_CLICK_ARIA__')) {
        if (expr.includes(`字体-${BASE_BUNDLE.font}`)) {
          events.push(`click:字体-${BASE_BUNDLE.font}`);
          return true;
        }
        if (expr.includes('配色-')) {
          events.push('click:theme-UNEXPECTED');
          return true;
        }
        return false;
      }
      if (expr.includes('__XHS_RESOLVE_COVER_INPUT__')) {
        events.push('resolve:coverInput');
        return 'input[data-syndicate-xhs-cover-input="1"]';
      }
      if (expr.includes('__XHS_CONFIRM_COVER_CROP__')) {
        events.push('confirm:coverCrop');
        return { clicked: true };
      }
      if (expr.includes('__XHS_PATCH_ALIGN_LEFT__')) {
        events.push('patch:alignLeft');
        return { replaced: 2 };
      }
      throw new Error(`unexpected evaluate: ${expr.slice(0, 80)}`);
    },
    setFileInputFilesHandler(selector, files) {
      events.push(`upload:${selector}:${files.join(',')}`);
    },
  });

  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async (opts) => {
      assert.equal(opts.profileDir, '/tmp/xhs-profile');
      assert.equal(opts.headless, false);
      return session;
    },
    timeout: 500,
    pollIntervalMs: 10,
    sleep: async () => {},
  });

  const result = await client.importArticle({ ...BASE_BUNDLE, keepStyle: true });
  assert.deepEqual(result, {
    draftId: NEW_UUID,
    title: BASE_BUNDLE.title,
    imageCount: 2,
    wordCount: 1234,
  });

  assert.deepEqual(events, [
    'keys:before',
    'click:写长文',
    'click:导入文章',
    'fill:url',
    'sync:keepStyle',
    'click:一键排版',
    'sync:title',
    `click:字体-${BASE_BUNDLE.font}`,
    'click:添加封面',
    'resolve:coverInput',
    `upload:input[data-syndicate-xhs-cover-input="1"]:${BASE_BUNDLE.coverFile}`,
    'confirm:coverCrop',
    'click:暂存离开',
    'keys:after',
    'patch:alignLeft',
  ]);
  await client.close();
});

test('importArticle clicks theme button when keepStyle is false', async () => {
  const events = [];
  let saved = false;
  let editorReady = false;

  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) {
        return makeState({
          hasEditor: editorReady,
          hasUrlInput: events.includes('click:导入文章'),
          hasImportButton: events.includes('click:写长文'),
          title: BASE_BUNDLE.title,
          images: [],
          wordCount: 500,
          autoSaved: editorReady,
        });
      }
      if (expr.includes('__XHS_LIST_DRAFT_KEYS__')) return saved ? [EXISTING_KEY, NEW_KEY] : [EXISTING_KEY];
      if (expr.includes('__XHS_CLICK_TEXT__')) {
        for (const label of ['写长文', '导入文章', '添加封面', '暂存离开']) {
          if (expr.includes(JSON.stringify(label))) {
            events.push(`click:${label}`);
            if (label === '暂存离开') saved = true;
            return true;
          }
        }
      }
      if (expr.includes('__XHS_FILL_URL__')) return true;
      if (expr.includes('__XHS_SYNC_KEEP_STYLE__')) {
        assert.ok(expr.includes('false'));
        return { found: true, before: true, after: false, clicked: true };
      }
      if (expr.includes('__XHS_CLICK_FORMAT__')) {
        editorReady = true;
        return true;
      }
      if (expr.includes('__XHS_SYNC_TITLE__')) {
        return { found: true, before: BASE_BUNDLE.title, after: BASE_BUNDLE.title, updated: false };
      }
      if (expr.includes('__XHS_CLICK_ARIA__')) {
        if (expr.includes(`字体-${BASE_BUNDLE.font}`)) {
          events.push(`click:字体-${BASE_BUNDLE.font}`);
          return true;
        }
        if (expr.includes(`配色-${BASE_BUNDLE.theme}`)) {
          events.push(`click:配色-${BASE_BUNDLE.theme}`);
          return true;
        }
      }
      if (expr.includes('__XHS_RESOLVE_COVER_INPUT__')) return 'input[type="file"][accept*="image/png"]';
      return false;
    },
  });

  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => session,
    timeout: 300,
    pollIntervalMs: 10,
    sleep: async () => {},
  });

  const res = await client.importArticle({ ...BASE_BUNDLE, keepStyle: false });
  assert.equal(res.draftId, NEW_UUID);
  assert.ok(events.includes(`click:字体-${BASE_BUNDLE.font}`));
  assert.ok(events.includes(`click:配色-${BASE_BUNDLE.theme}`));
  await client.close();
});

test('importArticle clicks 一键排版 exactly once and never retries on editor timeout', async () => {
  let formatClicks = 0;

  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) {
        return makeState({
          hasEditor: false,
          hasUrlInput: true,
          hasImportButton: true,
          formatting: formatClicks > 0,
        });
      }
      if (expr.includes('__XHS_LIST_DRAFT_KEYS__')) return [EXISTING_KEY];
      if (expr.includes('__XHS_CLICK_TEXT__')) return true;
      if (expr.includes('__XHS_FILL_URL__')) return true;
      if (expr.includes('__XHS_SYNC_KEEP_STYLE__')) {
        return { found: true, before: true, after: true, clicked: false };
      }
      if (expr.includes('__XHS_CLICK_FORMAT__')) {
        formatClicks += 1;
        return true;
      }
      return false;
    },
  });

  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => session,
    timeout: 80,
    pollIntervalMs: 10,
    sleep: async () => {},
  });

  await assert.rejects(
    () => client.importArticle(BASE_BUNDLE),
    (err) => {
      assert.ok(err instanceof CliError);
      assert.match(err.message, /长文正文|超时/);
      return true;
    },
  );
  assert.equal(formatClicks, 1);
  await client.close();
});

test('importArticle throws before clicking 暂存离开 when body image remains broken after timeout', async () => {
  const clicked = [];
  let editorReady = false;

  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) {
        return makeState({
          hasEditor: editorReady,
          hasUrlInput: true,
          hasImportButton: true,
          title: BASE_BUNDLE.title,
          images: [
            { complete: true, naturalWidth: 800 },
            { complete: false, naturalWidth: 0 },
          ],
          wordCount: 300,
          autoSaved: true,
        });
      }
      if (expr.includes('__XHS_LIST_DRAFT_KEYS__')) return [EXISTING_KEY];
      if (expr.includes('__XHS_CLICK_TEXT__')) {
        for (const label of ['写长文', '导入文章', '添加封面', '暂存离开']) {
          if (expr.includes(JSON.stringify(label))) {
            clicked.push(label);
            return true;
          }
        }
      }
      if (expr.includes('__XHS_FILL_URL__')) return true;
      if (expr.includes('__XHS_SYNC_KEEP_STYLE__')) {
        return { found: true, before: true, after: true, clicked: false };
      }
      if (expr.includes('__XHS_CLICK_FORMAT__')) {
        editorReady = true;
        return true;
      }
      if (expr.includes('__XHS_SYNC_TITLE__')) {
        return { found: true, before: BASE_BUNDLE.title, after: BASE_BUNDLE.title, updated: false };
      }
      if (expr.includes('__XHS_CLICK_ARIA__')) return true;
      if (expr.includes('__XHS_RESOLVE_COVER_INPUT__')) return 'input[type="file"][accept*="image/png"]';
      return false;
    },
  });

  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => session,
    timeout: 80,
    pollIntervalMs: 10,
    sleep: async () => {},
  });

  await assert.rejects(
    () => client.importArticle(BASE_BUNDLE),
    (err) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.code, 'XHS_BROKEN_IMAGE');
      assert.match(err.message, /图片/);
      return true;
    },
  );
  assert.equal(clicked.includes('暂存离开'), false);
  await client.close();
});

test('inspectDraft queries new-article-drafts for matching UUID suffix and returns record or null', async () => {
  let inspectResp = { uuid: NEW_UUID, updatedAt: '2026-12-29T10:00:00Z' };
  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) return makeState();
      if (expr.includes('__XHS_INSPECT_DRAFT__')) {
        assert.ok(expr.includes(XHS_INDEXED_DB_NAME));
        assert.ok(expr.includes(NEW_UUID));
        return inspectResp;
      }
      throw new Error(`unexpected evaluate: ${expr.slice(0, 60)}`);
    },
  });

  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => session,
    timeout: 200,
    pollIntervalMs: 10,
    sleep: async () => {},
  });

  assert.deepEqual(await client.inspectDraft(NEW_UUID), {
    uuid: NEW_UUID,
    updatedAt: '2026-12-29T10:00:00Z',
  });

  inspectResp = null;
  assert.equal(await client.inspectDraft(NEW_UUID), null);

  await assert.rejects(() => client.inspectDraft('not-a-uuid'), CliError);
  await client.close();
});

test('importArticle polls until 自定义封面 scoped input mounts instead of prematurely falling back', async () => {
  let resolveCalls = 0;
  let uploadedSelector = null;
  let saved = false;
  let editorReady = false;

  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) {
        return makeState({
          hasEditor: editorReady,
          hasUrlInput: true,
          hasImportButton: true,
          title: BASE_BUNDLE.title,
          images: [],
          wordCount: 100,
          autoSaved: editorReady,
        });
      }
      if (expr.includes('__XHS_LIST_DRAFT_KEYS__')) return saved ? [EXISTING_KEY, NEW_KEY] : [EXISTING_KEY];
      if (expr.includes('__XHS_CLICK_TEXT__')) {
        if (expr.includes(JSON.stringify('暂存离开'))) saved = true;
        return true;
      }
      if (expr.includes('__XHS_FILL_URL__')) return true;
      if (expr.includes('__XHS_SYNC_KEEP_STYLE__')) {
        return { found: true, before: true, after: true, clicked: false };
      }
      if (expr.includes('__XHS_CLICK_FORMAT__')) {
        editorReady = true;
        return true;
      }
      if (expr.includes('__XHS_SYNC_TITLE__')) {
        return { found: true, before: BASE_BUNDLE.title, after: BASE_BUNDLE.title, updated: false };
      }
      if (expr.includes('__XHS_CLICK_ARIA__')) return true;
      if (expr.includes('__XHS_RESOLVE_COVER_INPUT__')) {
        resolveCalls += 1;
        return resolveCalls < 3
          ? 'input[type="file"][accept*="image/png"]'
          : 'input[data-syndicate-xhs-cover-input="1"]';
      }
      return false;
    },
    setFileInputFilesHandler(selector) {
      uploadedSelector = selector;
    },
  });

  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => session,
    timeout: 500,
    pollIntervalMs: 10,
    sleep: async () => {},
  });

  const res = await client.importArticle(BASE_BUNDLE);
  assert.equal(res.draftId, NEW_UUID);
  assert.equal(resolveCalls, 3);
  assert.equal(uploadedSelector, 'input[data-syndicate-xhs-cover-input="1"]');
  await client.close();
});

test('importArticle throws when cover file input never mounts after clicking 添加封面', async () => {
  let uploadCalled = false;
  let editorReady = false;

  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) {
        return makeState({
          hasEditor: editorReady,
          hasUrlInput: true,
          hasImportButton: true,
          title: BASE_BUNDLE.title,
          images: [],
          wordCount: 100,
          autoSaved: editorReady,
        });
      }
      if (expr.includes('__XHS_LIST_DRAFT_KEYS__')) return [EXISTING_KEY];
      if (expr.includes('__XHS_CLICK_TEXT__')) return true;
      if (expr.includes('__XHS_FILL_URL__')) return true;
      if (expr.includes('__XHS_SYNC_KEEP_STYLE__')) {
        return { found: true, before: true, after: true, clicked: false };
      }
      if (expr.includes('__XHS_CLICK_FORMAT__')) {
        editorReady = true;
        return true;
      }
      if (expr.includes('__XHS_SYNC_TITLE__')) {
        return { found: true, before: BASE_BUNDLE.title, after: BASE_BUNDLE.title, updated: false };
      }
      if (expr.includes('__XHS_CLICK_ARIA__')) return true;
      if (expr.includes('__XHS_RESOLVE_COVER_INPUT__')) return null;
      return false;
    },
    setFileInputFilesHandler() {
      uploadCalled = true;
    },
  });

  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => session,
    timeout: 60,
    pollIntervalMs: 10,
    sleep: async () => {},
  });

  await assert.rejects(
    () => client.importArticle(BASE_BUNDLE),
    (err) => {
      assert.ok(err instanceof CliError);
      assert.match(err.message, /封面上传控件/);
      return true;
    },
  );
  assert.equal(uploadCalled, false);
  await client.close();
});

test('importArticle throws when title input is missing or value does not match after sync', async () => {
  const cases = [
    {
      name: 'missing title input',
      titleResult: { found: false, before: null, after: null, updated: false },
      pattern: /输入标题/,
    },
    {
      name: 'truncated or rejected title value',
      titleResult: { found: true, before: '公众号原标题', after: '截断后的标', updated: true },
      pattern: /标题同步失败/,
    },
  ];

  for (const c of cases) {
    let editorReady = false;
    let coverClicked = false;
    let saveClicked = false;

    const session = createFakeSession({
      evaluateHandler(expr) {
        if (expr.includes('__XHS_READ_STATE__')) {
          return makeState({
            hasEditor: editorReady,
            hasUrlInput: true,
            hasImportButton: true,
            title: '公众号原标题',
            images: [],
            wordCount: 100,
            autoSaved: true,
          });
        }
        if (expr.includes('__XHS_LIST_DRAFT_KEYS__')) return [EXISTING_KEY];
        if (expr.includes('__XHS_CLICK_TEXT__')) {
          if (expr.includes(JSON.stringify('添加封面'))) coverClicked = true;
          if (expr.includes(JSON.stringify('暂存离开'))) saveClicked = true;
          return true;
        }
        if (expr.includes('__XHS_FILL_URL__')) return true;
        if (expr.includes('__XHS_SYNC_KEEP_STYLE__')) {
          return { found: true, before: true, after: true, clicked: false };
        }
        if (expr.includes('__XHS_CLICK_FORMAT__')) {
          editorReady = true;
          return true;
        }
        if (expr.includes('__XHS_SYNC_TITLE__')) return c.titleResult;
        return false;
      },
    });

    const client = createXhsClient({
      profileDir: '/tmp/xhs-profile',
      sessionFactory: async () => session,
      timeout: 200,
      pollIntervalMs: 10,
      sleep: async () => {},
    });

    await assert.rejects(
      () => client.importArticle(BASE_BUNDLE),
      (err) => {
        assert.ok(err instanceof CliError, c.name);
        assert.match(err.message, c.pattern, c.name);
        return true;
      },
    );
    assert.equal(coverClicked, false, c.name);
    assert.equal(saveClicked, false, c.name);
    await client.close();
  }
});

test('importArticle skips clicking default font system-v1 and theme default even when keepStyle=false', async () => {
  const ariaClicks = [];
  let saved = false;
  let editorReady = false;

  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) {
        return makeState({
          hasEditor: editorReady,
          hasUrlInput: true,
          hasImportButton: true,
          title: BASE_BUNDLE.title,
          images: [],
          wordCount: 200,
          autoSaved: editorReady,
        });
      }
      if (expr.includes('__XHS_LIST_DRAFT_KEYS__')) return saved ? [EXISTING_KEY, NEW_KEY] : [EXISTING_KEY];
      if (expr.includes('__XHS_CLICK_TEXT__')) {
        if (expr.includes(JSON.stringify('暂存离开'))) saved = true;
        return true;
      }
      if (expr.includes('__XHS_FILL_URL__')) return true;
      if (expr.includes('__XHS_SYNC_KEEP_STYLE__')) {
        return { found: true, before: true, after: false, clicked: true };
      }
      if (expr.includes('__XHS_CLICK_FORMAT__')) {
        editorReady = true;
        return true;
      }
      if (expr.includes('__XHS_SYNC_TITLE__')) {
        return { found: true, before: BASE_BUNDLE.title, after: BASE_BUNDLE.title, updated: false };
      }
      if (expr.includes('__XHS_CLICK_ARIA__')) {
        ariaClicks.push(expr);
        return false;
      }
      if (expr.includes('__XHS_RESOLVE_COVER_INPUT__')) return 'input[data-syndicate-xhs-cover-input="1"]';
      return false;
    },
  });

  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => session,
    timeout: 300,
    pollIntervalMs: 10,
    sleep: async () => {},
  });

  const res = await client.importArticle({
    ...BASE_BUNDLE,
    keepStyle: false,
    font: 'system-v1',
    theme: 'default',
  });
  assert.equal(res.draftId, NEW_UUID);
  assert.equal(ariaClicks.length, 0);
  await client.close();
});

test('importArticle tags pre-format failures with XHS_BEFORE_FORMAT and leaves format click/post-click failures untagged', async () => {
  const preCases = [
    { name: 'missing 写长文 tab', failAt: 'tab' },
    { name: 'missing 导入文章 button', failAt: 'import' },
    { name: 'url fill failed', failAt: 'fill' },
    { name: 'keepStyle sync failed', failAt: 'keepStyle' },
    { name: 'missing 一键排版 button', failAt: 'formatMissing' },
    { name: 'login timeout before format', failAt: 'login' },
    { name: 'risk control before format', failAt: 'risk' },
  ];

  for (const c of preCases) {
    const session = createFakeSession({
      evaluateHandler(expr) {
        if (expr.includes('__XHS_READ_STATE__')) {
          if (c.failAt === 'login') return makeState({ pathname: '/login', isLogin: true });
          if (c.failAt === 'risk') return makeState({ riskText: '人机验证' });
          return makeState({ hasImportButton: true, hasUrlInput: true });
        }
        if (expr.includes('__XHS_LIST_DRAFT_KEYS__')) return [EXISTING_KEY];
        if (expr.includes('__XHS_CLICK_TEXT__')) {
          if (c.failAt === 'tab' && expr.includes(JSON.stringify('写长文'))) return false;
          if (c.failAt === 'import' && expr.includes(JSON.stringify('导入文章'))) return false;
          return true;
        }
        if (expr.includes('__XHS_FILL_URL__')) return c.failAt !== 'fill';
        if (expr.includes('__XHS_SYNC_KEEP_STYLE__')) {
          return c.failAt === 'keepStyle'
            ? { found: false, before: null, after: null, clicked: false }
            : { found: true, before: true, after: true, clicked: false };
        }
        if (expr.includes('__XHS_CLICK_FORMAT__')) return false;
        return false;
      },
    });

    const client = createXhsClient({
      profileDir: '/tmp/xhs-profile',
      sessionFactory: async () => session,
      timeout: 60,
      loginTimeout: 30,
      pollIntervalMs: 10,
      sleep: async () => {},
    });

    await assert.rejects(
      () => client.importArticle(BASE_BUNDLE),
      (err) => {
        assert.equal(err.code, 'XHS_BEFORE_FORMAT', c.name);
        return true;
      },
    );
    await client.close();
  }

  // Exception thrown during 一键排版 click itself must NOT carry XHS_BEFORE_FORMAT (fail-closed).
  const throwingFormatSession = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) return makeState({ hasImportButton: true, hasUrlInput: true });
      if (expr.includes('__XHS_LIST_DRAFT_KEYS__')) return [EXISTING_KEY];
      if (expr.includes('__XHS_CLICK_TEXT__')) return true;
      if (expr.includes('__XHS_FILL_URL__')) return true;
      if (expr.includes('__XHS_SYNC_KEEP_STYLE__')) return { found: true, before: true, after: true, clicked: false };
      if (expr.includes('__XHS_CLICK_FORMAT__')) throw new Error('CDP socket closed during click');
      return false;
    },
  });
  const throwingClient = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => throwingFormatSession,
    timeout: 60,
    pollIntervalMs: 10,
    sleep: async () => {},
  });
  await assert.rejects(
    () => throwingClient.importArticle(BASE_BUNDLE),
    (err) => err.code !== 'XHS_BEFORE_FORMAT',
  );
  await throwingClient.close();
});

test('importArticle clears stale fallbackCoverSelector when subsequent polls return null', async () => {
  let resolveCalls = 0;
  let editorReady = false;
  let uploadCalled = false;

  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) {
        return makeState({
          hasEditor: editorReady,
          hasUrlInput: true,
          hasImportButton: true,
          title: BASE_BUNDLE.title,
          images: [],
          wordCount: 100,
          autoSaved: editorReady,
        });
      }
      if (expr.includes('__XHS_LIST_DRAFT_KEYS__')) return [EXISTING_KEY];
      if (expr.includes('__XHS_CLICK_TEXT__')) return true;
      if (expr.includes('__XHS_FILL_URL__')) return true;
      if (expr.includes('__XHS_SYNC_KEEP_STYLE__')) return { found: true, before: true, after: true, clicked: false };
      if (expr.includes('__XHS_CLICK_FORMAT__')) {
        editorReady = true;
        return true;
      }
      if (expr.includes('__XHS_SYNC_TITLE__')) return { found: true, before: BASE_BUNDLE.title, after: BASE_BUNDLE.title, updated: false };
      if (expr.includes('__XHS_CLICK_ARIA__')) return true;
      if (expr.includes('__XHS_RESOLVE_COVER_INPUT__')) {
        resolveCalls += 1;
        return resolveCalls === 1 ? 'input[type="file"][accept*="image/png"]' : null;
      }
      return false;
    },
    setFileInputFilesHandler() {
      uploadCalled = true;
    },
  });

  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => session,
    timeout: 60,
    pollIntervalMs: 10,
    sleep: async () => {},
  });

  await assert.rejects(
    () => client.importArticle(BASE_BUNDLE),
    (err) => err instanceof CliError && /封面上传控件/.test(err.message),
  );
  assert.ok(resolveCalls >= 2);
  assert.equal(uploadCalled, false);
  await client.close();
});

test('isXhsPublishSuccess recognizes editSuccess, publish success, note-manager, and toast copy', () => {
  assert.equal(XHS_EDIT_SUCCESS_PATH, '/publish/editSuccess');
  assert.equal(XHS_PUBLISH_SUCCESS_PATH, '/publish/success');
  assert.equal(XHS_NOTE_MANAGER_PATH, '/new/note-manager');
  assert.equal(XHS_UPLOADING_HINT, '图片上传中，请稍后');
  assert.equal(XHS_UPLOAD_TIMEOUT_HINT, '图片生成或上传超时');

  assert.equal(isXhsPublishSuccess({ pathname: '/publish/editSuccess' }), true);
  assert.equal(isXhsPublishSuccess({ pathname: '/publish/success' }), true);
  assert.equal(isXhsPublishSuccess({ pathname: '/new/note-manager' }), true);
  assert.equal(isXhsPublishSuccess({ pathname: '/publish/update', text: '更新成功' }), true);
  assert.equal(isXhsPublishSuccess({ pathname: '/publish/update', text: '图片上传中，请稍后' }), false);
  assert.equal(isXhsPublishSuccess({ pathname: '/publish/update', text: '' }), false);
});

test('buildReadStateExpr reports visibilityState, upload hints, and editSuccess path', () => {
  const doc = {
    visibilityState: 'hidden',
    body: { innerText: '图片上传中，请稍后\n图片生成或上传超时，请重试' },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const location = {
    origin: 'https://creator.xiaohongshu.com',
    pathname: '/publish/editSuccess',
    href: 'https://creator.xiaohongshu.com/publish/editSuccess',
  };
  const state = vm.runInNewContext(buildReadStateExpr(), { document: doc, location });
  assert.equal(state.visibilityState, 'hidden');
  assert.equal(state.isUploading, true);
  assert.equal(state.hasUploadTimeout, true);
  assert.equal(state.isEditSuccess, true);
});

test('importArticle brings hidden tab back to front while polling to avoid throttling timeout', async () => {
  let reads = 0;
  let editorReady = false;
  let saved = false;
  const session = createFakeSession({
    evaluateHandler(expr) {
      if (expr.includes('__XHS_READ_STATE__')) {
        reads += 1;
        return makeState({
          visibilityState: reads <= 2 ? 'hidden' : 'visible',
          hasEditor: editorReady,
          hasUrlInput: true,
          hasImportButton: true,
          title: BASE_BUNDLE.title,
          images: [],
          wordCount: 100,
          autoSaved: editorReady,
        });
      }
      if (expr.includes('__XHS_LIST_DRAFT_KEYS__')) return saved ? [EXISTING_KEY, NEW_KEY] : [EXISTING_KEY];
      if (expr.includes('__XHS_CLICK_TEXT__')) {
        if (expr.includes(JSON.stringify('暂存离开'))) saved = true;
        return true;
      }
      if (expr.includes('__XHS_FILL_URL__')) return true;
      if (expr.includes('__XHS_SYNC_KEEP_STYLE__')) return { found: true, before: true, after: true, clicked: false };
      if (expr.includes('__XHS_CLICK_FORMAT__')) { editorReady = true; return true; }
      if (expr.includes('__XHS_SYNC_TITLE__')) return { found: true, before: BASE_BUNDLE.title, after: BASE_BUNDLE.title, updated: false };
      if (expr.includes('__XHS_CLICK_ARIA__')) return true;
      if (expr.includes('__XHS_RESOLVE_COVER_INPUT__')) return 'input[data-syndicate-xhs-cover-input="1"]';
      if (expr.includes('__XHS_CONFIRM_COVER_CROP__')) return { clicked: true };
      if (expr.includes('__XHS_PATCH_ALIGN_LEFT__')) return { replaced: 0 };
      return false;
    },
  });

  const client = createXhsClient({
    profileDir: '/tmp/xhs-profile',
    sessionFactory: async () => session,
    timeout: 300,
    pollIntervalMs: 10,
    sleep: async () => {},
  });

  await client.importArticle(BASE_BUNDLE);
  assert.ok(session.calls.filter((c) => c.op === 'bringToFront').length >= 1);
  await client.close();
});
