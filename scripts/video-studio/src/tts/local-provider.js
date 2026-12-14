import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliError } from '../errors.js';
import { createTtsProvider } from './provider.js';

const CACHE_PARTS = ['.cache', 'video-studio'];
const MODEL_PARTS = [...CACHE_PARTS, 'models'];
const DEFAULT_MODEL_DIR = 'vits-melo-tts-zh_en';
const DEFAULT_THREADS = 2;

function defaultModelDir(repoRoot) {
  const extracted = path.join(repoRoot, ...MODEL_PARTS, 'unpack', DEFAULT_MODEL_DIR);
  if (existsSync(extracted)) return extracted;
  return path.join(repoRoot, ...MODEL_PARTS, DEFAULT_MODEL_DIR);
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  );
}

function fail(code, message, cause) {
  return new CliError(message, { code, exitCode: 2, cause });
}

function ensureDirectory(root, segments) {
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    if (existsSync(current)) {
      let details;
      try {
        details = lstatSync(current);
      } catch (cause) {
        throw fail('TTS_CACHE_UNAVAILABLE', `Cannot inspect TTS cache path: ${current}`, cause);
      }
      if (details.isSymbolicLink() || !details.isDirectory()) {
        throw fail('TTS_OUTPUT_OUTSIDE_CACHE', `TTS cache path must be a real directory: ${current}`);
      }
    } else {
      try {
        mkdirSync(current);
      } catch (cause) {
        throw fail('TTS_CACHE_UNAVAILABLE', `Cannot create TTS cache directory: ${current}`, cause);
      }
    }
  }
  return current;
}

function resolveOutputPath(repoRoot, outputPath) {
  if (
    typeof outputPath !== 'string'
    || outputPath.trim() === ''
    || path.isAbsolute(outputPath)
    || path.win32.isAbsolute(outputPath)
  ) {
    throw fail('TTS_OUTPUT_OUTSIDE_CACHE', 'TTS outputPath must be relative to .cache/video-studio.');
  }

  const normalized = outputPath.replaceAll('\\', '/');
  const segments = normalized.split('/');
  if (
    segments.length < CACHE_PARTS.length + 2
    || !CACHE_PARTS.every((segment, index) => segments[index] === segment)
    || segments.some((segment) => segment === '' || segment === '.' || segment === '..')
    || path.extname(normalized).toLowerCase() !== '.wav'
  ) {
    throw fail('TTS_OUTPUT_OUTSIDE_CACHE', 'TTS outputPath must name a WAV file inside .cache/video-studio.');
  }

  let realRepoRoot;
  try {
    realRepoRoot = realpathSync(repoRoot);
  } catch (cause) {
    throw fail('TTS_CACHE_UNAVAILABLE', `Repository root is not accessible: ${repoRoot}`, cause);
  }

  const cacheRoot = ensureDirectory(realRepoRoot, CACHE_PARTS);
  const cacheRelative = segments.slice(CACHE_PARTS.length);
  const fileName = cacheRelative.pop();
  const outputDirectory = ensureDirectory(cacheRoot, cacheRelative);
  const absolutePath = path.join(outputDirectory, fileName);

  if (!isWithin(cacheRoot, absolutePath)) {
    throw fail('TTS_OUTPUT_OUTSIDE_CACHE', 'TTS outputPath resolves outside .cache/video-studio.');
  }
  if (existsSync(absolutePath)) {
    try {
      const details = lstatSync(absolutePath);
      if (details.isSymbolicLink() || !details.isFile()) {
        throw fail('TTS_OUTPUT_OUTSIDE_CACHE', `TTS output must be a regular file: ${absolutePath}`);
      }
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw fail('TTS_CACHE_UNAVAILABLE', `Cannot inspect TTS output path: ${absolutePath}`, error);
    }
  }

  return absolutePath;
}

export function readPcmWave(filePath) {
  let bytes;
  try {
    bytes = readFileSync(filePath);
  } catch (cause) {
    throw fail('TTS_WAVE_INVALID', `Cannot read generated WAV file: ${filePath}`, cause);
  }

  const invalid = () => fail('TTS_WAVE_INVALID', `Generated audio is not a valid mono PCM WAV file: ${filePath}`);
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    throw invalid();
  }

  const riffEnd = bytes.readUInt32LE(4) + 8;
  if (riffEnd > bytes.length || riffEnd < 44) throw invalid();

  let format;
  let dataLength;
  let cursor = 12;
  while (cursor + 8 <= riffEnd) {
    const chunkId = bytes.toString('ascii', cursor, cursor + 4);
    const chunkLength = bytes.readUInt32LE(cursor + 4);
    const contentStart = cursor + 8;
    const contentEnd = contentStart + chunkLength;
    if (contentEnd > riffEnd) throw invalid();

    if (chunkId === 'fmt ') {
      if (chunkLength < 16) throw invalid();
      format = {
        encoding: bytes.readUInt16LE(contentStart),
        channels: bytes.readUInt16LE(contentStart + 2),
        sampleRateHz: bytes.readUInt32LE(contentStart + 4),
        blockAlign: bytes.readUInt16LE(contentStart + 12),
        bitsPerSample: bytes.readUInt16LE(contentStart + 14),
      };
    } else if (chunkId === 'data') {
      dataLength = chunkLength;
    }

    cursor = contentEnd + (chunkLength % 2);
  }

  if (
    !format
    || dataLength === undefined
    || format.encoding !== 1
    || format.channels !== 1
    || format.sampleRateHz < 1
    || format.bitsPerSample !== 16
    || format.blockAlign !== 2
    || dataLength === 0
    || dataLength % format.blockAlign !== 0
  ) {
    throw invalid();
  }

  const durationMs = Math.round((dataLength / format.blockAlign / format.sampleRateHz) * 1000);
  if (durationMs < 1) throw invalid();
  return {
    bytes,
    durationMs,
    sampleRateHz: format.sampleRateHz,
    channels: format.channels,
  };
}

