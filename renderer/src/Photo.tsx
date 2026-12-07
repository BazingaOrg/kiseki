import React from 'react';
import {AbsoluteFill, Easing, interpolate, staticFile, useCurrentFrame, useVideoConfig} from 'remotion';
import {DayStamp} from './DayStamp';
import {ExifPanel, hasDisplayableExif} from './ExifPanel';
export {hasDisplayableExif};
import {FramedPhoto} from './FramedPhoto';
import {PhotoCaption} from './PhotoCaption';
import {Signature, getSignatureDisplayWidth, type SignatureData} from './Signature';
import {CAPTION_BAND_PAD, CAPTION_SUBJECT_GAP, signaturePhotoLift} from './photoCaptionLayout.mjs';
import {resolveFontFamily} from './fontFamily';
import {STILL, getExifLayout, getVisualScale, signaturePathProps, type FontFamily, type Palette} from './theme';
import {fadeRange} from './transition';
import {motionTransform} from './motion';
import {childOpacityForParent} from './compositionTiming';
import type {TemplateMotion} from './templates';
import type {PhotoClip} from './types';

const clamp = {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'} as const;

const toStatic = (src: string) => (src.startsWith('/.kiseki-prep/') ? src : staticFile(src.replace(/^\.\//, '')));

/**
 * 单页照片:画布背景 + 居中安全框 + 中性展陈光影。
 * 新页整体淡入并覆盖仍不透明的旧页,避免两张照片同时半透明时泄漏白底。
 */
export const Photo: React.FC<{
  clip: PhotoClip;
  backgroundColor: string;
  safeWidth: number;
  safeHeight: number;
  palette: Palette;
  canvasWidth: number;
  canvasHeight: number;
  sign?: boolean;
  signature?: SignatureData | null;
  /** 模板注入的照片运镜;缺省保持静态 */
  motion?: TemplateMotion;
  motionStart?: number;
  fontFamily?: FontFamily;
  captionOpacity?: number;
}> = ({clip, backgroundColor, safeWidth, safeHeight, palette, canvasWidth, canvasHeight, sign = false, signature, motion, motionStart, fontFamily = 'serif', captionOpacity = 0}) => {
  const frame = useCurrentFrame();
  const {fps, width, height} = useVideoConfig();
  const t = frame / fps;

  const range = fadeRange(clip.transition, clip.start);
  const fadeEasing = clip.transition.type === 'crossfade'
    ? Easing.inOut(Easing.cubic)
    : Easing.out(Easing.cubic);
  const fadeIn = range
    ? interpolate(t, range, [0, 1], {...clamp, easing: fadeEasing})
    : t >= clip.start
      ? 1
      : 0;
  const entryScale = range ? 0.992 + 0.008 * fadeIn : 1;
  const renderScale = getVisualScale(width, height);

  const hasExif = hasDisplayableExif(clip.exif);
  const pad = CAPTION_BAND_PAD * renderScale;
  const captionGap = CAPTION_SUBJECT_GAP * renderScale;
  const captionText = typeof clip.caption === 'string' && clip.captionLayout ? clip.caption : '';
  const signReserve = sign && signature && !hasExif
    ? (STILL.signature.bottomInset + STILL.signature.height) * renderScale + captionGap
    : pad;
  const maxPhotoWidth = Math.min(safeWidth, Math.max(1, canvasWidth - pad * 2));
  const maxPhotoHeight = Math.min(safeHeight, Math.max(1, canvasHeight - pad - signReserve));
  const lift = captionText ? 0 : signaturePhotoLift({
    canvasHeight,
    maxPhotoHeight: maxPhotoHeight,
    visualScale: renderScale,
    sign: Boolean(sign && signature),
    hasExif,
  });
  const captionNode = captionText ? (
    <PhotoCaption
      text={captionText}
      layout={clip.captionLayout}
      palette={palette}
      fontFamily={resolveFontFamily(captionText, 'zh')}
      opacity={childOpacityForParent(captionOpacity, fadeIn)}
    />
  ) : null;
  const stage = (photo: React.ReactNode) => (
    <AbsoluteFill
      style={{
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor,
        opacity: fadeIn,
        padding: pad,
      }}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          maxWidth: '100%',
          maxHeight: '100%',
        }}
      >
        {photo}
      </div>
      {captionNode}
      {sign && signature && !hasExif ? (
        <div
          style={{
            position: 'absolute',
            ...(canvasHeight > canvasWidth
              ? {left: '50%', transform: 'translateX(-50%)'}
              : {right: STILL.signature.rightInset * renderScale}),
            bottom: STILL.signature.bottomInset * renderScale,
            display: 'flex',
            color: palette.text,
            opacity: STILL.signature.opacity,
          }}
        >
          <Signature
            data={signature}
            style={{
              width: getSignatureDisplayWidth(signature, STILL.signature.height * renderScale, canvasWidth * STILL.signature.maxWidthRatio),
              height: STILL.signature.height * renderScale,
            }}
            pathProps={signaturePathProps}
          />
        </div>
      ) : null}
    </AbsoluteFill>
  );

  const framedPhoto = (maxWidth: number, maxHeight: number) => {
    const framed = (
      <div style={{position: 'relative', display: 'inline-flex', maxWidth: '100%'}}>
        <FramedPhoto
          src={toStatic(clip.renderSrc ?? clip.src)}
          film={clip.film}
          maxWidth={maxWidth}
          maxHeight={maxHeight}
          renderScale={renderScale}
          palette={palette}
        />
        <DayStamp text={clip.day_mark} scale={renderScale} fontFamily={fontFamily} />
      </div>
    );
    let node = framed;
    if (motion) {
      const {scale, x, y} = motionTransform({
        motion,
        src: clip.src,
        t,
        start: motionStart ?? clip.start,
        end: clip.end,
        safeWidth,
        safeHeight,
      });
      node = <div style={{transform: `translate(${x}px, ${y}px) scale(${scale * entryScale})`}}>{node}</div>;
    } else if (entryScale !== 1) {
      node = <div style={{transform: `scale(${entryScale})`}}>{node}</div>;
    }
    if (lift) {
      node = <div style={{display: 'inline-flex', transform: `translateY(${-lift}px)`}}>{node}</div>;
    }
    return node;
  };

  if (hasExif) {
    const layout = getExifLayout(canvasWidth, canvasHeight);
    const stacked = layout.stacked;
    const panelEstimate = stacked ? canvasHeight * 0.22 : 0;
    const photoMaxHeight = stacked
      ? Math.min(layout.photoMaxHeight, Math.max(1, maxPhotoHeight - layout.gap - panelEstimate))
      : Math.min(layout.photoMaxHeight, maxPhotoHeight);
    return stage(
      <div
        style={{
          display: 'flex',
          flexDirection: stacked ? 'column' : 'row',
          alignItems: 'center',
          gap: layout.gap,
          maxWidth: '100%',
          maxHeight: '100%',
        }}
      >
        {framedPhoto(Math.min(layout.photoMaxWidth, maxPhotoWidth), photoMaxHeight)}
        <ExifPanel exif={clip.exif!} scale={renderScale} width={Math.min(layout.panelWidth, maxPhotoWidth)} sign={sign} signature={signature ?? null} palette={palette} fontFamily={fontFamily} align={stacked ? 'center' : 'left'} />
      </div>,
    );
  }

  return stage(framedPhoto(maxPhotoWidth, maxPhotoHeight));
};
