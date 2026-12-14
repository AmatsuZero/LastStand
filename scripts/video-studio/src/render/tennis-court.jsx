import React from 'react';
import { useCurrentFrame, useVideoConfig } from 'remotion';

// Illustrate a rally independently of the captured, on-device GIFs.
export function TennisCourt() {
  const { fps } = useVideoConfig();
  const t = useCurrentFrame() / fps;
  const leg = Math.floor(t / 1.55);
  const phase = (t / 1.55) % 1;
  const hits = [[287, 687], [672, 173], [827, 687], [380, 173]];
  const [x, y] = hits[leg % hits.length];
  const [x2, y2] = hits[(leg + 1) % hits.length];
  const bx = x + (x2 - x) * phase;
  const by = y + (y2 - y) * phase;
  const rise = 480 * phase * (1 - phase);
  const draw = Math.min(1, t / 0.85);
  const follow = Math.sin(Math.PI * phase / 2) ** 2;
  const nextX = hits[(leg + 2) % hits.length][0];
  const receivers = leg % 2 === 0 ? [x + follow * (nextX - x), x2] : [x2, x + follow * (nextX - x)];
  return <svg width="1080" height="870" viewBox="0 0 1080 870"
    style={{ transform: `scale(${1 + 0.045 * Math.min(t / 5, 1)})` }}>
    <path d="M210 50H870L1140 848H-60Z" fill="#116962"/>
    <path d="M271 127H809L994 740H86Z" fill="#187f9c" />
    <g stroke="#dcf5e7" strokeWidth="5" fill="none" strokeLinejoin="round"
      strokeDasharray="1" strokeDashoffset={1 - draw}>
      <path pathLength="1" d="M271 127H809L994 740H86Z"/>
      <path pathLength="1" d="M335 127L194 740M745 127L886 740"/>
      <path pathLength="1" d="M314 217H766M228 593H852M540 217V593"/>
    </g>
    <path d="M165 357H915V406H165Z" fill="#062f3a" opacity=".75"/>
    {Array.from({length: 47}, (_, i) =>
      <path key={i} d={`M${172 + 16 * i} 357v49`} stroke="#8bc2bf" opacity=".35" strokeWidth="2"/>)}
    <path d="M165 405V351M915 405V351M165 357H915" stroke="#edf9f6" strokeWidth="7"/>
    {receivers.map((px, i) => <g key={i} transform={`translate(${px} ${i ? 149 : 710})`}>
      <ellipse cy="11" rx="38" ry="15" fill="#072636" opacity=".5"/>
      <circle r={i ? 22 : 29} fill={i ? '#fe8763' : '#fcfffc'} stroke="#102f3c" strokeWidth="7"/>
    </g>)}
    <ellipse cx={bx} cy={by} rx="17" ry="8" fill="#072636" opacity=".55"/>
    <path d={`M${x} ${y} Q${(x+x2)/2} ${(y+y2)/2-240} ${x2} ${y2}`}
      fill="none" stroke="#e4ff70" strokeWidth="6" strokeLinecap="round" pathLength="1"
      strokeDasharray={`${phase} 1`} opacity=".8"/>
    <circle cx={x} cy={y} r={20 + 130 * phase} stroke="#e2ff73" fill="none"
      opacity={Math.max(0, 1 - 3 * phase)} strokeWidth="5"/>
    <circle cx={bx} cy={by - rise} r="19" fill="#e2ff58" stroke="#fbffe4" strokeWidth="3"/>
  </svg>;
}
