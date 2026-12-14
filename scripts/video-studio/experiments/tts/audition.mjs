import { measure, loudnessFilter } from '../../src/render/loudness.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createLocalTtsProvider } from '../../src/tts/local-provider.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;

export function validateAudition(spec) {
  if (!/^[a-z0-9-]+$/.test(spec.id ?? '') || !nonempty(spec.title)
    || !/^mlx-community\/Qwen3-TTS-12Hz-1\.7B-CustomVoice-(?:4bit|6bit|8bit|bf16)$/.test(spec.model ?? '')
    || !/^[0-9a-f]{40}$/.test(spec.revision ?? '') || !nonempty(spec.speaker)
    || !Number.isInteger(spec.seed) || spec.seed < 0
    || !Array.isArray(spec.segments) || spec.segments.length === 0
    || spec.segments.some((s) => !nonempty(s.text) || !nonempty(s.instruct)
      || !Number.isInteger(s.pauseAfterMs) || s.pauseAfterMs < 0 || s.pauseAfterMs > 2000)) {
    throw new Error('Invalid audition: require a pinned 1.7B CustomVoice, speaker, seed and directed text segments with pauses of 0–2000 ms.');
  }
}

export function parseAuditionArgs(argv) {
  const options = { config: null, downloader: 'huggingface' };
  const flags = new Map([
    ['--config', 'config'], ['--downloader', 'downloader'], ['--model-dir', 'modelDir'],
    ['--aria2-rpc-url', 'aria2RpcUrl'], ['--aria2-dir', 'aria2Dir'],
    ['--aria2-local-dir', 'aria2LocalDir'], ['--aria2-secret-env', 'aria2SecretEnv'],
    ['--download-timeout-seconds', 'downloadTimeoutSeconds'],
  ]);
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument.startsWith('--')) {
      const key = flags.get(argument);
      if (!key) throw new Error(`Unknown option: ${argument}`);
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${argument}`);
      if (key === 'config' && options.config) throw new Error('Specify the config only once');
      options[key] = value;
      continue;
    }
    if (options.config) throw new Error(`Unexpected argument: ${argument}`);
    options.config = argument;
  }
  if (!['huggingface', 'aria2', 'local'].includes(options.downloader)) {
    throw new Error('--downloader must be huggingface, aria2 or local');
  }
  if (options.downloader === 'aria2'
    && (!options.aria2RpcUrl || !options.aria2Dir || !options.modelDir)) {
    throw new Error('aria2 mode requires --aria2-rpc-url, --aria2-dir and --model-dir');
  }
  if (options.downloader === 'local' && !options.modelDir) {
    throw new Error('local mode requires --model-dir');
  }
  if (options.downloadTimeoutSeconds !== undefined
    && (!/^\d+$/.test(options.downloadTimeoutSeconds) || Number(options.downloadTimeoutSeconds) < 1)) {
    throw new Error('--download-timeout-seconds must be a positive integer');
  }
  return options;
}

export function concatFilter(segments) {
  return segments.map((segment, index) => `[${index}:a]aresample=48000${index < segments.length - 1 && segment.pauseAfterMs ? `,apad=pad_dur=${segment.pauseAfterMs / 1000}` : ''}[s${index}]`).join(';')
    + `;${segments.map((_, index) => `[s${index}]`).join('')}concat=n=${segments.length}:v=0:a=1[out]`;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
  if (result.error || result.status !== 0) throw new Error(`${command} failed: ${result.error?.message ?? result.stderr ?? `exit ${result.status}`}`);
  return result;
}

function joinAndNormalize(directory, prefix, segments, destination) {
  const raw = path.join(directory, `${prefix}-joined.wav`);
  run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
    ...segments.flatMap((_, index) => ['-i', path.join(directory, `${prefix}-${String(index + 1).padStart(2, '0')}.wav`)]),
    '-filter_complex', concatFilter(segments), '-map', '[out]', '-c:a', 'pcm_s16le', raw]);
  const stats = measure(raw);
  const filter = loudnessFilter(stats);
  run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', raw, '-af', filter, '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', destination]);
  const output = measure(destination);
  if (Math.abs(Number(output.input_i) + 16) > 1 || Number(output.input_tp) > -1.0) {
    throw new Error(`Normalized audio failed QC: LUFS=${output.input_i}, dBTP=${output.input_tp}`);
  }
  const probe = JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', destination]).stdout);
  const stream = probe.streams.find((s) => s.codec_type === 'audio');
  if (stream?.codec_name !== 'pcm_s16le' || stream.channels !== 1 || stream.sample_rate !== '48000') throw new Error('Unexpected audition WAV format');
  return { durationMs: Math.round(Number(probe.format.duration) * 1000), lufs: Number(output.input_i), truePeakDb: Number(output.input_tp), sha256: createHash('sha256').update(readFileSync(destination)).digest('hex') };
}

const escapeHtml = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function listeningPage(spec) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(spec.title)}</title><style>
body{margin:0;background:#101827;color:#e9eef5;font-family:system-ui,sans-serif;line-height:1.7}main{max-width:780px;margin:6vh auto;padding:24px}h1{font-size:30px;line-height:1.3}article{background:#1b293d;border-radius:16px;padding:22px;margin:20px 0}audio{width:100%}small{color:#a4b4cb}p{font-size:18px}.tag{color:#7dd3b2;font-size:14px}button{padding:8px 14px;background:#244938;color:white;border:0;border-radius:6px;cursor:pointer}details{margin:24px 0}
</style><main><div class="tag">COCOSTENNIS · 旁白试听</div><h1>${escapeHtml(spec.title)}</h1>
<p>同一份文案、相同分段与附加停顿、统一响度。请比较语气起伏、清晰度，以及是否愿意继续听。</p>
<article><h2>A · 当前声音（MeloTTS）</h2><audio controls preload="metadata" src="A-melo.wav"></audio><small>当前样片所用的本地模型。</small></article>
<article><h2>B · 新声音（Qwen3-TTS）</h2><audio controls preload="metadata" src="B-qwen.wav"></audio><small>固定 ${escapeHtml(spec.speaker)} 声线，每段设置语气指令。</small></article>
<details open><summary>朗读文案</summary>${spec.segments.map((s) => `<p>${escapeHtml(s.text)}</p>`).join('')}</details>
<details><summary>B 的分段语气</summary>${spec.segments.map((s, i) => `<p>${i + 1}. ${escapeHtml(s.instruct)}</p>`).join('')}</details>
<small>两版均为合成语音。生成记录见同目录 report.json；这里只做声音试听，原样片继续单独修改。</small>
<script>document.querySelectorAll('audio').forEach(a=>a.addEventListener('play',()=>document.querySelectorAll('audio').forEach(b=>{if(b!==a)b.pause()})))</script></main></html>`;
}

