import { existsSync, readFileSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { CliError } from '../errors.js';
import { atomicJson, safePath } from './asset-ledger.js';

const endpoint = 'https://www.googleapis.com/upload/drive/v3/files';
const interrupted = () => new CliError('Drive upload interrupted. Retry assets push to resume.');

export function sessionPath({ repoRoot, assetKey }) {
  if (!/^[a-f0-9]{64}$/.test(assetKey)) throw new CliError('Invalid upload key.');
  return safePath(repoRoot, '.cache/video-studio/drive-sessions/' + assetKey + '.json');
}

function validSession(uri) {
  try {
    const url = new URL(uri);
    return !url.username && !url.password && url.origin + url.pathname === endpoint
      && Boolean(url.searchParams.get('upload_id'));
  } catch { return false; }
}

function confirmedOffset(range) {
  if (range === null) return 0;
  const match = /^bytes=0-(\d+)$/.exec(range);
  return match ? Number(match[1]) + 1 : NaN;
}

export async function uploadResumable(args) {
  const { path, metadata, body, request, findExisting, fields, refresh,
    chunkSize = 4 * 1024 * 1024, sleep = delay } = args;
  const { sizeBytes: total, mimeType } = metadata;
  const file = sessionPath(args);
  const clear = () => rmSync(file, { force: true });
  const save = (uri, offset) => atomicJson(file, { uri, offset, total });
  let uri;
  if (existsSync(file)) {
    try {
      const state = JSON.parse(readFileSync(file, 'utf8'));
      if (state.total === total && validSession(state.uri)) uri = state.uri;
    } catch { /* A corrupt session never controls the next request destination. */ }
    if (!uri) clear();
  }
  const input = await open(path, 'r');
  let refreshed = false;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      let probe = Boolean(uri);
      if (!uri) {
        if (attempt) {
          const found = await findExisting();
          if (found) return found;
        }
        const init = await request(endpoint + '?uploadType=resumable&fields=' + encodeURIComponent(fields), {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': mimeType,
            'X-Upload-Content-Length': String(total) }, body: JSON.stringify(body),
        });
        uri = init.headers.get('location');
        if (!init.ok || !validSession(uri)) throw interrupted();
        save(uri, 0);
      }
      let offset = 0;
      let failures = 0;
      while (offset < total) {
        const length = probe ? 0 : Math.min(total - offset, chunkSize);
        const data = Buffer.alloc(length);
        if (length && (await input.read(data, 0, length, offset)).bytesRead !== length) {
          throw new CliError('Local media changed during upload.');
        }
        const range = probe ? '*/' : offset + '-' + (offset + length - 1) + '/';
        const response = await request(uri, {
          method: 'PUT', headers: { 'Content-Length': String(length), 'Content-Type': mimeType,
            'Content-Range': 'bytes ' + range + total }, body: data,
        }).catch(() => null);
        if (!response || response.status === 429 || response.status >= 500 || response.status === 408) {
          if (++failures > 3) throw interrupted();
          await sleep(500 * 2 ** (failures - 1));
          probe = true;
          continue;
        }
        if (response.status === 401 && !refreshed && refresh) {
          refreshed = true;
          await refresh();
          probe = true;
          continue;
        }
        if (response.status === 200 || response.status === 201) {
          const result = await response.json();
          clear();
          return result;
        }
        if ([404, 410].includes(response.status)) break;
        if (response.status !== 308) {
          if (response.status >= 400 && response.status < 500) clear();
          throw new CliError('Drive upload failed (' + response.status + ').');
        }
        const next = confirmedOffset(response.headers.get('range'));
        if (!Number.isSafeInteger(next) || next >= total || (!probe && (next <= offset || next > offset + length))) break;
        if (next > offset) failures = 0;
        else if (++failures > 3) throw interrupted();
        offset = next;
        save(uri, offset);
        probe = false;
      }
      clear();
      uri = null;
    }
    throw interrupted();
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw interrupted();
  } finally {
    await input.close();
  }
}