async function createSherpaEngine(modelDir, numThreads) {
  const modelPath = path.join(modelDir, 'model.onnx');
  const tokensPath = path.join(modelDir, 'tokens.txt');
  const lexiconPath = path.join(modelDir, 'lexicon.txt');
  const requiredFiles = [modelPath, tokensPath, lexiconPath];
  const missing = requiredFiles.find((filePath) => !existsSync(filePath));
  if (missing) {
    throw fail('TTS_MODEL_UNAVAILABLE', `Required local TTS model file is missing: ${missing}`);
  }

  let sherpa;
  try {
    const module = await import('sherpa-onnx-node');
    sherpa = module.default ?? module;
  } catch (cause) {
    throw fail('TTS_ENGINE_UNAVAILABLE', 'Cannot load the local sherpa-onnx-node runtime.', cause);
  }

  const ruleFsts = ['date.fst', 'phone.fst', 'number.fst']
    .map((name) => path.join(modelDir, name))
    .filter((filePath) => existsSync(filePath))
    .join(',');

  let tts;
  try {
    tts = await sherpa.OfflineTts.createAsync({
      model: {
        vits: { model: modelPath, tokens: tokensPath, lexicon: lexiconPath },
      },
      ruleFsts,
      maxNumSentences: 1,
      numThreads,
      provider: 'cpu',
    });
  } catch (cause) {
    throw fail('TTS_ENGINE_UNAVAILABLE', 'Cannot initialize the local sherpa-onnx model.', cause);
  }

  return {
    generateAsync: (request) => tts.generateAsync(request),
    writeAudio: (filePath, audio) => sherpa.writeWave(filePath, audio),
  };
}

/**
 * Create an offline TTS provider backed by sherpa-onnx-node.
 *
 * @param {{repoRoot: string, modelDir?: string, numThreads?: number, engineFactory?: Function, writeAudio?: Function}} options
 */
export function createLocalTtsProvider({
  repoRoot,
  modelDir = defaultModelDir(repoRoot),
  numThreads = DEFAULT_THREADS,
  engineFactory = ({ modelDir: selectedModelDir, numThreads: selectedThreadCount }) => createSherpaEngine(selectedModelDir, selectedThreadCount),
  writeAudio,
}) {
  let enginePromise;
  const loadEngine = () => {
    if (!enginePromise) {
      enginePromise = Promise.resolve().then(() => engineFactory({ modelDir, numThreads }));
      enginePromise.catch(() => { enginePromise = undefined; });
    }
    return enginePromise;
  };

  return createTtsProvider(async ({ text, outputPath, voice = {} } = {}) => {
    if (typeof text !== 'string' || text.trim() === '') {
      throw fail('TTS_TEXT_REQUIRED', 'Narration text must be a non-empty string.');
    }

    const absolutePath = resolveOutputPath(repoRoot, outputPath);
    const speakerId = voice.speakerId ?? 0;
    const speed = voice.speed ?? 1;
    if (!Number.isInteger(speakerId) || speakerId < 0 || !Number.isFinite(speed) || speed <= 0) {
      throw fail('TTS_VOICE_INVALID', 'Voice requires a non-negative integer speakerId and a positive speed.');
    }

    const temporaryPath = `${absolutePath}.${process.pid}.${randomUUID()}.partial`;
    try {
      const engine = await loadEngine();
      const audio = await engine.generateAsync({ text: text.trim(), sid: speakerId, speed });
      if (!(audio?.samples instanceof Float32Array) || !Number.isInteger(audio.sampleRate) || audio.sampleRate < 1) {
        throw fail('TTS_AUDIO_INVALID', 'The local TTS engine returned an invalid audio buffer.');
      }

      const audioWriter = writeAudio ?? engine.writeAudio;
      if (typeof audioWriter !== 'function') {
        throw fail('TTS_ENGINE_UNAVAILABLE', 'The local TTS engine does not provide a WAV writer.');
      }
      const writeResult = await audioWriter(temporaryPath, { samples: audio.samples, sampleRate: audio.sampleRate });
      if (writeResult === false) throw fail('TTS_ENGINE_FAILED', 'The local TTS engine could not write the WAV file.');

      const wave = readPcmWave(temporaryPath);
      renameSync(temporaryPath, absolutePath);
      return {
        outputPath: absolutePath,
        durationMs: wave.durationMs,
        sampleRateHz: wave.sampleRateHz,
        channels: wave.channels,
        sha256: createHash('sha256').update(wave.bytes).digest('hex'),
      };
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw fail('TTS_ENGINE_FAILED', `Local TTS synthesis failed: ${error.message}`, error);
    } finally {
      try {
        unlinkSync(temporaryPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw fail('TTS_TEMP_CLEANUP_FAILED', `Cannot remove temporary TTS output: ${temporaryPath}`, error);
      }
    }
  });
}
