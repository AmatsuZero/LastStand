import { createHash } from 'node:crypto';
import { CliError } from './errors.js';

const SHA256_PATTERN = /^[a-f\d]{64}$/i;
const VOLATILE_FIELDS = new Set(['createdAt', 'updatedAt', 'generatedAt', 'renderedAt', 'lastModifiedAt', 'logTimestamp']);

function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .filter((key) => !VOLATILE_FIELDS.has(key))
        .sort()
        .map((key) => [key, normalize(value[key])]),
    );
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(normalize(value));
}

function fail(code, message) {
  return new CliError(message, { code, exitCode: 1 });
}

function episodeAssets(assets, episodeId) {
  return (assets?.assets ?? [])
    .filter((asset) => asset.episodeId === episodeId)
    .map((asset) => ({ ...asset }))
    .sort((left, right) => String(left.key).localeCompare(String(right.key)));
}

export function approvalDigest(project, episode, assets, sourceHashes = {}, audioHashes = {}, renderContext = {}) {
  const material = {
    project: {
      id: project?.id,
      title: project?.title,
      defaults: project?.defaults,
    },
    episode,
    assets: episodeAssets(assets, episode?.id),
    sourceHashes,
    audioHashes,
    renderContext,
  };
  return createHash('sha256').update(stableStringify(material)).digest('hex');
}

export function createApprovalRecord({ digest, reviewer, approvedAt = new Date().toISOString() } = {}) {
  if (typeof digest !== 'string' || !SHA256_PATTERN.test(digest)) {
    throw fail('APPROVAL_DIGEST_INVALID', 'Approval requires a valid SHA-256 content digest.');
  }
  if (typeof approvedAt !== 'string' || !Number.isFinite(Date.parse(approvedAt))) {
    throw fail('APPROVAL_TIMESTAMP_INVALID', 'Approval timestamp must be a valid ISO-compatible date and time.');
  }
  if (reviewer !== undefined && (typeof reviewer !== 'string' || reviewer.trim() === '')) {
    throw fail('APPROVAL_REVIEWER_INVALID', 'Reviewer must be omitted or a non-empty string.');
  }
  const record = { schemaVersion: 1, digest, ...(reviewer ? { reviewer: reviewer.trim() } : {}), approvedAt };
  return record;
}

export function assertApprovalCurrent(record, currentDigest) {
  if (!record) throw fail('APPROVAL_REQUIRED', 'Current episode version has no explicit producer approval. Run episode preview, review it, then episode approve.');
  if (record.schemaVersion !== 1 || typeof record.digest !== 'string' || !SHA256_PATTERN.test(record.digest)) {
    throw fail('APPROVAL_INVALID', 'Approval record is malformed or uses an unsupported schema.');
  }
  if (record.digest !== currentDigest) {
    throw fail('APPROVAL_STALE', 'Approval does not match the current project, source, scene, media, narration, and caption inputs. Render and review a fresh preview, then approve that version.');
  }
  return true;
}
