import type {AudioCandidate, ExifResponse, FilmPatch, FilmSettings, LyricsCandidate, LyricsPreview, LyricsSearchResult, LyricsValidation} from './types';

const MAX_EXIF_CACHE = 500;
const exifCache = new Map<string, Promise<ExifResponse>>();

/** 共享有界 EXIF 缓存，供 PhotoGrid、PhotoLightbox 和 Darkroom 复用。 */
export const fetchExif = (photoPath: string, signal?: AbortSignal): Promise<ExifResponse> => {
  const cached = exifCache.get(photoPath);
  if (cached) {
    exifCache.delete(photoPath);
    exifCache.set(photoPath, cached);
    return cached;
  }
  const pending = fetch(`/api/exif?path=${encodeURIComponent(photoPath)}`, {signal})
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as ExifResponse;
    })
    .catch((error) => {
      if (exifCache.get(photoPath) === pending) exifCache.delete(photoPath);
      throw error;
    });
  exifCache.set(photoPath, pending);
  while (exifCache.size > MAX_EXIF_CACHE) {
    const oldestKey = exifCache.keys().next().value;
    if (oldestKey === undefined) break;
    exifCache.delete(oldestKey);
  }
  return pending;
};

export type ApiResult<T> =
  | {ok: true; data: T}
  | {ok: false; message: string; /** 可复制的补救文案,如安装命令 */ fix: string | null; recoveryUndoId?: string; recoveryRequired?: boolean};

/** 读取页面启动时注入的请求令牌。会启动进程或写文件的端点必须携带它。 */
export const getToken = (): string =>
  document.querySelector('meta[name="kiseki-token"]')?.getAttribute('content') ?? '';

const readFailure = async (res: Response): Promise<Extract<ApiResult<never>, {ok: false}>> => {
  const body = (await res.json().catch(() => null)) as
    | {error?: string; message?: string; fix?: string; recoveryUndoId?: string; recoveryRequired?: boolean}
    | null;
  return {
    ok: false,
    message: body?.error ?? body?.message ?? `请求没成功（HTTP ${res.status}）。`,
    fix: body?.fix ?? null,
    recoveryUndoId: body?.recoveryUndoId,
    recoveryRequired: body?.recoveryRequired,
  };
};

const getJson = async <T>(url: string): Promise<ApiResult<T>> => {
  try {
    const res = await fetch(url, {headers: {'X-Kiseki-Token': getToken()}});
    if (!res.ok) return await readFailure(res);
    return {ok: true, data: (await res.json()) as T};
  } catch {
    return {ok: false, message: '连不上 kiseki 服务，确认它还在跑。', fix: null};
  }
};

export const normalizeSearchQuery = (query: string) => query.trim().replace(/\s+/g, ' ');

export const searchAudio = (query: string): Promise<ApiResult<{candidates: AudioCandidate[]}>> =>
  getJson(`/api/fetch/audio-search?q=${encodeURIComponent(normalizeSearchQuery(query))}`);

/**
 * 不传 query 时后端从音频 tag / 文件名自己推关键词。文件名乱七八糟时那必然猜错,
 * 所以留一个手动覆盖的口子 —— CLI 里也是靠重新输关键词补救的。
 */
export const searchLyrics = (
  folder: string,
  query?: string,
): Promise<ApiResult<LyricsSearchResult>> => {
  const params = new URLSearchParams({folder});
  const normalized = query === undefined ? '' : normalizeSearchQuery(query);
  if (normalized) params.set('q', normalized);
  return getJson(`/api/fetch/lyrics-search?${params}`);
};

export const previewSignature = (name: string): Promise<ApiResult<{svg: string}>> =>
  postAsset('/api/signature', {name});

export const installLyrics = async (
  folder: string,
  id: LyricsCandidate['id'],
  provider: LyricsCandidate['provider'],
  offset = 0,
  filename?: string,
): Promise<ApiResult<{file: string}>> => {
  try {
    const res = await fetch('/api/fetch/lyrics', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Kiseki-Token': getToken()},
      body: JSON.stringify({folder, id, provider, offset, ...(filename ? {filename} : {})}),
    });
    if (!res.ok) return await readFailure(res);
    return {ok: true, data: (await res.json()) as {file: string}};
  } catch {
    return {ok: false, message: '连不上 kiseki 服务，确认它还在跑。', fix: null};
  }
};

const postAsset = async <T>(url: string, body: object): Promise<ApiResult<T>> => {
  try {
    const res = await fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json', 'X-Kiseki-Token': getToken()}, body: JSON.stringify(body)});
    if (!res.ok) return await readFailure(res);
    return {ok: true, data: (await res.json()) as T};
  } catch { return {ok: false, message: '连不上 kiseki 服务，确认它还在跑。', fix: null}; }
};

export const validateLyrics = (folder: string, id: LyricsCandidate['id'], provider: LyricsCandidate['provider'], filename?: string) =>
  postAsset<LyricsValidation>('/api/fetch/lyrics-validate', {folder, id, provider, ...(filename ? {filename} : {})});

export const fetchLyricsPreview = (folder: string, id: LyricsCandidate['id'], provider: LyricsCandidate['provider'], filename?: string) => {
  const params = new URLSearchParams({folder, id: String(id)});
  if (provider) params.set('provider', provider);
  if (filename) params.set('filename', filename);
  return getJson<LyricsPreview>(`/api/fetch/lyrics-preview?${params}`);
};

export const mutateAsset = (folder: string, assetId: string, action: 'rename' | 'delete', stem?: string) =>
  postAsset<{assetId?: string; name?: string; undoId?: string}>('/api/assets/mutate', {folder, assetId, action, stem});

export const generatePhotoCaption = (folder: string, assetId: string, hint?: string) =>
  postAsset<{caption: string}>('/api/captions/generate', {folder, assetId, ...(hint ? {hint} : {})});

export const savePhotoCaption = (folder: string, assetId: string, text: string) =>
  postAsset<{caption: string; captionEdited: boolean}>('/api/captions/text', {folder, assetId, text});

export const clearPhotoCaptions = (folder: string, expectedRevision: number, expectedFingerprint: string | null) =>
  postAsset<{cleared: number}>('/api/captions/clear', {folder, expectedRevision, expectedFingerprint});

export const saveCaptionKey = (apiKey: string) =>
  postAsset<{configured: boolean}>('/api/settings/caption-key', {apiKey});

export const installSetupTool = (tool: 'uv' | 'ffmpeg' | 'analyzer') =>
  postAsset<{ok: boolean; tool: string}>('/api/setup/install', {tool});

export const saveFilm = (folder: string, patch: FilmPatch) =>
  postAsset<FilmSettings>('/api/film', {folder, ...patch});

export const undoAssetDelete = (folder: string, undoId: string) =>
  postAsset<{restored: number}>('/api/assets/undo', {folder, undoId});

export const clearRecognizedLyrics = (folder: string) =>
  postAsset<{undoId: string}>('/api/assets/recognized-lyrics/clear', {folder});
