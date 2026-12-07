import React from 'react';
import {AbsoluteFill, Easing, interpolate, staticFile, useCurrentFrame, useVideoConfig} from 'remotion';
import {FramedPhoto} from './FramedPhoto';
import {FilmImg} from './film';
import {hashString} from './motion';
import {openingRecapFrameBounds, openingRecapFrameState} from './openingRecapTiming';
import {getVisualScale, type Palette} from './theme';
import type {PhotoClip, TimelineMeta} from './types';

export type OpeningRecapVariant = 'diary' | 'cut' | 'filmstrip' | 'polaroid';

const toStatic = (src: string) => (src.startsWith('/.kiseki-prep/') ? src : staticFile(src.replace(/^\.\//, '')));

const PolaroidCard: React.FC<{
  clip: PhotoClip;
  maxWidth: number;
  maxHeight: number;
  padding: number;
  scale: number;
  rotation: number;
}> = ({clip, maxWidth, maxHeight, padding, scale, rotation}) => (
  <div
    style={{
      transform: `rotate(${rotation}deg)`,
      background: '#fff',
      padding: Math.round(padding),
      borderRadius: Math.round(4 * scale),
      boxShadow: '0 14px 36px rgba(10, 12, 16, 0.26)',
    }}
  >
    <FilmImg
      src={toStatic(clip.renderSrc ?? clip.src)}
      film={clip.film}
      style={{display: 'block', maxWidth, maxHeight, objectFit: 'contain', background: '#000'}}
    />
  </div>
);

export const OpeningRecap: React.FC<{
  meta: TimelineMeta;
  photos: PhotoClip[];
  palette: Palette;
  variant: OpeningRecapVariant;
  photoScale?: number;
}> = ({meta, photos, palette, variant, photoScale = meta.photo_scale}) => {
  const frame = useCurrentFrame();
  const {fps, width, height} = useVideoConfig();
  const spec = meta.opening_recap;
  if (!spec) return null;

  const stacked = height > width;
  const state = openingRecapFrameState({frame, fps, photoCount: photos.length, spec, stacked});
  if (!state.visible) return null;
  const {settleFrame, endFrame} = openingRecapFrameBounds({fps, spec});
  const recapOpacity = state.settled
    ? interpolate(frame, [settleFrame, endFrame], [1, 0], {
        extrapolateLeft: 'clamp',
        extrapolateRight: 'clamp',
        easing: Easing.inOut(Easing.cubic),
      })
    : 1;
  const clips = state.photoIndices.map((index) => photos[index]).filter((clip): clip is PhotoClip => clip !== undefined);
  const scale = getVisualScale(width, height);
  const entry = state.settled ? 0 : 1 - Math.min(1, state.slotProgress * 2.5);
  const activeHash = clips[0] ? hashString(clips[0].src) : 0;
  const direction = activeHash % 2 === 0 ? -1 : 1;
  const motionStyle: React.CSSProperties = variant === 'cut' || entry === 0
    ? {}
    : {
        transform: `translateY(${direction * entry * 3 * scale}px) scale(${1 + entry * 0.008})`,
        filter: `blur(${entry * 0.8 * scale}px) brightness(${1 + entry * 0.04})`,
      };

  const clip = clips[0];
  if (!clip) return null;

  if (variant === 'polaroid') {
    const safeWidth = meta.width * photoScale;
    const safeHeight = meta.height * photoScale;
    const rotation = (hashString(clip.src) % 9) - 4 + direction * entry * 3;
    return (
      <AbsoluteFill style={{backgroundColor: meta.background, justifyContent: 'center', alignItems: 'center', opacity: recapOpacity}}>
        <div style={entry === 0 ? undefined : {filter: `blur(${entry * 0.8 * scale}px) brightness(${1 + entry * 0.04})`}}>
          <PolaroidCard
            key={clip.src}
            clip={clip}
            maxWidth={safeWidth * 0.9}
            maxHeight={safeHeight * 0.9}
            padding={safeWidth * 0.03}
            scale={scale}
            rotation={rotation}
          />
        </div>
      </AbsoluteFill>
    );
  }

  if (variant === 'filmstrip') {
    const mainScale = photoScale * 0.92;
    const stripHeight = height * 0.09;
    const activeIndex = state.photoIndices[0] ?? 0;
    const stripIndices = state.settled
      ? [0, 1]
      : [activeIndex + 1, activeIndex, activeIndex - 1];
    const strip = stripIndices.map((index) => photos[index]).filter((item): item is PhotoClip => item !== undefined);
    return (
      <AbsoluteFill style={{backgroundColor: meta.background, opacity: recapOpacity}}>
        <AbsoluteFill style={{...motionStyle, justifyContent: 'center', alignItems: 'center'}}>
          <FilmImg
            key={clip.src}
            src={toStatic(clip.renderSrc ?? clip.src)}
            film={clip.film}
            style={{
              display: 'block',
              maxWidth: meta.width * mainScale,
              maxHeight: meta.height * mainScale,
              objectFit: 'contain',
              borderRadius: Math.round(3 * scale),
              boxShadow: '0 14px 36px rgba(10, 12, 16, 0.22)',
            }}
          />
        </AbsoluteFill>
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            height: stripHeight,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: Math.round(10 * scale),
            background: 'rgba(10, 12, 16, 0.35)',
          }}
        >
          {strip.map((item) => {
            const current = item === clip;
            return (
              <FilmImg
                key={`${item.src}-${item.start}`}
                src={toStatic(item.renderSrc ?? item.src)}
                film={item.film}
                grain="none"
                style={{
                  display: 'block',
                  height: stripHeight * 0.72,
                  maxWidth: width * 0.24,
                  objectFit: 'contain',
                  opacity: current ? 1 : 0.55,
                  borderRadius: Math.round(2 * scale),
                  boxShadow: current ? `0 0 0 2px ${palette.text}` : 'none',
                }}
              />
            );
          })}
        </div>
      </AbsoluteFill>
    );
  }

  return (
    <AbsoluteFill style={{backgroundColor: meta.background, justifyContent: 'center', alignItems: 'center', opacity: recapOpacity}}>
      <div style={motionStyle}>
        <FramedPhoto
          key={clip.src}
          src={toStatic(clip.renderSrc ?? clip.src)}
          film={clip.film}
          maxWidth={meta.width * photoScale}
          maxHeight={meta.height * photoScale}
          renderScale={scale}
          palette={palette}
        />
      </div>
    </AbsoluteFill>
  );
};
