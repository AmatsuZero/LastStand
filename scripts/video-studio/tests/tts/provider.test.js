import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

let providerApi;
try {
  providerApi = await import('../../src/tts/local-provider.js');
} catch (error) {
  providerApi = { importError: error };
}

async function withTempRepo(run) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'video-studio-tts-'));
  mkdirSync(path.join(root, '.cache/video-studio'), { recursive: true });
  try {
    return await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function makePcmWave(samples, sampleRate) {
  const dataSize = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]));
    buffer.writeInt16LE(Math.round(sample * 32767), 44 + index * 2);
  }
  return buffer;
}

function fakeProvider(root, { audio = { samples: new Float32Array(3200).fill(0.1), sampleRate: 16000 }, engineError, invalidWave = false } = {}) {
  let engineLoads = 0;
  const provider = providerApi.createLocalTtsProvider({
    repoRoot: root,
    modelDir: path.join(root, '.cache/video-studio/models/vits'),
    engineFactory: async () => {
      engineLoads += 1;
      return {
        generateAsync: async () => {
          if (engineError) throw engineError;
          return audio;
        },
      };
    },
    writeAudio: async (filePath, generated) => {
      writeFileSync(filePath, invalidWave ? Buffer.from('invalid') : makePcmWave(generated.samples, generated.sampleRate));
    },
  });
  return { provider, get engineLoads() { return engineLoads; } };
}

test('rejects empty narration before loading the local model', async () => {
  assert.equal(typeof providerApi.createLocalTtsProvider, 'function', providerApi.importError?.message);
  await withTempRepo(async (root) => {
    const fake = fakeProvider(root);
    await assert.rejects(
      fake.provider.synthesize({ text: '   ', outputPath: '.cache/video-studio/demo/voice.wav' }),
      (error) => error.code === 'TTS_TEXT_REQUIRED',
    );
    assert.equal(fake.engineLoads, 0);
  });
});

test('rejects output outside the video-studio cache before loading the local model', async () => {
  assert.equal(typeof providerApi.createLocalTtsProvider, 'function', providerApi.importError?.message);
  await withTempRepo(async (root) => {
    const fake = fakeProvider(root);
    await assert.rejects(
      fake.provider.synthesize({ text: '旁白', outputPath: 'artifacts/voice.wav' }),
      (error) => error.code === 'TTS_OUTPUT_OUTSIDE_CACHE',
    );
    assert.equal(fake.engineLoads, 0);
  });
});

test('defaults to the extracted model directory used by the local cache', async () => {
  assert.equal(typeof providerApi.createLocalTtsProvider, 'function', providerApi.importError?.message);
  await withTempRepo(async (root) => {
    const modelDir = path.join(root, '.cache/video-studio/models/unpack/vits-melo-tts-zh_en');
    mkdirSync(modelDir, { recursive: true });
    let selectedModelDir;
    const provider = providerApi.createLocalTtsProvider({
      repoRoot: root,
      engineFactory: async ({ modelDir: selected }) => {
        selectedModelDir = selected;
        return {
          generateAsync: async () => ({ samples: new Float32Array(160), sampleRate: 16000 }),
          writeAudio: async (filePath, audio) => writeFileSync(filePath, makePcmWave(audio.samples, audio.sampleRate)),
        };
      },
    });
    await provider.synthesize({ text: '测试本地模型目录', outputPath: '.cache/video-studio/demo/voice.wav' });
    assert.equal(selectedModelDir, modelDir);
  });
});

test('writes a verified mono WAV and returns measured duration and SHA-256', async () => {
  assert.equal(typeof providerApi.createLocalTtsProvider, 'function', providerApi.importError?.message);
  await withTempRepo(async (root) => {
    const fake = fakeProvider(root);
    const result = await fake.provider.synthesize({
      text: '先搭建球场几何，再逐步加入看台与灯光。',
      outputPath: '.cache/video-studio/demo/voice.wav',
      voice: { speakerId: 0, speed: 1 },
    });
    const bytes = readFileSync(path.join(root, '.cache/video-studio/demo/voice.wav'));
    assert.equal(result.sampleRateHz, 16000);
    assert.equal(result.channels, 1);
    assert.equal(result.durationMs, 200);
    assert.equal(result.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(result.outputPath, path.join(realpathSync(root), '.cache/video-studio/demo/voice.wav'));
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
    assert.equal(readdirSync(path.dirname(result.outputPath)).filter((name) => name.endsWith('.partial')).length, 0);
  });
});

test('wraps model errors with a stable diagnostic and preserves the cause', async () => {
  assert.equal(typeof providerApi.createLocalTtsProvider, 'function', providerApi.importError?.message);
  await withTempRepo(async (root) => {
    const failure = new Error('native runtime unavailable');
    const fake = fakeProvider(root, { engineError: failure });
    await assert.rejects(
      fake.provider.synthesize({ text: '旁白', outputPath: '.cache/video-studio/demo/voice.wav' }),
      (error) => error.code === 'TTS_ENGINE_FAILED' && error.cause === failure,
    );
    assert.deepEqual(readdirSync(path.join(root, '.cache/video-studio/demo')).filter((name) => name.endsWith('.wav')), []);
  });
});

test('rejects malformed WAV output and removes the temporary file', async () => {
  assert.equal(typeof providerApi.createLocalTtsProvider, 'function', providerApi.importError?.message);
  await withTempRepo(async (root) => {
    const fake = fakeProvider(root, { invalidWave: true });
    await assert.rejects(
      fake.provider.synthesize({ text: '旁白', outputPath: '.cache/video-studio/demo/voice.wav' }),
      (error) => error.code === 'TTS_WAVE_INVALID',
    );
    assert.deepEqual(readdirSync(path.join(root, '.cache/video-studio/demo')), []);
  });
});
