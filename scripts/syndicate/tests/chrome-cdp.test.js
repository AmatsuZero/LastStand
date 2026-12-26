import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  createChromeSession,
  defaultChromePath,
  readActivePort,
  renderCoverOverlayToPng,
  renderHtmlBlockToPng,
  renderMermaidWithChrome,
  renderSvgToPng,
} from '../src/chrome-cdp.js';

const PIXEL_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1sAAAAASUVORK5CYII=';
const PIXEL_BUFFER = Buffer.from(PIXEL_BASE64, 'base64');

async function makeTempDir(prefix = 'syndicate-cdp-test-') {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

function createFakeWebSocketClass(handler) {
  const instances = [];
  class FakeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.sent = [];
      this.closed = false;
      this.readyState = 0;
      instances.push(this);
      queueMicrotask(() => {
        if (this.closed) return;
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      });
    }

    send(raw) {
      const msg = JSON.parse(raw);
      this.sent.push(msg);
      const reply = (payload) => {
        queueMicrotask(() => {
          if (this.closed) return;
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) }));
        });
      };
      const result = handler ? handler(msg, { ws: this, reply }) : {};
      if (result !== undefined) {
        if (result && result.__cdpError) {
          reply({ id: msg.id, error: result.__cdpError });
        } else {
          reply({ id: msg.id, result });
        }
      }
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      queueMicrotask(() => {
        this.dispatchEvent(new Event('close'));
      });
    }
  }
  FakeWebSocket.instances = instances;
  return FakeWebSocket;
}

function createFakeChildProcess() {
  const child = new EventEmitter();
  child.kills = [];
  child.exitCode = null;
  child.killed = false;
  child.kill = (signal) => {
    child.kills.push(signal);
    child.killed = true;
    child.exitCode = 0;
    return true;
  };
  return child;
}

