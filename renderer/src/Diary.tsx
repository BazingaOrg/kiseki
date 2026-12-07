import React from 'react';
import {
  AbsoluteFill,
  Audio,
  interpolate,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import {ensureFonts} from './fonts';
import {Intro, introDuration} from './Intro';
import {Outro, outroOpacityAt} from './Outro';
import {Photo, hasDisplayableExif} from './Photo';
import {ChapterCard} from './ChapterCard';
import {OpeningRecap} from './OpeningRecap';
import {getSignatureDisplayWidth, useSignatureData} from './Signature';
import {Subtitle} from './Subtitle';
import {resolveSubtitleMode, subtitlePhotoGap, subtitleSignatureInsets, subtitleVisibilityEnd} from './subtitleLayout';
import {isCaptionLayout, resolveVideoPhotoScale} from './photoCaptionLayout.mjs';
import {ANIMATION, INTRO, OUTRO, STILL, SUBTITLE, defaultVideoPalette, getPalette, getVisualScale} from './theme';
import {photoCaptionPresentation} from './compositionTiming';
import {coverUntil, fadeLead, fitPhotoTransition, resolvePhotoTransition} from './transition';
import type {PhotoClip, Timeline, VisualClip} from './types';
import {templateById, resolveTemplatePresentation} from './templates';

const clamp = {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'} as const;

/** 默认 Diary 呈现的克制呼吸感运镜：2.8% 缓推 + 确定性轻平移，避免静态照片呆板。 */
const DEFAULT_DIARY_MOTION = {type: 'kenburns' as const, zoom: 1.028, pan: 'random' as const};

const isPhotoClip = (clip: VisualClip | undefined): clip is PhotoClip =>
  clip !== undefined && clip.kind !== 'chapter' && (!('kind' in clip) || clip.kind === undefined || clip.kind === 'photo') && 'src' in clip && typeof clip.src === 'string';

const isChapterClip = (clip: VisualClip | undefined): clip is Extract<VisualClip, {kind: 'chapter'}> => clip?.kind === 'chapter';

/**
 * 主 Composition:消费 timeline.json(即组件 props)。
 * photos 与 subtitles 是两条独立时间线,各自渲染互不影响。
 */
export const Diary: React.FC<Timeline> = ({meta, photos, subtitles}) => {
  const frame = useCurrentFrame();
  const {fps, width, height, durationInFrames} = useVideoConfig();
  const t = frame / fps;
  const defaultStyle = !templateById(meta.templateId);
  const palette = defaultStyle ? defaultVideoPalette(getPalette(meta.background)) : getPalette(meta.background);
  // 呈现层模板:只覆盖照片转场与字幕/章节卡长相;缺省(无 templateId)全部回落现有常量
  const template = resolveTemplatePresentation(meta.templateId);
  ensureFonts(template.fontFamily);
  const visualClips = photos.filter((clip) => isPhotoClip(clip) || isChapterClip(clip));
  const photoClips = visualClips.filter(isPhotoClip);
  const chapterClips = visualClips.filter(isChapterClip);
  const hasCaption = photoClips.some((clip) => Boolean(clip.caption) && isCaptionLayout(clip.captionLayout));
  if (hasCaption) ensureFonts('serif');

  // 视觉规格以 1080p 为基准,非 1080p 输出等比缩放
  const scale = getVisualScale(width, height);
  const subtitleMode = resolveSubtitleMode(meta.lyrics_mode, subtitles);
  const bilingual = subtitleMode === 'bilingual';
  const captionsStyle = {...SUBTITLE, ...template.captions};
  const signatureSrc = meta.branding?.signature?.replace(/^\.\//, '');
  const photoSignature = useSignatureData(meta.sign ? signatureSrc : undefined);
  const portraitSignatureReserve = subtitleMode !== 'none' && subtitles.length > 0 && meta.sign && photoSignature && meta.height > meta.width && photoClips.some((clip) => !hasDisplayableExif(clip.exif))
    ? (STILL.signature.bottomInset + STILL.signature.height + STILL.signature.subtitleGap) * scale
    : 0;
  const photoScale = resolveVideoPhotoScale({
    photoScale: meta.photo_scale,
    canvasHeight: meta.height,
    visualScale: scale,
    bilingual,
    hasCaption,
    fontSize: captionsStyle.fontSize,
    riseDistance: captionsStyle.riseDistance,
    exitRise: captionsStyle.exitRise,
    subtitleBottomInset: portraitSignatureReserve,
    subtitlePhotoGap: subtitleMode !== 'none' && subtitles.length > 0 ? subtitlePhotoGap(scale) : 0,
  });
  const safeWidth = meta.width * photoScale;
  const safeHeight = meta.height * photoScale;

  // 字幕带:照片安全框下缘到画布底部,行框垂直居中于此
  const bandCenterFromBottom = (meta.height * (1 - photoScale)) / 4;
  const subtitleBandTop = (meta.height * (1 - photoScale)) / 2;
  const visiblePhotos: Array<{clip: PhotoClip; index: number; motionStart: number}> = [];
  for (let index = 0; index < visualClips.length; index += 1) {
    const clip = visualClips[index];
    if (!isPhotoClip(clip)) continue;
    // 模板转场是呈现层默认,取代 timeline 里的逐 clip 转场;chapter 卡保持自身节奏
    const openingRecapFirst = Boolean(meta.opening_recap && clip === photoClips[0]);
    const visibleStart = openingRecapFirst ? meta.opening_recap!.settle_start : clip.start;
    const effective = {
      ...clip,
      start: visibleStart,
      transition: fitPhotoTransition(resolvePhotoTransition({
        clipTransition: clip.transition,
        templateTransition: template.transition,
        openingRecapFirst,
      }), clip.end - visibleStart),
    };
    const nextClip = visualClips[index + 1];
    const nextTransition = isPhotoClip(nextClip)
      ? fitPhotoTransition(template.transition ?? nextClip.transition, nextClip.end - nextClip.start)
      : undefined;
    if (
      t >= effective.start - fadeLead(effective.transition) - 1 / fps &&
      t <= coverUntil(nextTransition, clip.end) + 1 / fps
    ) {
      visiblePhotos.push({clip: effective, index, motionStart: clip.start});
    }
  }

  const eligibleSubtitles = subtitles.filter((line) => line.confidence >= SUBTITLE.confidenceThreshold);
  const visibleSubtitles = subtitleMode === 'none' ? [] : eligibleSubtitles.flatMap((line, index) => {
    const visibilityEnd = subtitleVisibilityEnd({line, nextLine: eligibleSubtitles[index + 1], fadeOutDuration: SUBTITLE.fadeOutDuration});
    return t >= line.start &&
      t <= visibilityEnd + 1 / fps
      ? [{line, visibilityEnd}]
      : [];
  });

  // 收尾:音频淡出与画面淡白各自计时(白场更长,给谢幕语留可读时间)。
  // 下界钳到 0,防止过短的合成从首帧就开始泛白/压音量
  const audioFadeStart = Math.max(0, durationInFrames - Math.round(ANIMATION.audioFadeDuration * fps));
  const whiteFadeStart = Math.max(0, durationInFrames - Math.round(ANIMATION.whiteFadeDuration * fps));
  const whiteFade = interpolate(frame, [whiteFadeStart, durationInFrames - 1], [0, 1], clamp);

  // 片头跳过规则:配置关闭、第一张照片被盖太多,或总时长短到片头会撞上片尾白场
  const introEnabled = meta.branding?.intro !== false;
  const showIntro =
    introEnabled &&
    photoClips.length > 0 &&
    (meta.opening_recap
      ? meta.opening_recap.start >= introDuration
      : photoClips[0].end >= introDuration + INTRO.minPhotoVisible &&
        durationInFrames / fps >= introDuration + ANIMATION.whiteFadeDuration + INTRO.minPhotoVisible);

  const captionState = photoCaptionPresentation({
    clips: visualClips,
    frame,
    fps,
    showIntro,
    introEnd: introDuration,
    recapEnd: meta.opening_recap?.end ?? 0,
    durationInFrames,
    entryDelaySeconds: 0.08,
  });
  const outroText = meta.branding?.outro_text ?? OUTRO.text;
  const audioCredit = meta.audio_credit ?? '';
  const outroOpacity = outroOpacityAt(whiteFade, outroText, audioCredit);
  const bottomSignatureVisible = Boolean(
    meta.sign &&
      photoSignature &&
      visiblePhotos.some(({clip}) => !hasDisplayableExif(clip.exif)),
  );
  const signatureWidth = photoSignature
    ? getSignatureDisplayWidth(
        photoSignature,
        STILL.signature.height * scale,
        meta.width * STILL.signature.maxWidthRatio,
      )
    : 0;
  const subtitleInsets = subtitleSignatureInsets({
    visible: bottomSignatureVisible,
    portrait: meta.height > meta.width,
    scale,
    signatureWidth,
    signatureHeight: STILL.signature.height,
    rightInset: STILL.signature.rightInset,
    bottomInset: STILL.signature.bottomInset,
    gap: STILL.signature.subtitleGap,
  });

  return (
    <AbsoluteFill style={{backgroundColor: meta.background}}>
      {meta.audio ? (
        <Audio
          src={meta.renderAudio?.startsWith('/.kiseki-prep/') ? meta.renderAudio : staticFile(meta.audio.replace(/^\.\//, ''))}
          volume={(f) => interpolate(f, [audioFadeStart, durationInFrames - 1], [1, 0], clamp)}
        />
      ) : null}
      {visiblePhotos.map(({clip, index, motionStart}) => (
        <Photo
          key={`${clip.src}-${index}`}
          clip={clip}
          backgroundColor={meta.background}
          safeWidth={safeWidth}
          safeHeight={safeHeight}
          palette={palette}
          canvasWidth={meta.width}
          canvasHeight={meta.height}
          sign={meta.sign}
          signature={meta.sign ? photoSignature : undefined}
          motion={defaultStyle ? DEFAULT_DIARY_MOTION : template.motion}
          motionStart={motionStart}
          fontFamily={template.fontFamily}
          captionOpacity={
            captionState.visible &&
            captionState.clip?.src === clip.src &&
            captionState.clip.start === motionStart
              ? captionState.opacity
              : 0
          }
        />
      ))}
      {chapterClips.filter((clip) => t >= clip.start && t <= clip.end).map((clip) => <ChapterCard key={`${clip.start}-${clip.text}`} clip={clip} background={meta.background} palette={palette} style={template.chapterCard} fontFamily={template.fontFamily} />)}
      {visibleSubtitles.map(({line: l, visibilityEnd}) => (
        <Subtitle
          key={`${l.start}-${l.text}`}
          line={l}
          scale={scale}
          bandCenterFromBottom={bandCenterFromBottom}
          bandBottomFromBottom={subtitleInsets.bottomInset}
          bandTopFromBottom={subtitleBandTop}
          sideInset={subtitleInsets.sideInset}
          palette={palette}
          captions={template.captions}
          fontFamily={template.fontFamily}
          bilingual={bilingual}
          visibilityEnd={visibilityEnd}
        />
      ))}
      <OpeningRecap
        meta={meta}
        photos={photoClips}
        palette={palette}
        variant={meta.templateId === 'news-cut' ? 'cut' : 'diary'}
        photoScale={photoScale}
      />
      {whiteFade > 0 ? (
        <AbsoluteFill style={{backgroundColor: meta.background, opacity: whiteFade}} />
      ) : null}
      {/* 谢幕语:白场过半后浮现,持续到最后一帧;空串隐藏 */}
      <Outro text={outroText} credit={audioCredit} scale={scale} opacity={outroOpacity} palette={palette} fontFamily={template.fontFamily} />
      {/* 片头写签名:盖在一切之上,淡出后露出已在播放的第一页。
          按帧比较,避免浮点求和导致收尾帧(opacity 归零帧)被提前跳过 */}
      {showIntro && frame <= Math.round(introDuration * fps) ? (
        <Intro
          backgroundColor={meta.background}
          scale={scale}
          signatureSrc={signatureSrc}
          palette={palette}
        />
      ) : null}
    </AbsoluteFill>
  );
};
