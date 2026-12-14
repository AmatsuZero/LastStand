import React from 'react';
import { Composition, registerRoot } from 'remotion';
import { Episode } from './motion.jsx';

function Root() {
  return React.createElement(Composition, {
    id: 'CocosTennisEpisode',
    component: Episode,
    durationInFrames: 1,
    fps: 30,
    width: 1080,
    height: 1920,
    defaultProps: { width: 1080, height: 1920, fps: 30, durationInFrames: 1, scenes: [] },
    calculateMetadata: async ({ props }) => ({
      width: props.width,
      height: props.height,
      fps: props.fps,
      durationInFrames: props.durationInFrames,
    }),
  });
}

registerRoot(Root);
