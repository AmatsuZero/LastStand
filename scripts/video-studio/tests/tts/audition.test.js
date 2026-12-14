import assert from 'node:assert/strict';
import test from 'node:test';
import { validateAudition, parseAuditionArgs, concatFilter, listeningPage } from '../../experiments/tts/audition.mjs';

const spec = () => ({
  id: 'opening', title: 'Opening', model: 'mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit',
  revision: 'a'.repeat(40), speaker: 'Vivian', seed: 42,
  segments: [{ text: '球场怎么搭建？', instruct: '自然好奇', pauseAfterMs: 200 }, { text: '先看这个问题。', instruct: '认真解释', pauseAfterMs: 0 }],
});

test('audition requires a pinned instruction-capable model and directed nonempty text', () => {
  assert.doesNotThrow(() => validateAudition(spec()));
  for (const override of [
    { revision: 'main' }, { model: 'mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16' },
    { id: '../elsewhere' }, { segments: [] }, { seed: -1 },
    { segments: [{ text: ' ', instruct: '好奇', pauseAfterMs: 0 }] },
    { segments: [{ text: '球场', instruct: '', pauseAfterMs: 0 }] },
    { segments: [{ text: '球场', instruct: '好奇', pauseAfterMs: -100 }] },
  ]) assert.throws(() => validateAudition({ ...spec(), ...override }));
});

test('both voices receive the same per-segment padding and sample rate', () => {
  const filter = concatFilter(spec().segments);
  assert.match(filter, /\[0:a\]aresample=48000,apad=pad_dur=0\.2\[s0\]/);
  assert.match(filter, /\[1:a\]aresample=48000\[s1\]/);
  assert.match(filter, /\[s0\]\[s1\]concat=n=2:v=0:a=1\[out\]/);
});

test('audition keeps Hugging Face as the default and validates aria2 arguments', () => {
  assert.deepEqual(parseAuditionArgs([]), { config: null, downloader: 'huggingface' });
  assert.deepEqual(parseAuditionArgs(['custom.json']), { config: 'custom.json', downloader: 'huggingface' });
  assert.deepEqual(parseAuditionArgs([
    '--downloader', 'aria2', '--aria2-rpc-url', 'http://localhost:6800/jsonrpc',
    '--aria2-dir', '/downloads/model', '--model-dir', '/tmp/model',
  ]), {
    config: null, downloader: 'aria2', aria2RpcUrl: 'http://localhost:6800/jsonrpc',
    aria2Dir: '/downloads/model', modelDir: '/tmp/model',
  });
  assert.throws(() => parseAuditionArgs(['--downloader', 'aria2']), /requires --aria2-rpc-url/);
  assert.throws(() => parseAuditionArgs(['--unknown']), /Unknown option/);
});

test('listening page contains two local players and escapes text from the spec', () => {
  const page = listeningPage({ ...spec(), title: '<script>alert(1)</script>' });
  assert.match(page, /&lt;script&gt;/);
  assert.doesNotMatch(page, /<script>alert/);
  assert.match(page, /src="A-melo\.wav"/);
  assert.match(page, /src="B-qwen\.wav"/);
  assert.match(page, /球场怎么搭建？/);
  assert.match(page, /先看这个问题。/);
});
