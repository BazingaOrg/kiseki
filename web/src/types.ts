import type {SourceLook} from '../../film/src/index.mjs';

export interface DirEntry {
  name: string;
  path: string;
  isProject: boolean;
}

export interface DirsResponse {
  path: string;
  parent: string | null;
  dirs: DirEntry[];
  root: string;
}

export type ProjectSelection = 'sandbox' | 'native';

export interface RuntimeResponse {
  projectSelection: ProjectSelection;
  root: string | null;
  photoCaptionConfigured?: boolean;
  portableTools?: boolean;
}

export type LyricsMode = 'original' | 'bilingual' | 'none';

export const LYRICS_MODE_EVENT = 'kiseki-lyrics-mode';

export const lyricsModeStorageKey = (folder: string) => `kiseki-lyrics-mode:${folder}`;

export interface LyricLine {
  time: number;
  text: string;
  translation?: {
    text: string;
    lang: 'zh';
  };
  /** 只有本地识别的歌词才有;低于渲染阈值的行成片里不会显示字幕 */
  confidence?: number | null;
  /** 来自 .lrc 空时间戳的结束边界；Web 展示最长 8 秒 */
  until?: number | null;
}

/** 与 renderer/src/theme.ts 的 SUBTITLE.confidenceThreshold 保持一致 */
export const RENDER_CONFIDENCE_THRESHOLD = 0.6;

export type AssetKind = 'photo' | 'audio' | 'lyrics' | 'still' | 'video';
export type AssetOrigin = 'source' | 'output';
export type AssetState = 'empty' | 'ready' | 'ambiguous';

/** /api/project 的只读资产项。id 由当前路径派生，改名后会变化。 */
export interface AssetItem {
  id: string;
  kind: AssetKind;
  origin: AssetOrigin;
  name: string;
  path: string;
  preview: {type: 'image'; path: string} | null;
  /** 独立 LRC 仅展示，不能单独改变其与音频的配对关系。 */
  manageable?: boolean;
  actionHint?: string | null;
  mtimeMs?: number;
  shotTime?: string | null;
  caption?: string;
  captionHint?: string;
  captionEdited?: boolean;
}

export interface AssetCollection {
  kind: AssetKind;
  origin: AssetOrigin;
  items: AssetItem[];
  /** 只有唯一候选才有主资产；多份文件必须由后续选择流程处理。 */
  primaryId: string | null;
  state: AssetState;
}

export interface FilmChoice {
  roll: string | null;
  strength: number;
}

export interface FilmSettings extends FilmChoice {
  version: 1;
  photos: Record<string, FilmChoice>;
}

export interface FilmPatch {
  roll?: string | null;
  strength?: number;
  photo?: {assetId: string; roll?: string | null; strength?: number; inherit?: true};
}

export interface ProjectResponse {
  film?: FilmSettings;
  captionRevision?: number;
  captionItemCount?: number;
  captionCacheFingerprint?: string | null;
  captionCacheInvalid?: boolean;
  path: string;
  name: string;
  /** 当前后端授权根目录。能否切换由 RuntimeResponse.projectSelection 决定。 */
  root: string;
  photos: string[];
  audio: string | null;
  audioCount: number;
  /** 新版 /api/project 的全量音频；可选仅用于兼容旧的测试夹具与旧服务端。 */
  audios?: string[];
  lyricsFile: string | null;
  lyricsCount: number;
  /** 新版 /api/project 的全量歌词文件；可选仅用于兼容旧的测试夹具与旧服务端。 */
  lyricsFiles?: string[];
  assets?: {
    photos: AssetCollection;
    audios: AssetCollection;
    lyrics: AssetCollection;
    stills: AssetCollection;
    videos: AssetCollection;
  };
  lyrics: LyricLine[] | null;
  /** 歌词来自用户自备的 .lrc,还是本地识别的产物 */
  lyricsSource: 'lrc' | 'recognized' | null;
  /** 只有无任何物理 LRC 且识别 JSON 可用时才能重新识别或清除。 */
  recognizedLyricsManageable?: boolean;
  /** output/metadata/lyrics.json —— 识别过的产物是否存在 */
  recognizedLyricsPath: string | null;
  recognizedLyricsStatus?: 'ready' | 'instrumental' | null;
  /** output/metadata/timeline.json —— 规划过时间线,说明这个素材夹渲染过 */
  timelinePath: string | null;
  unsupportedVideos: string[];
  /** 这次成片片尾白场上的字。素材夹没写 outro_text 时是 Thanks for watching :) */
  outroText?: string;
  output: {
    stills: string[];
    videos: string[];
  };
}

export interface DoctorCheck {
  id: string;
  ok: boolean;
  optional: boolean;
  line: string;
  fix: string | null;
}

export interface DoctorResponse {
  ok: boolean;
  checks: DoctorCheck[];
}

/**
 * 环境检查的三态。'loading' 与 'unavailable' 必须分开:两者都"没有依赖数据",
 * 但前者只是还没查完(不该判死),后者是查不了(不能再声称"可以开工")。
 */
export type DoctorState = DoctorResponse | 'loading' | 'unavailable';

/**
 * yt-dlp 搜索结果(GET /api/fetch/audio-search)。
 * duration 是 yt-dlp 的 `duration_string`(如 "3:45");按秒给也认,见 candidateDuration。
 * 服务端按来源顺序以稳定 id 去重后最多返回 10 条；uploader 仅供展示，不参与落盘命名。
 */
export interface AudioCandidate {
  id: string;
  title: string;
  duration: string | number | null;
  uploader: string;
}

/** 歌词搜索结果(GET /api/fetch/lyrics-search)。delta 是与本地音频的时长差(秒)，列表最多 10 条。 */
export interface LyricsCandidate {
  id: string | number;
  provider?: 'lrclib' | 'amll';
  sourceName?: string;
  album?: string;
  filename?: string;
  warnings?: string[];
  title: string;
  artist: string;
  duration: number | null;
  delta: number | null;
  /** 候选的歌名/歌手与本地音频标签是否同时可信匹配。 */
  metadataMatch: boolean;
  synced: boolean;
}

export interface LyricsPreview {
  lines: LyricLine[];
  provider: 'lrclib' | 'amll';
  sourceName: string;
  translationCount: number;
  lineCount: number;
  authors?: string[];
  warnings?: string[];
}

export interface LyricsSearchResult {
  candidates: LyricsCandidate[];
  query: string;
  warnings?: string[];
}

export interface LyricsValidation {
  status: 'matched' | 'offset' | 'mismatch' | 'inconclusive';
  anchorCount: number;
  recommendedOffset: number | null;
  spread: number | null;
}

export interface ExifData {
  camera?: string;
  lens?: string;
  params?: string[];
  datetime?: string;
}

export interface ExifResponse {
  path: string;
  exif: ExifData | null;
  displayable: boolean;
  shotTime?: string | null;
  sourceLook?: SourceLook | null;
  date?: string | null;
}