async function main(argv = process.argv.slice(2)) {
  const options = parseAuditionArgs(argv);
  const specPath = options.config ? path.resolve(process.cwd(), options.config) : path.join(here, 'cocostennis-opening.json');
  const spec = JSON.parse(readFileSync(specPath, 'utf8'));
  validateAudition(spec);
  const runtime = path.join(repoRoot, '.cache/video-studio/runtimes/mlx-tts');
  const parent = path.join(repoRoot, '.cache/video-studio/voice-auditions');
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(path.join(parent, `${spec.id}-`));
  writeFileSync(path.join(directory, 'config.json'), JSON.stringify(spec, null, 2) + '\n');
  console.log(`Audition: ${directory}`);
  const provider = createLocalTtsProvider({ repoRoot });
  for (let i = 0; i < spec.segments.length; i++) {
    console.log(`Melo segment ${i + 1}/${spec.segments.length}`);
    await provider.synthesize({ text: spec.segments[i].text, outputPath: path.relative(repoRoot, path.join(directory, `melo-${String(i + 1).padStart(2, '0')}.wav`)), voice: { speakerId: 0, speed: 1 } });
  }
  const started = Date.now();
  const pythonArgs = ['--python', '3.12', '--group', 'video-tts', 'python',
    path.join(here, 'synthesize-qwen.py'), '--config', path.join(directory, 'config.json'),
    '--output', directory, '--model-cache', path.join(repoRoot, '.cache/video-studio/models/huggingface'),
    '--downloader', options.downloader];
  const forwarded = [
    ['--model-dir', options.modelDir], ['--aria2-rpc-url', options.aria2RpcUrl],
    ['--aria2-dir', options.aria2Dir], ['--aria2-local-dir', options.aria2LocalDir],
    ['--aria2-secret-env', options.aria2SecretEnv],
    ['--download-timeout-seconds', options.downloadTimeoutSeconds],
  ];
  for (const [flag, value] of forwarded) if (value !== undefined) pythonArgs.push(flag, value);
  run(path.join(repoRoot, 'scripts/uv-run.sh'), pythonArgs, {
    stdio: 'inherit', env: { ...process.env, UV_PROJECT_ENVIRONMENT: runtime },
  });
  const variants = {};
  for (const [prefix, name] of [['melo', 'A-melo'], ['qwen', 'B-qwen']]) {
    variants[name] = joinAndNormalize(directory, prefix, spec.segments, path.join(directory, `${name}.wav`));
    run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', path.join(directory, `${name}.wav`), '-c:a', 'aac', '-b:a', '192k', path.join(directory, `${name}.m4a`)]);
  }
  const report = { createdAt: new Date().toISOString(), spec, qwen: JSON.parse(readFileSync(path.join(directory, 'qwen-generation.json'), 'utf8')), variants, qwenWallTimeMs: Date.now() - started, subjectiveReview: 'pending' };
  writeFileSync(path.join(directory, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  writeFileSync(path.join(directory, 'index.html'), listeningPage(spec));
  console.log(JSON.stringify({ directory, variants }, null, 2));
  console.log(`Open: ${path.join(directory, 'index.html')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
