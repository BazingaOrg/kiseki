/** 汇总素材夹清单与产物；EXIF 保持按需读取，避免拖慢目录切换。 */
import fs from 'node:fs';
import path from 'node:path';

import {cacheHit, readCaptionCacheState, captionsPathFor} from '../ai/photo-caption-cache.mjs';
import {PREVIEW_WIDTH, readSourceStat, sourceIdentityRecord} from '../image-identity.mjs';
import {normalizePhotoKey} from '../ai/photo-key.mjs';
import {DEFAULT_OUTRO_TEXT, effectiveOutroText} from '../branding.mjs';
import {loadProjectConfig} from '../config.mjs';
import {emptyFilmSettings, filmSettingsPathFor, readFilmSettings} from '../film-settings.mjs';
import {resolveProjectPaths, scanFolderLoose} from '../project.mjs';
import {parseLrc} from '../lrc.mjs';
import {readUsableRecognizedLyrics, recognizedLyricsStatus} from '../recognized-lyrics.mjs';
import {readCachedExif} from './exif.mjs';
import {resolveSafePath} from './sandbox.mjs';

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

const safeMetadataPath = (folder, target) => {
  const relative = path.relative(folder, target);
  let cursor = folder;
  for (const [index, part] of relative.split(path.sep).entries()) {
    cursor = path.join(cursor, part);
    let stat;
    try { stat = fs.lstatSync(cursor); } catch (error) { return error?.code === 'ENOENT' ? target : null; }
    const final = index === relative.split(path.sep).length - 1;
    if (stat.isSymbolicLink() || (final ? !stat.isFile() : !stat.isDirectory())) return null;
    try { if (fs.realpathSync.native(cursor) !== cursor) return null; } catch { return null; }
  }
  return target;
};

const assetItem = ({kind, origin, folder, relativePath, manageable = true, actionHint = null, captions = null}) => {
  const assetPath = path.join(folder, relativePath);
  const key = kind === 'photo' ? normalizePhotoKey(folder, assetPath) : null;
  let captionItem = null;
  if (key && captions) {
    try {
      const stat = fs.lstatSync(assetPath);
      const parent = path.dirname(assetPath);
      const parentStat = fs.lstatSync(parent);
      if (stat.isFile() && !stat.isSymbolicLink() && parentStat.isDirectory() && !parentStat.isSymbolicLink()
        && fs.realpathSync.native(assetPath) === assetPath && fs.realpathSync.native(parent) === parent) {
        const identityStat = readSourceStat(assetPath);
        if (identityStat) captionItem = cacheHit(captions, key, sourceIdentityRecord(key, identityStat, PREVIEW_WIDTH));
      }
    } catch {}
  }
  const captionText = captionItem?.text;
  const caption = typeof captionText === 'string' && captionText.trim() ? captionText.trim() : null;
  const hintText = captionItem?.hint;
  const captionHint = typeof hintText === 'string' && hintText.trim() ? hintText.trim() : null;
  return {
    id: `${kind}:${relativePath}`,
    kind,
    origin,
    name: path.basename(relativePath),
    path: assetPath,
    preview: kind === 'photo' || kind === 'still' ? {type: 'image', path: assetPath} : null,
    manageable,
    actionHint,
    ...(caption ? {caption} : {}),
    ...(captionHint ? {captionHint} : {}),
    ...(caption && captionItem?.edited === true ? {captionEdited: true} : {}),
  };
};

const assetCollection = ({kind, origin, folder, relativePaths, captions = null}) => {
  const items = relativePaths.map((relativePath) => {
    return assetItem({kind, origin, folder, relativePath, captions});
  });
  return {
    kind,
    origin,
    items,
    primaryId: items.length === 1 ? items[0].id : null,
    state: items.length === 0 ? 'empty' : items.length === 1 ? 'ready' : 'ambiguous',
  };
};

/**
 * 把 keepGaps 解析出来的空文本行折叠成上一句的 `until`,自己不出现在结果里.
 * 前端据此知道"这一句到点该收了",间奏期间不再有行被高亮.
 * @param {{time: number, text: string}[]} entries
 * @returns {{time: number, text: string, until: number|null}[]}
 */
