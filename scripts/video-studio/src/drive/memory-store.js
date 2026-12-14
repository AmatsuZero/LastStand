import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { remoteName } from './store.js';

export class MemoryStore {
  files = new Map();

  async ensureProjectFolders(project, episode, category) {
    return [project, episode, category].join('/');
  }

  async findByAssetKey(parentId, key, name) {
    return [...this.files.values()].find(file => file.parents.includes(parentId)
      && (file.appProperties.assetKey === key || file.name === name));
  }

  async upload({ parentId, assetKey, path, metadata }) {
    const file = {
      id: randomUUID(), parents: [parentId], appProperties: { assetKey, sha256: metadata.sha256 },
      createdTime: new Date().toISOString(), name: remoteName(metadata), mimeType: metadata.mimeType,
      size: String(metadata.sizeBytes), sha256Checksum: metadata.sha256, md5Checksum: metadata.md5,
      capabilities: { canDownload: true }, bytes: readFileSync(path),
    };
    this.files.set(file.id, file);
    return file;
  }

  async getMetadata(id) { return this.files.get(id); }

  async download({ fileId, outputPath }) {
    writeFileSync(outputPath, this.files.get(fileId).bytes, { flag: 'wx' });
  }
}
