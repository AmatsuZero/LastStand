// An original 96 bpm cue. Render from the score so previews need no external music file.
export function makeMusicBed(durationMs) {
  const rate = 24000;
  const samples = new Float32Array(Math.round(rate * durationMs / 1000));
  const beat = 60 / 96;
  const chords = [
    [38, 57, 60, 65, 76], [34, 53, 57, 62, 72],
    [41, 53, 57, 60, 67], [36, 55, 62, 64, 69],
  ];
  function note(at, midi, beats, gain, attack, decay) {
    const start = Math.round(at * beat * rate);
    const length = Math.round(beats * beat * rate);
    const omega = 2 * Math.PI * 440 * 2 ** ((midi - 69) / 12) / rate;
    for (let i = 0; i < length && start + i < samples.length; i++) {
      const env = Math.min(1, i / (rate * attack), (length - i) / (rate * 0.15));
      const wave = Math.sin(omega * i) + 0.19 * Math.sin(omega * 2.003 * i);
      samples[start + i] += gain * env * Math.exp(-decay * i / rate) * wave;
    }
  }
  for (let bar = 0; bar * 4 * beat < durationMs / 1000; bar++) {
    const chord = chords[bar % chords.length];
    const start = bar * 4;
    // Soft sustained keys, a muted bass pulse, and a sparse answering phrase.
    for (const pitch of chord.slice(1)) note(start, pitch, 4.35, 0.007, 0.28, 0.4);
    note(start, chord[0], 2.1, 0.026, 0.018, 1.8);
    note(start + 2.5, chord[0] + 12, 1.3, 0.014, 0.02, 2);
    const phrase = [[1, 3], [1.75, 2], [3.5, 4]];
    if (bar % 4 !== 3) {
      for (const [offset, voice] of phrase.slice(0, bar % 2 ? 2 : 3)) {
        const pitch = chord[voice] + (bar % 8 < 4 ? 0 : 12);
        note(start + offset, pitch, 1.8, 0.019, 0.012, 3.8);
        note(start + offset + 0.75, pitch, 1.25, 0.005, 0.018, 4);
      }
    }
  }
  const wav = Buffer.alloc(44 + samples.length * 2);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    const fade = Math.min(1, i / rate, (samples.length - i) / (2 * rate));
    wav.writeInt16LE(Math.round(samples[i] * fade * 32767), 44 + i * 2);
  }
  return wav;
}