export const withGapEnds = (entries) => {
  const out = [];
  for (const entry of entries) {
    if (entry.text) {
      out.push({time: entry.time, text: entry.text, until: null, ...(entry.translation ? {translation: entry.translation} : {})});
      continue;
    }
    // 空行:标记上一句的结束.开头就是空行则无事可做.
    if (out.length > 0) out[out.length - 1].until = entry.time;
  }
  return out;
};

const listOutputFiles = (outputDir, exts) => {
  if (!fs.existsSync(outputDir)) return [];
  try {
    return fs.readdirSync(outputDir, {withFileTypes: true})
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.kiseki-partial-') && exts.has(path.extname(entry.name).toLowerCase()))
      .map((entry) => path.join(outputDir, entry.name))
      .sort();
  } catch {
    return [];
  }
};

/**
 * @param {string} root 允许访问的根目录
 * @param {string} requestedPath 素材夹绝对路径
 * @returns {{status: number, body: object}}
 */
export const getProject = (root, requestedPath) => {
  const safePath = resolveSafePath(root, requestedPath);
  if (!safePath) return {status: 403, body: {error: '路径越界或无效'}};
  let stat;
  try {
    stat = fs.statSync(safePath);
  } catch {
    return {status: 404, body: {error: '路径不存在'}};
  }
  if (!stat.isDirectory()) return {status: 400, body: {error: '不是文件夹'}};

  const {photos, audios, lyrics, videos: unsupportedVideos} = scanFolderLoose(safePath);
  const {lyricsPath, timelinePath} = resolveProjectPaths(safePath);

  // 歌词优先用用户自备的 .lrc(手工校对过,最准),没有才退回本地识别的产物.
  // 两者归一成同一个 {time, text}[],前端不必关心来源差异.
  let lyricsEntries = null;
  let lyricsSource = null;
  if (lyrics.length === 1) {
    try {
      // keepGaps:把"只有时间戳没有文本"的行也读进来,转成上一句的 until.
      // 没有它,间奏那十几秒里上一句会一直挂着高亮不消失.
      const parsed = withGapEnds(parseLrc(fs.readFileSync(path.join(safePath, lyrics[0]), 'utf8'), {keepGaps: true}));
      // 只在真解析出行时才认作歌词来源.空文件、或只有 [ti:]/[ar:] 标签的 .lrc
      // 会让 parseLrc 返回 [],若把它当成"有 .lrc"就会永久遮蔽已识别的歌词
      if (parsed.length > 0) {
        lyricsEntries = parsed;
        lyricsSource = 'lrc';
      }
    } catch {
      lyricsEntries = null;
    }
  }
  if (lyricsEntries === null && lyrics.length === 0) {
    try {
      const recognized = readUsableRecognizedLyrics(lyricsPath);
      const segments = recognized?.segments ?? [];
      const normalized = segments
        .filter((segment) => typeof segment?.start === 'number' && typeof segment?.text === 'string')
        .map((segment) => {
          const translationText = segment.translation?.lang === 'zh' && typeof segment.translation.text === 'string'
            ? segment.translation.text.trim()
            : '';
          return {
            time: segment.start,
            text: segment.text.trim(),
            confidence: typeof segment.confidence === 'number' ? segment.confidence : null,
            ...(translationText ? {translation: {text: translationText, lang: 'zh'}} : {}),
          };
        })
        // parseLrc 自己会排序,识别产物则原样保留 whisper 的输出顺序;
        // 前端找当前行是"遇到第一个更晚的就停",乱序会让高亮卡住
        .sort((a, b) => a.time - b.time);
      if (normalized.length > 0) {
        lyricsEntries = normalized;
        lyricsSource = 'recognized';
      }
    } catch {
      // 没识别过或文件损坏,歌词就是没有 —— 不阻断其余信息
      lyricsEntries = null;
    }
  }

  const outputDir = path.join(safePath, 'output');
  const stills = listOutputFiles(path.join(outputDir, 'stills'), IMAGE_EXTS);
  const exportedVideos = listOutputFiles(outputDir, VIDEO_EXTS);
  let captions = null;
  let captionCacheState = null;
  try {
    const captionCachePath = safeMetadataPath(safePath, captionsPathFor(safePath));
    captionCacheState = captionCachePath ? readCaptionCacheState(captionCachePath) : null;
    captions = captionCacheState?.cache ?? null;
  } catch {
    captions = null;
  }
  const photoAssets = assetCollection({kind: 'photo', origin: 'source', folder: safePath, relativePaths: photos, captions});
  const audioAssets = assetCollection({kind: 'audio', origin: 'source', folder: safePath, relativePaths: audios});
  const lyricsAssets = assetCollection({kind: 'lyrics', origin: 'source', folder: safePath, relativePaths: lyrics});
  const stillAssets = assetCollection({
    kind: 'still',
    origin: 'output',
    folder: safePath,
    relativePaths: stills.map((file) => path.relative(safePath, file)),
  });
  const videoAssets = assetCollection({
    kind: 'video',
    origin: 'output',
    folder: safePath,
    relativePaths: exportedVideos.map((file) => path.relative(safePath, file)),
  });

  const existsFile = (target) => {
    try {
      return fs.statSync(target).isFile();
    } catch {
      return false;
    }
  };

  let film = emptyFilmSettings();
  try {
    const filmPath = safeMetadataPath(safePath, filmSettingsPathFor(safePath));
    film = filmPath ? readFilmSettings(filmPath) : emptyFilmSettings();
  } catch {
    film = emptyFilmSettings();
  }

  let outroText = DEFAULT_OUTRO_TEXT;
  try {
    const loaded = loadProjectConfig(safePath);
    outroText = effectiveOutroText(loaded.explicitKeys, loaded.values);
  } catch {
    outroText = DEFAULT_OUTRO_TEXT;
  }

  return {
    status: 200,
    body: {
      outroText,
      captionRevision: Number(captions?.revision ?? 0),
      captionItemCount: captionCacheState?.itemCount ?? 0,
      captionCacheFingerprint: captionCacheState?.fingerprint ?? null,
      captionCacheInvalid: captionCacheState?.invalid ?? false,
      film,
      path: safePath,
      name: path.basename(safePath),
      // 沙箱根.`kiseki web <folder>` 会把根锁定成那个素材夹,此时 root === path,
      // 选择器里除了它自己什么都挑不到 —— 前端据此把"切换素材夹"改成说明,
      // 而不是留一个点了只能选回原地的按钮.
      root: path.resolve(root),
      photos: photos.map((name) => path.join(safePath, name)),
      // 多份音频是 scanFolder 会报错的歧义状态,宽松扫描不报错但要让前端能提示
      audio: audios[0] ? path.join(safePath, audios[0]) : null,
      audioCount: audios.length,
      // 新字段保留全量列表;旧的 audio/lyricsFile/count 字段继续返回,避免旧 Web
      // 客户端在升级期间失效.主资产只会在唯一候选时由 assets.*.primaryId 表示.
      audios: audioAssets.items.map((item) => item.path),
      lyricsFile: lyrics.length === 1 ? path.join(safePath, lyrics[0]) : null,
      lyricsCount: lyrics.length,
      lyricsFiles: lyricsAssets.items.map((item) => item.path),
      assets: {
        photos: photoAssets,
        audios: audioAssets,
        lyrics: lyricsAssets,
        stills: stillAssets,
        videos: videoAssets,
      },
      lyrics: lyricsEntries,
      lyricsSource,
      recognizedLyricsManageable: lyricsSource === 'recognized' && lyrics.length === 0,
      recognizedLyricsPath: existsFile(lyricsPath) ? lyricsPath : null,
      recognizedLyricsStatus: existsFile(lyricsPath) ? recognizedLyricsStatus(lyricsPath) : null,
      timelinePath: existsFile(timelinePath) ? timelinePath : null,
      unsupportedVideos,
      output: {
        stills,
        videos: exportedVideos,
      },
    },
  };
};

const attachShotTimes = async (items) => {
  const batchSize = 16;
  for (let offset = 0; offset < items.length; offset += batchSize) {
    const batch = items.slice(offset, offset + batchSize);
    await Promise.all(batch.map(async (item) => {
      try {
        const stat = fs.statSync(item.path);
        if (!stat.isFile()) return;
        const info = await readCachedExif(item.path, stat);
        item.shotTime = info.shotTime ?? info.exif?.datetime ?? null;
      } catch {
        item.shotTime = null;
      }
    }));
  }
};

export const getProjectWithShotTimes = async (root, requestedPath) => {
  const result = getProject(root, requestedPath);
  if (result.status !== 200) return result;
  const photos = result.body?.assets?.photos?.items ?? [];
  const stills = result.body?.assets?.stills?.items ?? [];
  await attachShotTimes([...photos, ...stills]);
  return result;
};
