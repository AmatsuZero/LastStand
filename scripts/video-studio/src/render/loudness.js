import { spawnSync } from 'node:child_process';

export function measure(file) {
  const { stderr, error, status } = spawnSync('ffmpeg', [
    '-hide_banner', '-nostats', '-i', file, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=9:print_format=json', '-f', 'null', '-',
  ], { encoding: 'utf8', timeout: 120000 });
  if (status !== 0) throw new Error(`FFmpeg loudness measurement failed: ${error?.message ?? stderr}`);
  const json = stderr.match(/\{\s*"input_i"[\s\S]*?\}/)?.[0];
  if (!json) throw new Error(`FFmpeg did not report loudness for ${file}`);
  const stats = JSON.parse(json);
  if (![stats.input_i, stats.input_tp, stats.input_lra, stats.input_thresh, stats.target_offset].every((v) => Number.isFinite(Number(v)))) {
    throw new Error(`Non-finite loudness measurement for ${file}`);
  }
  return stats;
}

export function loudnessFilter(stats) {
  return `loudnorm=I=-16:TP=-1.5:LRA=9:measured_I=${stats.input_i}:measured_TP=${stats.input_tp}:measured_LRA=${stats.input_lra}:measured_thresh=${stats.input_thresh}:offset=${stats.target_offset}:linear=true`;
}
