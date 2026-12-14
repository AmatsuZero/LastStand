import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoogleDriveStore, withRetry } from '../../src/drive/google-drive-store.js';
import { uploadResumable, sessionPath } from '../../src/drive/resumable.js';

test('retry only transient requests and refresh once, never echo SDK errors', async () => {
  for (const status of [401, 429, 503, 403]) {
    let calls = 0;
    let refreshes = 0;
    const run = () => withRetry(async () => {
      if (!calls++) throw Object.assign(new Error('secret'), { response: { status } });
      return 'ok';
    }, { refresh: () => refreshes++, sleep: () => {} });
    if (status === 403) await assert.rejects(run(), /^CliError: Drive request failed \(403\)/);
    else assert.equal(await run(), 'ok');
    assert.equal(refreshes, status === 401 ? 1 : 0);
  }
});

test('folder traversal scopes every query, never creates on pull and refuses ambiguous matches', async () => {
  let creates = 0;
  const files = {
    list: async ({ q }) => {
      assert.match(q, /in parents/);
      assert.match(q, /trashed = false/);
      return { data: { files: [] } };
    },
    create: async ({ requestBody }) => ({ data: { ...requestBody, id: 'dir' + ++creates } }),
  };
  const store = new GoogleDriveStore({ files });
  await assert.rejects(store.ensureProjectFolders('p', 'e', 'png', false), /folder/i);
  assert.equal(creates, 0);
  assert.equal(await store.ensureProjectFolders('p', 'e', 'png', true), 'dir4');
  files.list = async () => ({ data: { files: [{}, {}] } });
  await assert.rejects(store.findByAssetKey('dir4', 'key', 'media.png'), /ambiguous/i);
});

const url = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=sensitive';
const start = () => new Response(null, { headers: { location: url } });
const done = () => Response.json({ id: 'finished' }, { status: 201 });
const partial = end => new Response(null, { status: 308, headers: { range: 'bytes=0-' + end } });

function fixture(t) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'resume-'));
  t.after(() => rmSync(repoRoot, { recursive: true }));
  const path = join(repoRoot, 'sample');
  writeFileSync(path, Buffer.alloc(524289, 7));
  return { repoRoot, path, assetKey: 'a'.repeat(64), metadata: { sizeBytes: 524289, mimeType: 'audio/wav' },
    body: { name: 'track' }, findExisting: async () => null, chunkSize: 262144, sleep: () => {} };
}

test('lost chunk acknowledgement triggers status probe, server offset wins and session stays private', async t => {
  const args = fixture(t);
  const state = sessionPath(args);
  const replies = [start, () => { throw new Error(url); }, () => partial(99), () => partial(262243), done];
  const ranges = [];
  const request = async (uri, opts) => {
    if (opts.method === 'PUT') {
      assert.equal(uri, url);
      assert.equal(statSync(state).mode & 0o777, 0o600);
      ranges.push(opts.headers['Content-Range']);
    }
    return replies.shift()();
  };
  assert.deepEqual(await uploadResumable({ ...args, request }), { id: 'finished' });
  assert.deepEqual(ranges, ['bytes 0-262143/524289', 'bytes */524289', 'bytes 100-262243/524289', 'bytes 262244-524288/524289']);
  assert.equal(existsSync(state), false);
});

test('restart probes saved URI, handles expiration and invalid offsets, and never logs session URL', async t => {
  for (const failed of [new Response(null, { status: 404 }), partial(900000)]) {
    const args = fixture(t);
    const state = sessionPath(args);
    const replies = [start, () => partial(262143)];
    const request = async () => {
      if (!replies.length) throw new Error(url);
      return replies.shift()();
    };
    await assert.rejects(uploadResumable({ ...args, request }), err => !String(err).includes('sensitive'));
    assert.equal(JSON.parse(readFileSync(state)).offset, 262144);
    const answers = [failed, start(), partial(262143), partial(524287), done()];
    const methods = [];
    await uploadResumable({ ...args, request: async (_, opts) => { methods.push(opts.method); return answers.shift(); } });
    assert.deepEqual(methods, ['PUT', 'POST', 'PUT', 'PUT', 'PUT']);
    assert.equal(existsSync(state), false);
  }
});
