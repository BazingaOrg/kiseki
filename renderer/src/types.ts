import type {StillExif} from './ExifPanel';
import type {SourceLook} from '../../film/src/index.mjs';

export type TransitionSpec = {
  type: 'album' | 'crossfade' | 'cut' | 'none';
  duration: number; // seconds; cut/none 为 0
};

/**
 * @deprecated 仅用于读取旧版 timeline。渲染器忽略所有 motion 字段,照片几何始终保持不变。
 */
export type MotionSpec = {
  type: 'kenburns' | 'none';
  from: number;
  to: number;
};

export type PhotoFilm = {
  roll: string;
  strength: number;
  sourceLook: SourceLook | null;
  date: string | null;
  seed: number;
  /** 渲染前已在 Node 侧离线冲洗完成，浏览器跳过 canvas 二次冲洗与 delayRender。 */
  predeveloped?: boolean;
  predevelopedSize?: {width: number; height: number};
};

export type PhotoClip = {
  kind?: 'photo';
  src: string;
  /** 渲染期预缩放/预冲洗后的内部 URL（不改写 clip.src，以保留确定性运镜哈希与旁白匹配）。 */
  renderSrc?: string;
  start: number; // seconds; album fade begins here, crossfade is centered here
  end: number;
  transition: TransitionSpec;
  /** @deprecated 仅供 timeline v1 兼容;渲染时为 no-op。 */
  motion: MotionSpec;
  /** 渲染时覆盖注入的 EXIF 展签数据;无内容或未开启 --exif 时为空 */
  exif?: StillExif | null;
  /** 渲染输入专用,不是 timeline 手改字段 */
  caption?: string | null;
  captionLayout?: {
    x: number;
    y: number;
    width: number;
    height: number;
    fontSize: number;
    letterSpacing: string;
  } | null;
  day_mark?: string;
  film?: PhotoFilm | null;
};

export type ChapterClip = {kind: 'chapter'; text: string; start: number; end: number};
export type VisualClip = PhotoClip | ChapterClip | {kind: string; start: number; end: number};

export type SubtitleLine = {
  text: string;
  lang: 'ja' | 'zh' | 'en' | 'mixed';
  translation?: {
    text: string;
    lang: 'zh';
  };
  start: number;
  end: number;
  confidence: number;
};

/** 片头/片尾个性化;缺省字段走渲染器内置默认,与不写 branding 等价。 */
export type Branding = {
  /** 片尾谢幕语;缺省 "Thanks for watching :)";空串 "" 隐藏文案 */
  outro_text?: string;
  /** 素材文件夹内的签名 SVG 相对路径;缺省用内置签名 */
  signature?: string;
  /** 片头总开关;false 时跳过片头(plan 同步不预留时长) */
  intro?: boolean;
};

export type TrimDecision = {
  mode: 'auto' | 'full' | 'seconds';
  applied: boolean;
  full_duration: number;
  trimmed_duration: number;
};

export type OpeningRecapSpec = {
  start: number;
  settle_start: number;
  end: number;
  order: 'reverse';
  layout: 'single' | 'grid';
  batch_size: number;
};

export type TimelineMeta = {
  version: number;
  audio: string;
  duration: number; // seconds
  width: number;
  height: number;
  fps: number;
  background: string;
  photo_scale: number;
  trim?: TrimDecision;
  opening_recap?: OpeningRecapSpec;
  input_hash?: string;
  plan_checksum?: string;
  branding?: Branding;
  /** 渲染时覆盖注入的照片签名落款开关;缺省 false */
  sign?: boolean;
  /** 渲染时覆盖注入的呈现层模板 id(见 renderer/src/templates.ts);缺省不应用模板 */
  templateId?: string;
  lyrics_mode?: 'original' | 'bilingual' | 'none';
  chapters?: {enabled: boolean; day_count: number; card_count: number};
  /** 渲染时注入的歌名和作者，不写回 timeline.json */
  audio_credit?: string;
  /** 渲染前已预归一化的内部音频 URL，不写回 timeline.json */
  renderAudio?: string;
};

export type Timeline = {
  meta: TimelineMeta;
  photos: VisualClip[];
  subtitles: SubtitleLine[];
  beats?: {
    bpm: number;
    downbeats: number[];
  };
};
