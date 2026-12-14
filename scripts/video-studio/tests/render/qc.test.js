import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectRender } from '../../src/render/qc.js';

const episode = {
  id: 'episode-01',
  scenes: [
    { id: 'scene-one', durationMs: 1000, captions: [{ text: 'One', startMs: 0, endMs: 1000 }] },
    { id: 'scene-two', durationMs: 1000, captions: [{ text: 'Two', startMs: 0, endMs: 1000 }] },
  ],
};
const project = { defaults: { width: 108, height: 192, fps: 30 } };
const validProbe = {
  streams: [
    { codec_type: 'video', codec_name: 'h264', width: 108, height: 192, pix_fmt: 'yuv420p', avg_frame_rate: '30/1' },
    { codec_type: 'audio', codec_name: 'aac', sample_rate: '44100', channels: 1 },
  ],
  format: { duration: '2.000' },
};

function fixture(runProcess = () => ({ status: 0, stdout: JSON.stringify(validProbe), stderr: '' })) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'video-studio-qc-'));
  const outputPath = path.join(root, 'render.mp4');
  writeFileSync(outputPath, 'synthetic mp4');
  return { root, outputPath, inspect: (overrides = {}) => inspectRender({
    project, episode, assets: {}, outputPath, runProcess, ...overrides,
  }) };
}

test('QC accepts H.264 portrait video with AAC audio, bounded peak, no long black frames, and matching duration', () => {
  const state = fixture((command) => command === 'ffprobe'
    ? { status: 0, stdout: JSON.stringify(validProbe), stderr: '' }
    : { status: 0, stdout: '', stderr: 'max_volume: -3.0 dB\n' });
  try {
    assert.deepEqual(state.inspect(), []);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('QC reports codec, frame size, missing audio, and duration mismatches', () => {
  const brokenProbe = {
    streams: [{ codec_type: 'video', codec_name: 'mpeg4', width: 192, height: 108, pix_fmt: 'yuv420p', avg_frame_rate: '25/1' }],
    format: { duration: '3.2' },
  };
  const state = fixture((command) => command === 'ffprobe'
    ? { status: 0, stdout: JSON.stringify(brokenProbe), stderr: '' }
    : { status: 0, stdout: '', stderr: 'max_volume: -3.0 dB\n' });
  try {
    const diagnostics = state.inspect();
    const codes = diagnostics.map(({ code }) => code);
    assert.ok(codes.includes('VIDEO_CODEC_INVALID'));
    assert.ok(codes.includes('VIDEO_DIMENSIONS_MISMATCH'));
    assert.ok(codes.includes('AUDIO_STREAM_MISSING'));
    assert.ok(codes.includes('DURATION_MISMATCH'));
    assert.ok(diagnostics.some(({ field }) => field.includes('scene-one')));
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('QC reports excessive audio peak and black frames with the affected scene and timestamp', () => {
  const state = fixture((command) => command === 'ffprobe'
    ? { status: 0, stdout: JSON.stringify(validProbe), stderr: '' }
    : { status: 0, stdout: '', stderr: '[blackdetect @ 0xabc] black_start:1.05 black_end:1.8 black_duration:0.75\nmax_volume: 0.2 dB\n' });
  try {
    const diagnostics = state.inspect();
    assert.ok(diagnostics.some(({ code }) => code === 'AUDIO_PEAK_TOO_HIGH' && /0\.2/.test(`${diagnostics.find((item) => item.code === 'AUDIO_PEAK_TOO_HIGH').message}`)));
    assert.ok(diagnostics.some(({ code, field }) => code === 'BLACK_FRAME_DETECTED' && /scene-two/.test(field) && /1\.05/.test(field)));
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('QC flags captions extending beyond a scene and missing/corrupt render diagnostics', () => {
  const invalidEpisode = structuredClone(episode);
  invalidEpisode.scenes[0].captions[0].endMs = 1500;
  const state = fixture((command) => command === 'ffprobe'
    ? { status: 0, stdout: JSON.stringify(validProbe), stderr: '' }
    : { status: 0, stdout: '', stderr: 'max_volume: -4 dB\n' });
  try {
    assert.ok(state.inspect({ episode: invalidEpisode }).some(({ code }) => code === 'CAPTION_TIMING_INVALID'));
    assert.ok(state.inspect({ outputPath: path.join(state.root, 'missing.mp4') }).some(({ code }) => code === 'RENDER_FILE_MISSING'));
    assert.ok(state.inspect({ runProcess: () => ({ status: 1, stdout: '', stderr: 'probe failed' }) }).some(({ code }) => code === 'MEDIA_PROBE_FAILED'));
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});
