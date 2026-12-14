import { createWriteStream, rmSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { CliError } from '../errors.js';
import { remoteName } from './store.js';
import { sessionPath, uploadResumable } from './resumable.js';

export const ROOT_NAME = 'LastStand Video Studio';
const folderType = 'application/vnd.google-apps.folder';
const fields = 'id,name,parents,trashed,createdTime,size,mimeType,sha256Checksum,md5Checksum,appProperties,capabilities(canDownload)';
const options = { retry: false, timeout: 60_000 };
const quote = value => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";

export async function withRetry(operation, { refresh, sleep = delay } = {}) {
  let refreshed = false;
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const status = Number(error.response?.status);
      const reason = error.response?.data?.error?.errors?.[0]?.reason;
      if (status === 401 && !refreshed && refresh) {
        refreshed = true;
        await refresh();
        continue;
      }
      if (attempt < 3 && (status === 429 || status >= 500 || status === 408
          || ['rateLimitExceeded', 'userRateLimitExceeded'].includes(reason))) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      throw new CliError('Drive request failed (' + (status || 'network') + ').');
    }
  }
}

export class GoogleDriveStore {
  folders = new Map();

  constructor({ repoRoot, auth, files }) {
    this.repoRoot = repoRoot;
    this.auth = auth;
    this.files = files;
  }

  refresh = async () => {
    try { await this.auth.refreshAccessToken(); }
    catch { throw new CliError('Drive authorization expired. Run drive auth.'); }
  };

  async lookup(parentId, condition) {
    const q = quote(parentId) + ' in parents and trashed = false and (' + condition + ')';
    const { data } = await withRetry(() => this.files.list({
      q, spaces: 'drive', fields: 'nextPageToken,incompleteSearch,files(' + fields + ')', pageSize: 2,
    }, options), this);
    if (data.incompleteSearch || data.nextPageToken || data.files?.length > 1) {
      throw new CliError('Ambiguous Drive lookup. Check the application directory for duplicates.');
    }
    return data.files?.[0];
  }

  async ensureProjectFolders(projectId, episodeId, category, create) {
    let parent = 'root';
    for (const name of [ROOT_NAME, projectId, episodeId, category]) {
      const key = parent + '/' + name;
      if (!this.folders.has(key)) {
        let folder = await this.lookup(parent, 'name = ' + quote(name));
        if (!folder && create) {
          const requestBody = { name, mimeType: folderType, parents: [parent], appProperties: { videoStudio: '1' } };
          try {
            ({ data: folder } = await this.files.create({ requestBody, fields }, options));
          } catch {
            // A timed-out create may already have succeeded. Never repeat it blindly.
            folder = await this.lookup(parent, 'name = ' + quote(name));
          }
        }
        if (!folder?.id || folder.mimeType !== folderType || folder.appProperties?.videoStudio !== '1') {
          throw new CliError('Missing or conflicting Drive folder: ' + name);
        }
        this.folders.set(key, folder.id);
      }
      parent = this.folders.get(key);
    }
    return parent;
  }

  async findByAssetKey(parentId, key, name) {
    return this.lookup(parentId, "appProperties has { key='assetKey' and value=" + quote(key) + ' } or name = ' + quote(name));
  }

  async getMetadata(fileId) {
    return (await withRetry(() => this.files.get({ fileId, fields }, options), this)).data;
  }

  async download({ fileId, outputPath }) {
    const { data } = await withRetry(() => this.files.get({ fileId, alt: 'media' },
      { ...options, responseType: 'stream', timeout: 0 }), this);
    try {
      await pipeline(data, createWriteStream(outputPath, { flags: 'wx', mode: 0o600 }));
    } catch {
      throw new CliError('Drive download interrupted. Retry assets pull.');
    }
  }

  clearSession(assetKey) {
    rmSync(sessionPath({ repoRoot: this.repoRoot, assetKey }), { force: true });
  }

  async upload({ parentId, assetKey, path, metadata }) {
    const name = remoteName(metadata);
    const body = { name, parents: [parentId], mimeType: metadata.mimeType,
      appProperties: { assetKey, sha256: metadata.sha256 } };
    return uploadResumable({
      repoRoot: this.repoRoot, path, assetKey, metadata, body, fields, refresh: this.refresh,
      findExisting: () => this.findByAssetKey(parentId, assetKey, name),
      request: async (url, opts) => {
        const headers = new Headers(await this.auth.getRequestHeaders(url));
        for (const [key, value] of Object.entries(opts.headers)) headers.set(key, value);
        return fetch(url, { ...opts, headers, redirect: 'manual', signal: AbortSignal.timeout(120_000) });
      },
    });
  }
}
