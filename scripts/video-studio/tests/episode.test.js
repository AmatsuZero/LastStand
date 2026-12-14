import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

let episodeApi;
try {
  episodeApi = await import('../src/episode.js');
} catch (error) {
  episodeApi = { importError: error };
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const sourcePath = 'part-one/index.md';
const sourceContent = '# Demo article\n\n## Intro\n\nA useful fact is documented here.\n\n## Next section\n\nOther text.\n';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function withTempRepo(run) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'video-studio-episode-'));
  try {
    mkdirSync(path.join(root, 'content/posts/demo/part-one'), { recursive: true });
    writeFileSync(path.join(root, 'content/posts/demo', sourcePath), sourceContent);
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function fixtures(root) {
  const project = {
    schemaVersion: 1,
    id: 'demo',
    title: 'Demo project',
    sourceRoot: 'content/posts/demo',
    episodes: [{ id: 'episode-01', title: 'Episode one', sourcePaths: [sourcePath] }],
    defaults: { width: 1080, height: 1920, targetDurationMs: 300000 },
  };
  const episode = {
    schemaVersion: 1,
    id: 'episode-01',
    title: 'Episode one',
    scenes: [{
      id: 'scene-01',
      purpose: 'Explain the source fact.',
      screenText: 'A useful fact',
      sourceRefs: [{
        path: sourcePath,
        heading: 'Intro',
        claimText: 'A useful fact is documented here.',
        sourceSha256: sha256(sourceContent),
      }],
      visual: {
        type: 'slide',
        assetKey: 'episode-01-scene-01',
        slideIndex: 1,
        pptxSha256: null,
        exportSha256: null,
        status: 'planned',
      },
      narrationText: 'A useful fact is documented here.',
      captions: [{ text: 'A useful fact is documented here.', startMs: 0, endMs: 1800 }],
      durationMs: 2500,
      transition: 'cut',
    }],
  };
  const assets = {
    schemaVersion: 1,
    projectId: 'demo',
    assets: [{
      key: 'episode-01-scene-01',
      kind: 'png',
      status: 'planned',
      relativePath: '.cache/video-studio/demo/episode-01/scene-01.png',
      driveFileId: null,
      mimeType: null,
      sizeBytes: null,
      sha256: null,
      episodeId: 'episode-01',
      slideIndex: 1,
      pptxSha256: null,
    }],
  };
  return { project, episode, assets };
}

function codes(diagnostics) {
  return diagnostics.map(({ code }) => code);
}

test('loads a versioned episode and validates its source-backed scene', () => {
  assert.equal(typeof episodeApi.loadEpisode, 'function', episodeApi.importError?.message);
  assert.equal(typeof episodeApi.validateEpisode, 'function', episodeApi.importError?.message);

  withTempRepo((root) => {
    const { project, episode, assets } = fixtures(root);
    const projectDir = path.join(root, 'video-projects/demo');
    mkdirSync(path.join(projectDir, 'episodes'), { recursive: true });
    writeFileSync(path.join(projectDir, 'episodes/episode-01.json'), JSON.stringify(episode));

    assert.deepEqual(episodeApi.loadEpisode(projectDir, 'episode-01'), episode);
    assert.deepEqual(episodeApi.validateEpisode(project, episode, { repoRoot: root, assets }), []);
  });
});

test('requires the cited excerpt to belong to the referenced article section', () => {
  assert.equal(typeof episodeApi.validateEpisode, 'function', episodeApi.importError?.message);
  withTempRepo((root) => {
    const { project, episode, assets } = fixtures(root);
    episode.scenes[0].sourceRefs[0].heading = 'Next section';

    const diagnostics = episodeApi.validateEpisode(project, episode, { repoRoot: root, assets });

    assert.ok(codes(diagnostics).includes('SOURCE_CLAIM_OUTSIDE_HEADING'));
  });
});

test('reports duplicate and missing scene ids with project, episode, and scene location', () => {
  assert.equal(typeof episodeApi.validateEpisode, 'function', episodeApi.importError?.message);
  withTempRepo((root) => {
    const { project, episode, assets } = fixtures(root);
    const duplicate = structuredClone(episode);
    duplicate.scenes.push(structuredClone(duplicate.scenes[0]));
    let diagnostics = episodeApi.validateEpisode(project, duplicate, { repoRoot: root, assets });
    assert.ok(diagnostics.some(({ code, field, message }) => code === 'DUPLICATE_SCENE_ID' && field.includes('demo/episode-01') && message.includes('scene-01')));

    const missing = structuredClone(episode);
    missing.scenes[0].id = '';
    diagnostics = episodeApi.validateEpisode(project, missing, { repoRoot: root, assets });
    assert.ok(codes(diagnostics).includes('INVALID_SCENE_ID'));
  });
});

test('rejects negative timing, missing narration or captions, and captions outside the scene', () => {
  assert.equal(typeof episodeApi.validateEpisode, 'function', episodeApi.importError?.message);
  withTempRepo((root) => {
    const { project, episode, assets } = fixtures(root);
    const invalid = structuredClone(episode);
    invalid.scenes[0].durationMs = -1;
    invalid.scenes[0].narrationText = '';
    invalid.scenes[0].captions = [];
    let diagnostics = episodeApi.validateEpisode(project, invalid, { repoRoot: root, assets });

    assert.ok(codes(diagnostics).includes('INVALID_DURATION'));
    assert.ok(codes(diagnostics).includes('NARRATION_REQUIRED'));
    assert.ok(codes(diagnostics).includes('CAPTIONS_REQUIRED'));

    const lateCaption = structuredClone(episode);
    lateCaption.scenes[0].captions = [{ text: 'Late caption', startMs: 0, endMs: episode.scenes[0].durationMs + 1 }];
    diagnostics = episodeApi.validateEpisode(project, lateCaption, { repoRoot: root, assets });
    assert.ok(codes(diagnostics).includes('INVALID_CAPTION_TIMING'));
  });
});

test('requires sources for factual scenes and an explicit reason for demonstration scenes', () => {
  assert.equal(typeof episodeApi.validateEpisode, 'function', episodeApi.importError?.message);
  withTempRepo((root) => {
    const { project, episode, assets } = fixtures(root);
    const invalid = structuredClone(episode);
    invalid.scenes[0].sourceRefs = [];
    invalid.scenes.push({
      ...structuredClone(invalid.scenes[0]),
      id: 'scene-demo',
      sourceRefs: [],
      visual: { ...invalid.scenes[0].visual, type: 'demo', assetKey: 'demo-asset' },
      demonstrationReason: '',
    });
    const diagnostics = episodeApi.validateEpisode(project, invalid, { repoRoot: root, assets });

    assert.ok(codes(diagnostics).includes('SOURCE_REQUIRED'));
    assert.ok(codes(diagnostics).includes('DEMONSTRATION_REASON_REQUIRED'));
  });
});

test('detects missing asset keys, changed source files, missing files, and missing headings', () => {
  assert.equal(typeof episodeApi.validateEpisode, 'function', episodeApi.importError?.message);
  withTempRepo((root) => {
    const { project, episode, assets } = fixtures(root);
    const missingAsset = structuredClone(episode);
    missingAsset.scenes[0].visual.assetKey = 'not-in-manifest';
    let diagnostics = episodeApi.validateEpisode(project, missingAsset, { repoRoot: root, assets });
    assert.ok(codes(diagnostics).includes('ASSET_KEY_NOT_FOUND'));

    const staleSource = structuredClone(episode);
    writeFileSync(path.join(root, project.sourceRoot, sourcePath), `${sourceContent}\nAdded text.\n`);
    diagnostics = episodeApi.validateEpisode(project, staleSource, { repoRoot: root, assets });
    assert.ok(codes(diagnostics).includes('SOURCE_CONTENT_CHANGED'));

    const missingFile = structuredClone(episode);
    missingFile.scenes[0].sourceRefs[0].path = 'part-one/missing.md';
    project.episodes[0].sourcePaths.push('part-one/missing.md');
    diagnostics = episodeApi.validateEpisode(project, missingFile, { repoRoot: root, assets });
    assert.ok(codes(diagnostics).includes('SOURCE_NOT_FOUND'));

    const missingHeading = structuredClone(episode);
    missingHeading.scenes[0].sourceRefs[0].heading = 'Removed heading';
    diagnostics = episodeApi.validateEpisode(project, missingHeading, { repoRoot: root, assets });
    assert.ok(codes(diagnostics).includes('SOURCE_HEADING_NOT_FOUND'));
  });
});

test('blocks ready visuals with missing, stale, or inconsistent PPTX and PNG hashes', () => {
  assert.equal(typeof episodeApi.validateEpisode, 'function', episodeApi.importError?.message);
  withTempRepo((root) => {
    const { project, episode, assets } = fixtures(root);
    const invalid = structuredClone(episode);
    invalid.scenes[0].visual.status = 'ready';
    invalid.scenes[0].visual.pptxSha256 = 'a'.repeat(64);
    invalid.scenes[0].visual.exportSha256 = null;
    let diagnostics = episodeApi.validateEpisode(project, invalid, { repoRoot: root, assets });
    assert.ok(codes(diagnostics).includes('READY_VISUAL_HASH_REQUIRED'));

    invalid.scenes[0].visual.exportSha256 = 'b'.repeat(64);
    diagnostics = episodeApi.validateEpisode(project, invalid, { repoRoot: root, assets });
    assert.ok(codes(diagnostics).includes('STALE_PNG_EXPORT'));
  });
});

// Keep this import used so a failing or incomplete source hash fixture is obvious in the test itself.
void readFileSync;

test('accepts the front matter title as an article anchor when the source has no Markdown section headings', () => {
  assert.equal(typeof episodeApi.validateEpisode, 'function', episodeApi.importError?.message);
  withTempRepo((root) => {
    const { project, episode, assets } = fixtures(root);
    const title = '3D球场项目 (三)';
    const source = `+++\ntitle = '${title}'\n+++\n\nA useful fact is documented here.\n`;
    const sourceFile = path.join(root, project.sourceRoot, 'part-three/index.md');
    mkdirSync(path.dirname(sourceFile), { recursive: true });
    writeFileSync(sourceFile, source);
    project.episodes[0].sourcePaths.push('part-three/index.md');
    episode.scenes[0].sourceRefs[0] = {
      path: 'part-three/index.md',
      heading: title,
      claimText: 'A useful fact is documented here.',
      sourceSha256: sha256(source),
    };

    assert.deepEqual(episodeApi.validateEpisode(project, episode, { repoRoot: root, assets }), []);
  });
});

test('does not treat front matter titles or fenced headings as Markdown section anchors', () => {
  assert.equal(typeof episodeApi.validateEpisode, 'function', episodeApi.importError?.message);
  withTempRepo((root) => {
    const { project, episode, assets } = fixtures(root);
    const source = `+++\ntitle = 'Demo article'\n+++\n\n\`\`\`md\n## Intro\n\`\`\`\n\nA useful fact is documented here.\n`;
    writeFileSync(path.join(root, project.sourceRoot, sourcePath), source);
    episode.scenes[0].sourceRefs[0].heading = 'Intro';
    episode.scenes[0].sourceRefs[0].sourceSha256 = sha256(source);

    const diagnostics = episodeApi.validateEpisode(project, episode, { repoRoot: root, assets });

    assert.ok(codes(diagnostics).includes('SOURCE_HEADING_NOT_FOUND'));
  });
});

test('rejects source path traversal before resolving an article path', () => {
  assert.equal(typeof episodeApi.validateEpisode, 'function', episodeApi.importError?.message);
  withTempRepo((root) => {
    const { project, episode, assets } = fixtures(root);
    episode.scenes[0].sourceRefs[0].path = '../demo/part-one/index.md';

    const diagnostics = episodeApi.validateEpisode(project, episode, { repoRoot: root, assets });

    assert.ok(codes(diagnostics).includes('SOURCE_PATH_OUTSIDE_REPO'));
  });
});

test('requires each factual source reference to include an unchanged content hash and an exact claim excerpt', () => {
  assert.equal(typeof episodeApi.validateEpisode, 'function', episodeApi.importError?.message);
  withTempRepo((root) => {
    const { project, episode, assets } = fixtures(root);
    const missingHash = structuredClone(episode);
    delete missingHash.scenes[0].sourceRefs[0].sourceSha256;
    let diagnostics = episodeApi.validateEpisode(project, missingHash, { repoRoot: root, assets });
    assert.ok(codes(diagnostics).includes('SOURCE_HASH_REQUIRED'));

    const unsupportedClaim = structuredClone(episode);
    unsupportedClaim.scenes[0].sourceRefs[0].claimText = 'This text does not exist in the article.';
    diagnostics = episodeApi.validateEpisode(project, unsupportedClaim, { repoRoot: root, assets });
    assert.ok(codes(diagnostics).includes('SOURCE_CLAIM_NOT_FOUND'));
  });
});
