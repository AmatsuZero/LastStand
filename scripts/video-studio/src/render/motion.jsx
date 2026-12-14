import React from 'react';
import {
  AbsoluteFill, AnimatedImage, Audio, Freeze, Img, Sequence, staticFile, useCurrentFrame, useVideoConfig,
} from 'remotion';
import { TennisCourt } from './tennis-court.jsx';

const lime = '#d8fc62';
const paper = '#f2f7f5';
const ink = '#091d28';
const font = '"PingFang SC", "Noto Sans CJK SC", sans-serif';
const clamp = n => Math.min(1, Math.max(0, n));
const ease = n => 1 - (1 - clamp(n)) ** 3;
const pad = n => String(n).padStart(2, '0');
const center = { display: 'flex', alignItems: 'center', justifyContent: 'center' };

function Diagram({ steps, duration }) {
  const frame = useCurrentFrame();
  const interval = duration * 0.72 / (steps.length - 1);
  return <div style={{ width: 884 }}>
    {steps.map((step, i) => {
      const enter = ease((frame - interval * i) / 14);
      const active = 1 - ease((frame - interval * (i + 1)) / 12);
      return <div key={i} style={{ position: 'relative', height: 186, display: 'flex',
        alignItems: 'center', opacity: enter, transform: `translateY(${(1-enter)*36}px)` }}>
        {i > 0 && <div style={{ position: 'absolute', left: 45, bottom: 134,
          width: 3, height: 104 * enter, background: '#527880' }} />}
        <div style={{ ...center, width: 92, height: 92, borderRadius: '50%', fontSize: 35,
          fontFamily: 'monospace', border: '3px solid #719c9f', background: active > 0.5 ? lime : ink,
          color: active > 0.5 ? ink : '#b8d4d2', fontWeight: 700 }}>{pad(i+1)}</div>
        <div style={{ marginLeft: 42, fontSize: 61, fontWeight: 600, opacity: 0.69 + 0.31 * active }}>
          {step}
        </div>
      </div>;
    })}
  </div>;
}

// Keep the focal area between the heading and the fixed subtitle safe area.
function Detail({ shot, imageFile, progress }) {
  const { width, height } = useVideoConfig();
  const { gif, crop } = shot;
  const [left, top, w, h] = crop ?? [0, 0, gif.width, gif.height];
  const rotated = !!gif?.rotate;
  const scale = Math.min(1000 / (rotated ? h : w), 866 / (rotated ? w : h));
  const zoom = gif?.focus ? 1 + ease((progress - 0.16) / 0.64) : 1 + (gif ? 0.035 : 0.07) * progress;
  return <div style={{ ...center, overflow: 'hidden', borderRadius: 22,
    width: (rotated ? h : w) * scale, height: (rotated ? w : h) * scale,
    boxShadow: '0 28px 68px #0005', background: '#122636' }}>
    <div style={{ flexShrink: 0, width: w * scale, height: h * scale, position: 'relative',
      transformOrigin: gif?.focus ? `${gif.focus[0]}% ${gif.focus[1]}%` : 'center',
      transform: `rotate(${gif?.rotate ?? 0}deg) scale(${zoom})` }}>
      {gif ? <AnimatedImage src={staticFile(gif.file)} width={w} height={h} trimBefore={shot.trimBefore}
        style={{ width: '100%', height: '100%', display: 'block' }}/>
        : <Img src={staticFile(imageFile)} style={{ position: 'absolute', width: width * scale,
          height: height * scale, top: -top * scale, left: -left * scale }} />}
    </div>
  </div>;
}

function Shot({ shot, imageFile, textOpacity }) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const p = frame / shot.durationInFrames;
  const title = ease((frame + 2) / (fps * 0.53));
  const appear = ease((frame + 3) / (fps * 0.45));
  const note = ease((frame - fps * 0.32) / (fps * 0.43));
  const exit = shot.last ? 1 : clamp((shot.durationInFrames - frame) / (fps * 0.2));
  return <AbsoluteFill style={{ opacity: exit }}>
    <div style={{ position: 'absolute', top: 217, left: 70, right: 54, fontWeight: 700,
      fontSize: shot.title.length > 11 ? 73 : 84, letterSpacing: -2, lineHeight: 1.24,
      opacity: title * textOpacity, transform: `translateY(${(1-title)*52}px)`, textWrap: 'balance' }}>{shot.title}</div>
    <div style={{ ...center, position: 'absolute', top: 355, width: '100%', height: 890,
      opacity: appear, transform: `translateY(${(1-appear)*44}px) scale(${0.96+0.04*appear})` }}>
      {shot.steps ? <Diagram steps={shot.steps} duration={shot.durationInFrames}/>
        : shot.court ? <TennisCourt/> : <Detail shot={shot} imageFile={imageFile} progress={p}/>}
    </div>
    <div style={{ position: 'absolute', top: 1280, left: 72, right: 72, opacity: note * textOpacity }}>
      <div style={{ background: '#47616a', height: 4, marginBottom: 27 }}>
        <div style={{ width: `${p*100}%`, height: '100%', background: lime }}/>
      </div>
      <div style={{ color: '#b5d5d3', fontSize: 40, fontWeight: 500,
        transform: `translateX(${(1-note)*28}px)` }}>{shot.note}</div>
    </div>
  </AbsoluteFill>;
}