test('defaultChromePath respects CHROME_PATH env and falls back to macOS Chrome', () => {
  const prev = process.env.CHROME_PATH;
  try {
    delete process.env.CHROME_PATH;
    assert.equal(defaultChromePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    process.env.CHROME_PATH = '/custom/bin/chrome';
    assert.equal(defaultChromePath(), '/custom/bin/chrome');
  } finally {
    if (prev === undefined) delete process.env.CHROME_PATH;
    else process.env.CHROME_PATH = prev;
  }
});

test('readActivePort parses valid DevToolsActivePort and rejects invalid entries', async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(await readActivePort(dir), null);

  const portFile = path.join(dir, 'DevToolsActivePort');
  await writeFile(portFile, '9222\n/devtools/browser/abc-123\n', 'utf8');
  assert.deepEqual(await readActivePort(dir), {
    port: 9222,
    wsPath: '/devtools/browser/abc-123',
  });

  await writeFile(portFile, '45678\n', 'utf8');
  assert.deepEqual(await readActivePort(dir), { port: 45678 });

  for (const bad of ['', 'not-a-port\n', '0\n', '65536\n', '-1\n', '9222abc\n']) {
    await writeFile(portFile, bad, 'utf8');
    assert.equal(await readActivePort(dir), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('createChromeSession creates profileDir with 0700 mode and spawns Chrome with required flags', async (t) => {
  const base = await makeTempDir();
  t.after(() => rm(base, { recursive: true, force: true }));
  const profileDir = path.join(base, 'nested', 'chrome-profile');

  const spawned = [];
  const child = createFakeChildProcess();
  const FakeWS = createFakeWebSocketClass(() => ({}));

  const session = await createChromeSession({
    profileDir,
    chromePath: '/mock/chrome',
    headless: true,
    timeout: 2000,
    spawnProcess(cmd, args, opts) {
      spawned.push({ cmd, args, opts });
      // Simulate Chrome writing DevToolsActivePort shortly after spawn.
      setTimeout(() => {
        writeFile(path.join(profileDir, 'DevToolsActivePort'), '9333\n/devtools/browser/spawned\n', 'utf8');
      }, 15);
      return child;
    },
    async fetchImpl(url) {
      assert.equal(url, 'http://127.0.0.1:9333/json/version');
      return {
        ok: true,
        async json() {
          return { webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/spawned' };
        },
      };
    },
    WebSocketImpl: FakeWS,
  });

  if (process.platform !== 'win32') {
    const info = await stat(profileDir);
    assert.equal(info.mode & 0o777, 0o700);
  }

  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, '/mock/chrome');
  assert.ok(spawned[0].args.includes(`--user-data-dir=${profileDir}`));
  assert.ok(spawned[0].args.includes('--remote-debugging-port=0'));
  assert.ok(spawned[0].args.includes('--no-first-run'));
  assert.ok(spawned[0].args.includes('--no-default-browser-check'));
  assert.ok(spawned[0].args.includes('--remote-debugging-address=127.0.0.1'));
  assert.equal(session.disconnectOnly, false);

  await session.close();
  assert.equal(child.kills.length, 1);
  assert.equal(FakeWS.instances[0].closed, true);
  // profileDir must be preserved after close().
  await access(profileDir);
});

test('createChromeSession reuses live DevToolsActivePort without spawning and leaves Chrome running on close', async (t) => {
  const profileDir = await makeTempDir();
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  await writeFile(path.join(profileDir, 'DevToolsActivePort'), '9444\n/devtools/browser/live\n', 'utf8');

  let spawnCount = 0;
  const FakeWS = createFakeWebSocketClass(() => ({}));

  const session = await createChromeSession({
    profileDir,
    timeout: 2000,
    spawnProcess() {
      spawnCount++;
      return createFakeChildProcess();
    },
    async fetchImpl(url) {
      assert.equal(url, 'http://127.0.0.1:9444/json/version');
      return {
        ok: true,
        async json() {
          return { webSocketDebuggerUrl: 'ws://127.0.0.1:9444/devtools/browser/live' };
        },
      };
    },
    WebSocketImpl: FakeWS,
  });

  assert.equal(spawnCount, 0);
  assert.equal(session.disconnectOnly, true);
  assert.equal(FakeWS.instances[0].url, 'ws://127.0.0.1:9444/devtools/browser/live');

  await session.close();
  assert.equal(FakeWS.instances[0].closed, true);
  await access(path.join(profileDir, 'DevToolsActivePort'));
});

test('createChromeSession removes stale DevToolsActivePort and falls back to spawning fresh Chrome', async (t) => {
  const profileDir = await makeTempDir();
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  await writeFile(portFile, '9555\n/devtools/browser/stale\n', 'utf8');

  const child = createFakeChildProcess();
  let spawnCount = 0;
  let staleChecked = false;
  let staleRemovedBeforeSpawn = false;
  const FakeWS = createFakeWebSocketClass(() => ({}));

  const session = await createChromeSession({
    profileDir,
    chromePath: '/mock/chrome',
    timeout: 2000,
    spawnProcess() {
      spawnCount++;
      staleRemovedBeforeSpawn = !existsSync(portFile);
      setTimeout(() => {
        writeFile(portFile, '9666\n/devtools/browser/fresh\n', 'utf8');
      }, 15);
      return child;
    },
    async fetchImpl(url) {
      if (url === 'http://127.0.0.1:9555/json/version') {
        staleChecked = true;
        throw new Error('ECONNREFUSED');
      }
      if (url === 'http://127.0.0.1:9666/json/version') {
        return {
          ok: true,
          async json() {
            return { webSocketDebuggerUrl: 'ws://127.0.0.1:9666/devtools/browser/fresh' };
          },
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
    WebSocketImpl: FakeWS,
  });

  assert.equal(staleChecked, true);
  assert.equal(staleRemovedBeforeSpawn, true);
  assert.equal(spawnCount, 1);
  assert.equal(session.disconnectOnly, false);
  assert.equal(FakeWS.instances[0].url, 'ws://127.0.0.1:9666/devtools/browser/fresh');

  await session.close();
  assert.equal(child.kills.length, 1);
});

test('createChromeSession rejects non-loopback webSocketDebuggerUrl', async (t) => {
  const profileDir = await makeTempDir();
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  await writeFile(path.join(profileDir, 'DevToolsActivePort'), '9445\n/devtools/browser/live\n', 'utf8');

  await assert.rejects(
    createChromeSession({
      profileDir,
      timeout: 1000,
      spawnProcess() {
        throw new Error('should not spawn');
      },
      async fetchImpl() {
        return {
          ok: true,
          async json() {
            return { webSocketDebuggerUrl: 'ws://0.0.0.0:9445/devtools/browser/evil' };
          },
        };
      },
      WebSocketImpl: createFakeWebSocketClass(() => ({})),
    }),
    /127\.0\.0\.1/,
  );
});

test('CDP tab, evaluate, navigate, setFileInputFiles, screenshot, bringToFront, closeTab issue exact commands', async (t) => {
  const profileDir = await makeTempDir();
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  await writeFile(path.join(profileDir, 'DevToolsActivePort'), '9777\n/devtools/browser/ops\n', 'utf8');

  const commands = [];
  const FakeWS = createFakeWebSocketClass((msg, { reply }) => {
    commands.push(msg);
    if (msg.method === 'Target.createTarget') return { targetId: 'target-1' };
    if (msg.method === 'Target.attachToTarget') return { sessionId: 'sess-1' };
    if (msg.method === 'Page.enable') return {};
    if (msg.method === 'Page.navigate') {
      reply({ id: msg.id, result: { frameId: 'f1' } });
      reply({ method: 'Page.loadEventFired', sessionId: 'sess-1', params: { timestamp: 1 } });
      return undefined;
    }
    if (msg.method === 'Runtime.evaluate') return { result: { type: 'number', value: 42 } };
    if (msg.method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (msg.method === 'DOM.querySelector') return { nodeId: 77 };
    if (msg.method === 'DOM.setFileInputFiles') return {};
    if (msg.method === 'Emulation.setDeviceMetricsOverride') return {};
    if (msg.method === 'Page.captureScreenshot') return { data: PIXEL_BASE64 };
    if (msg.method === 'Page.bringToFront') return {};
    if (msg.method === 'Target.closeTarget') return { success: true };
    return {};
  });

  const session = await createChromeSession({
    profileDir,
    timeout: 2000,
    async fetchImpl() {
      return {
        ok: true,
        async json() {
          return { webSocketDebuggerUrl: 'ws://127.0.0.1:9777/devtools/browser/ops' };
        },
      };
    },
    WebSocketImpl: FakeWS,
  });

  const targetId = await session.openTab('https://example.com');
  assert.equal(targetId, 'target-1');
  await session.selectTab(targetId);
  await session.navigate('https://mp.weixin.qq.com/', targetId);
  const val = await session.evaluate('1 + 41', targetId);
  assert.equal(val, 42);
  await session.setFileInputFiles('input[type="file"]', ['/tmp/cover.png'], targetId);
  const png = await session.captureScreenshot({ width: 900, height: 383, scale: 1 }, targetId);
  assert.deepEqual(png, PIXEL_BUFFER);
  await session.captureScreenshot({
    width: 900,
    height: 383,
    scale: 1,
    captureBeyondViewport: false,
    clip: { x: 0, y: 0, width: 900, height: 383, scale: 1 },
  }, targetId);
  await session.bringToFront(targetId);
  await session.closeTab(targetId);
  await session.close();

  const findCmd = (method) => commands.find((c) => c.method === method);
  const screenshotCmds = commands.filter((c) => c.method === 'Page.captureScreenshot');
  assert.deepEqual(findCmd('Target.createTarget').params, { url: 'https://example.com' });
  assert.deepEqual(findCmd('Target.attachToTarget').params, { targetId: 'target-1', flatten: true });
  assert.equal(findCmd('Page.navigate').params.url, 'https://mp.weixin.qq.com/');
  assert.equal(findCmd('Page.navigate').sessionId, 'sess-1');
  assert.deepEqual(findCmd('Runtime.evaluate').params, {
    expression: '1 + 41',
    awaitPromise: true,
    returnByValue: true,
  });
  assert.deepEqual(findCmd('DOM.getDocument').params, { depth: 0 });
  assert.deepEqual(findCmd('DOM.querySelector').params, { nodeId: 1, selector: 'input[type="file"]' });
  assert.deepEqual(findCmd('DOM.setFileInputFiles').params, { nodeId: 77, files: ['/tmp/cover.png'] });
  assert.deepEqual(findCmd('Emulation.setDeviceMetricsOverride').params, {
    width: 900,
    height: 383,
    deviceScaleFactor: 1,
    mobile: false,
  });
  assert.deepEqual(screenshotCmds[0].params, {
    format: 'png',
    captureBeyondViewport: true,
  });
  assert.deepEqual(screenshotCmds[1].params, {
    format: 'png',
    captureBeyondViewport: false,
    clip: { x: 0, y: 0, width: 900, height: 383, scale: 1 },
  });
  assert.ok(findCmd('Page.bringToFront'));
  assert.deepEqual(findCmd('Target.closeTarget').params, { targetId: 'target-1' });
});

test('renderMermaidWithChrome wraps function-body evaluate, returns PNG Buffer, and closes tab even on error', async () => {
  const closed = [];
  const expressions = [];
  const session = {
    async openTab(url) {
      assert.equal(new URL(url).protocol, 'data:');
      return 'mermaid-tab';
    },
    async evaluate(expr, targetId) {
      assert.equal(targetId, 'mermaid-tab');
      expressions.push(expr);
      assert.match(expr, /^\(async \(\) => \{[\s\S]*return window\.syndicateDiagram/);
      return { png: PIXEL_BASE64 };
    },
    async closeTab(targetId) {
      closed.push(targetId);
    },
  };

  const buf = await renderMermaidWithChrome('flowchart TD\nA --> B', session);
  assert.ok(Buffer.isBuffer(buf));
  assert.deepEqual(buf, PIXEL_BUFFER);
  assert.deepEqual(closed, ['mermaid-tab']);
  assert.equal(expressions.length, 1);

  const errorClosed = [];
  await assert.rejects(
    renderMermaidWithChrome('flowchart TD\nA --> B', {
      async openTab() { return 'err-tab'; },
      async evaluate() { return { error: 'syntax error' }; },
      async closeTab(id) { errorClosed.push(id); },
    }),
    /syntax error/,
  );
  assert.deepEqual(errorClosed, ['err-tab']);
});

test('renderSvgToPng rejects script/empty SVG and empty screenshot output while closing its tab', async () => {
  const opened = [];
  const closed = [];
  const session = {
    async openTab() {
      opened.push('svg-tab');
      return 'svg-tab';
    },
    async navigate() {},
    async evaluate() {
      return { width: 200, height: 100 };
    },
    async captureScreenshot() {
      return Buffer.alloc(0);
    },
    async closeTab(id) {
      closed.push(id);
    },
  };

  await assert.rejects(renderSvgToPng('   ', session), /空|SVG/i);
  await assert.rejects(
    renderSvgToPng('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', session),
    /script/i,
  );
  assert.equal(opened.length, 0);

  await assert.rejects(
    renderSvgToPng('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="200" height="100"/></svg>', session),
    /空|PNG/i,
  );
  assert.deepEqual(closed, ['svg-tab']);

  const okClosed = [];
  const okBuf = await renderSvgToPng(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="200" height="100"/></svg>',
    {
      async openTab() { return 'ok-svg'; },
      async navigate() {},
      async evaluate() { return { width: 200, height: 100 }; },
      async captureScreenshot(opts) {
        assert.deepEqual(opts, { width: 200, height: 100, scale: 2 });
        return PIXEL_BUFFER;
      },
      async closeTab(id) { okClosed.push(id); },
    },
  );
  assert.deepEqual(okBuf, PIXEL_BUFFER);
  assert.deepEqual(okClosed, ['ok-svg']);
});

test('renderHtmlBlockToPng measures content dimensions, applies css/background, and closes its tab', async () => {
  const closed = [];
  let navigatedUrl = '';
  let capturedOpts = null;

  const buf = await renderHtmlBlockToPng('<div class="arch-diagram">hello</div>', {
    async openTab() { return 'html-tab'; },
    async navigate(url) {
      navigatedUrl = url;
      assert.ok(url.startsWith('file://'));
      const html = await readFile(new URL(url), 'utf8');
      assert.match(html, /background:#f8f9fa/);
      assert.match(html, /\.arch-diagram\{color:red\}/);
      assert.match(html, /width:800px/);
    },
    async evaluate() { return { w: 800, h: 320 }; },
    async captureScreenshot(opts) {
      capturedOpts = opts;
      return PIXEL_BUFFER;
    },
    async closeTab(id) { closed.push(id); },
  }, { width: 800, scale: 2, css: '.arch-diagram{color:red}', background: '#f8f9fa' });

  assert.ok(navigatedUrl);
  assert.deepEqual(capturedOpts, { width: 800, height: 320, scale: 2 });
  assert.deepEqual(buf, PIXEL_BUFFER);
  assert.deepEqual(closed, ['html-tab']);
});

test('createChromeSession removes stale DevToolsActivePort on non-OK /json/version and spawns fresh Chrome', async (t) => {
  const profileDir = await makeTempDir();
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  await writeFile(portFile, '9556\n/devtools/browser/dead\n', 'utf8');

  const child = createFakeChildProcess();
  let staleRemoved = false;
  const FakeWS = createFakeWebSocketClass(() => ({}));

  const session = await createChromeSession({
    profileDir,
    chromePath: '/mock/chrome',
    timeout: 2000,
    spawnProcess() {
      staleRemoved = !existsSync(portFile);
      setTimeout(() => {
        writeFile(portFile, '9667\n/devtools/browser/fresh2\n', 'utf8');
      }, 15);
      return child;
    },
    async fetchImpl(url) {
      if (url === 'http://127.0.0.1:9556/json/version') {
        return { ok: false, status: 500, async json() { return {}; } };
      }
      return {
        ok: true,
        async json() { return { webSocketDebuggerUrl: 'ws://127.0.0.1:9667/devtools/browser/fresh2' }; },
      };
    },
    WebSocketImpl: FakeWS,
  });

  assert.equal(staleRemoved, true);
  assert.equal(session.disconnectOnly, false);
  await session.close();
  assert.equal(child.kills.length, 1);
});

test('probeVersion passes an AbortSignal timeout and recovers as stale when fetchImpl aborts', async (t) => {
  const profileDir = await makeTempDir();
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  await writeFile(portFile, '9557\n/devtools/browser/hanging\n', 'utf8');

  const child = createFakeChildProcess();
  const seenSignals = [];
  let staleRemoved = false;
  const FakeWS = createFakeWebSocketClass(() => ({}));

  const session = await createChromeSession({
    profileDir,
    chromePath: '/mock/chrome',
    timeout: 15_000,
    spawnProcess() {
      staleRemoved = !existsSync(portFile);
      setTimeout(() => {
        writeFile(portFile, '9668\n/devtools/browser/fresh3\n', 'utf8');
      }, 15);
      return child;
    },
    async fetchImpl(url, opts) {
      seenSignals.push({ url, signal: opts?.signal });
      if (url === 'http://127.0.0.1:9557/json/version') {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      return {
        ok: true,
        async json() { return { webSocketDebuggerUrl: 'ws://127.0.0.1:9668/devtools/browser/fresh3' }; },
      };
    },
    WebSocketImpl: FakeWS,
  });

  assert.ok(seenSignals.length >= 2);
  for (const entry of seenSignals) {
    assert.ok(entry.signal instanceof AbortSignal, `expected AbortSignal for ${entry.url}`);
  }
  assert.equal(staleRemoved, true);
  assert.equal(session.disconnectOnly, false);
  await session.close();
  assert.equal(child.kills.length, 1);
});

test('close rejects pending CDP commands without hanging', async (t) => {
  const profileDir = await makeTempDir();
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  await writeFile(path.join(profileDir, 'DevToolsActivePort'), '9888\n/devtools/browser/hang\n', 'utf8');

  // Never respond to Target.createTarget so it stays pending.
  const FakeWS = createFakeWebSocketClass(() => undefined);
  const session = await createChromeSession({
    profileDir,
    timeout: 5000,
    async fetchImpl() {
      return {
        ok: true,
        async json() { return { webSocketDebuggerUrl: 'ws://127.0.0.1:9888/devtools/browser/hang' }; },
      };
    },
    WebSocketImpl: FakeWS,
  });

  const pending = session.openTab('https://example.com');
  await session.close();
  await assert.rejects(pending, /已关闭/);
});

test('renderCoverOverlayToPng uses fixed 900x383 scale 1 viewport and waits for image decode', async () => {
  const closed = [];
  let evalExpr = '';
  let capturedOpts = null;

  const buf = await renderCoverOverlayToPng('<img src="data:image/png;base64,' + PIXEL_BASE64 + '">', {
    async openTab() { return 'cover-tab'; },
    async navigate(url) {
      assert.ok(url.startsWith('file://'));
    },
    async evaluate(expr) {
      evalExpr = expr;
      return true;
    },
    async captureScreenshot(opts) {
      capturedOpts = opts;
      return PIXEL_BUFFER;
    },
    async closeTab(id) { closed.push(id); },
  });

  assert.match(evalExpr, /decode/);
  assert.match(evalExpr, /document\.images/);
  assert.deepEqual(capturedOpts, {
    width: 900,
    height: 383,
    scale: 1,
    captureBeyondViewport: false,
    clip: { x: 0, y: 0, width: 900, height: 383, scale: 1 },
  });
  assert.deepEqual(buf, PIXEL_BUFFER);
  assert.deepEqual(closed, ['cover-tab']);
});