function Story({ scene, index, count, textOpacity }) {
  const { width, height } = useVideoConfig();
  const frame = useCurrentFrame();
  const progress = frame / scene.durationInFrames;
  const header = ease(frame / 12);
  if (!scene.shots.length) {
    return <AbsoluteFill style={{ overflow: 'hidden' }}>
      <Img src={staticFile(scene.imageFile)} style={{ width, height, objectFit: 'cover',
        transform: `scale(${1 + 0.028*progress})` }}/>
      <div style={{ position: 'absolute', top: 100, width: '100%', textAlign: 'center', fontWeight: 700,
        fontSize: 52, textShadow: '0 3px 10px #000', opacity: header,
        transform: `translateY(${32*(1-header)}px)` }}>{scene.screenText}</div>
    </AbsoluteFill>;
  }
  return <div style={{ position: 'absolute', width: 1080, height: 1920, overflow: 'hidden',
    transform: `scale(${width / 1080}, ${height / 1920})`, transformOrigin: 'top left',
    background: 'radial-gradient(ellipse at 64% 38%, #14454b, #0b2934 48%, #081923 81%)' }}>
    <div style={{ position: 'absolute', display: 'flex', alignItems: 'center', top: 90,
      left: 72, right: 72, color: lime, fontSize: 33, letterSpacing: 2, fontWeight: 600, opacity: textOpacity }}>
      <svg width="48" height="48" viewBox="0 0 48 48" style={{ marginRight: 22,
        transform: `rotate(${progress*170 - (1-header)*90}deg)` }}>
        <circle cx="24" cy="24" r="23" fill={lime} />
        <path d="M6 10Q32 24 6 38M42 10Q16 24 42 38" stroke={ink} strokeWidth="3" fill="none" />
      </svg>
      3D 球场 <span style={{ margin: '0 25px', color: '#56858b' }}>/</span> {scene.screenText}
      <span style={{ marginLeft: 'auto', color: paper, fontFamily: 'monospace' }}>
        {pad(index + 1)} <span style={{ color: '#7aa1a6' }}>/ {pad(count)}</span>
      </span>
    </div>
    {scene.shots.map((shot, i) => <Sequence key={i} from={shot.startFrame}
      durationInFrames={shot.durationInFrames} name={shot.title}>
      <Shot shot={{ ...shot, last: i === scene.shots.length - 1 }} imageFile={scene.imageFile} textOpacity={textOpacity}/>
    </Sequence>)}
  </div>;
}

function Picture({ scene, index, count }) {
  const frame = useCurrentFrame();
  const p = scene.transitionFrames ? clamp((frame + 1) / scene.transitionFrames) : 1;
  const edge = p * p * (3 - 2 * p) * 100;
  const wipe = scene.transition === 'wipe' && p < 1;
  const hold = scene.visualDurationInFrames - scene.durationInFrames;
  const textOpacity = frame >= scene.durationInFrames && hold
    ? clamp(1 - (frame - scene.durationInFrames + 1) * 2 / hold) : clamp(2 * p - 1);
  return <AbsoluteFill style={{ background: ink, opacity: scene.transition === 'dissolve' ? p : 1,
    clipPath: wipe ? `inset(0 ${100-edge}% 0 0)` : undefined }}>
    <Freeze frame={scene.durationInFrames - 1} active={frame >= scene.durationInFrames}>
      <Story scene={scene} index={index} count={count} textOpacity={textOpacity}/>
    </Freeze>
    {wipe && <div style={{ position: 'absolute', height: '100%', width: 10, left: `${edge}%`,
      transform: 'translateX(-100%)', background: lime }}/>}
  </AbsoluteFill>;
}

export function Episode({ scenes, musicFile }) {
  return <AbsoluteFill style={{ background: ink, color: paper, fontFamily: font }}>
    {scenes.map((scene, i) => <Sequence key={scene.sceneId} name={scene.sceneId} from={scene.startFrame}
      durationInFrames={scene.visualDurationInFrames}>
      <Picture scene={scene} index={i} count={scenes.length}/>
    </Sequence>)}
    {musicFile && <Audio src={staticFile(musicFile)}/>}
    {scenes.map(scene => <Sequence key={scene.sceneId} from={scene.startFrame} durationInFrames={scene.durationInFrames}>
      <Audio src={staticFile(scene.audioFile)}/>
      {scene.captions.map((caption, i) => <Sequence key={i} from={caption.startFrame}
        durationInFrames={caption.durationInFrames}>
        <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'flex-end', paddingBottom: 240 }}>
          <div style={{ maxWidth: 936, padding: '18px 26px', borderRadius: 15, background: '#031019da',
            textAlign: 'center', whiteSpace: 'pre-line', textWrap: 'balance', fontSize: 48, lineHeight: 1.45, fontWeight: 600 }}>
            {caption.text}
          </div>
        </AbsoluteFill>
      </Sequence>)}
    </Sequence>)}
  </AbsoluteFill>;
}
