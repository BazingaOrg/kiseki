/**
 * 任务描述:把网页选项校验并组装为命令、参数和进度来源.
 *
 * 这里不管理子进程或任务状态,方便独立测试;JobValidationError 始终直接
 * 从 job-argv.mjs 导入,确保 HTTP 层的 instanceof 判断保持同一类身份.
 */
import fs from 'node:fs';
import path from 'node:path';

import {buildAudioFilename, installDownloadedAudio, sanitizeFilePart} from '../fetch.mjs';
import {FIXES} from '../dependencies.mjs';
import {scanFolderLoose} from '../project.mjs';
import {resolveJobs} from '../still.mjs';
import {resolveRenderOutputPath} from '../output-naming.mjs';
import {JobValidationError, buildJobInvocation} from '../job-argv.mjs';
import {requireCaptionApiKey} from '../ai/photo-caption-service.mjs';
import {captionsPathFor} from '../ai/photo-caption-cache.mjs';
import {getProject} from './project.mjs';
import {resolveSafePath} from './sandbox.mjs';
import {parseYtDlpProgress, YTDLP_PROGRESS_LABEL} from '../ytdlp.mjs';
import {sourceRuntimeLayout} from '../runtime-layout.mjs';
import {createNodeCommandResolver} from '../command-resolver.mjs';

export {JobValidationError} from '../job-argv.mjs';

const YTDLP_ID_RE = /^[A-Za-z0-9_-]{5,64}$/;
const STILL_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

const resolveStillTarget = (folder, photo) => {
  if (photo === undefined || photo === null || photo === '') return folder;
  if (typeof photo !== 'string' || !photo.trim() || /[\0\r\n]/.test(photo)) {
    throw new JobValidationError('photo', 'photo 必须是非空路径');
  }
  const safePhoto = resolveSafePath(folder, photo.trim());
  if (!safePhoto || !fs.existsSync(safePhoto)) {
    throw new JobValidationError('photo', '找不到选中的照片，请重新选择');
  }
  let stat;
  try {
    stat = fs.statSync(safePhoto);
  } catch {
    throw new JobValidationError('photo', '找不到选中的照片，请重新选择');
  }
  const realFolder = fs.existsSync(folder) ? fs.realpathSync(path.resolve(folder)) : path.resolve(folder);
  if (!stat.isFile() || path.dirname(safePhoto) !== realFolder) {
    throw new JobValidationError('photo', '只能导出当前素材夹根目录里的照片');
  }
  if (!STILL_IMAGE_EXTS.has(path.extname(safePhoto).toLowerCase())) {
    throw new JobValidationError('photo', '选中的文件不是支持的照片格式');
  }
  return safePhoto;
};

/** yt-dlp 下载进度事件的标签. */
export {parseYtDlpProgress, YTDLP_PROGRESS_LABEL};

const readOptionalString = (value, field) => {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new JobValidationError(field, `${field} 必须是字符串`);
  return value;
};

const normalizeFetchAudioMetadata = (options) => {
  const title = sanitizeFilePart(readOptionalString(options?.title, 'title'));
  if (!title) throw new JobValidationError('title', 'title 不能为空');
  const artist = sanitizeFilePart(readOptionalString(options?.artist, 'artist'));
  return {title, artist};
};

const buildFetchAudioSpec = ({folder, options, tempParent, commandResolver}) => {
  const id = options?.id;
  if (typeof id !== 'string' || !YTDLP_ID_RE.test(id)) {
    throw new JobValidationError('id', 'id 必须是 yt-dlp 视频 id(字母、数字、- 和 _)');
  }
  const {title, artist} = normalizeFetchAudioMetadata(options);
  const tempDir = fs.mkdtempSync(path.join(tempParent, 'kiseki-fetch-'));
  const finalFilename = buildAudioFilename({title, artist, ext: '.m4a'});
  return {
    ...commandResolver.tool('ytDlp', [
      '-x', '--audio-format', 'm4a', '--no-playlist', '--newline', '--no-color',
      '-o', path.join(tempDir, '%(title)s.%(ext)s'),
      `https://www.youtube.com/watch?v=${id}`,
    ], {stdio: ['ignore', 'pipe', 'pipe']}),
    tempDir,
    progressSource: 'ytdlp-stdout',
    outputPaths: [path.join(folder, 'audio', finalFilename)],
    finalize: (code, {stderrTail = [], spawnFailed = false, youtubeUnreachable = false, task = null} = {}) => {
      try {
        if (spawnFailed) {
          return {ok: false, events: [{kind: 'error', text: `起不了 yt-dlp,确认它已安装并在 PATH 里.${FIXES['yt-dlp']}`}]};
        }
        if (code !== 0) {
          const detail = stderrTail.length > 0 ? `\n${stderrTail.join('\n')}` : '';
          const text = youtubeUnreachable
            ? `连不上 YouTube，这次没能获取音频。可以把歌放到素材夹里继续。${detail}`
            : `这次没能获取音频。可以换一个结果，或把歌放到素材夹里。${detail}`;
          return {ok: false, events: [{kind: 'error', text}]};
        }
        const audios = scanFolderLoose(tempDir).audios;
        if (audios.length !== 1) {
          return {ok: false, events: [{kind: 'error', text: '下载结果不是单个音频文件'}]};
        }
        const filename = buildAudioFilename({title, artist, ext: path.extname(audios[0])});
        const installed = installDownloadedAudio({
          source: path.join(tempDir, audios[0]),
          folder,
          filename,
          task,
        });
        return {ok: true, events: [{kind: 'success', text: `音频已就绪: ${installed}`}]};
      } catch (error) {
        return {ok: false, events: [{kind: 'error', text: error.message}]};
      } finally {
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    },
  };
};

/**
 * 按 kind 分派出命令、参数和进度来源.
 * @param {{kind: string, folder: string, options?: object, tempParent?: string}} params
 */
export const buildJobSpec = ({kind, folder, options = {}, tempParent, runtime = sourceRuntimeLayout, commandResolver = createNodeCommandResolver({runtime})}) => {
  tempParent ??= runtime.tempRoot;
  if (kind === 'fetch-audio') return buildFetchAudioSpec({folder, options, tempParent, commandResolver});

  if ((kind === 'render' || kind === 'still') && options?.photoCaption === true && options?.photoCaptionMode !== 'existing') {
    throw new JobValidationError('photoCaptionMode', '请先到素材页生成图片旁白，制作时只使用已有内容');
  }
  let captionGenerationNeeded = false;
  if (kind === 'captions') {
    const project = getProject(folder, folder);
    const allPrepared = project.status === 200 && project.body.photos.length > 0
      && project.body.assets.photos.items.every((item) => Boolean(item.caption));
    captionGenerationNeeded = !allPrepared;
    if (!allPrepared) {
      try {
        requireCaptionApiKey();
      } catch (error) {
        throw new JobValidationError('photoCaption', error instanceof Error ? error.message : String(error));
      }
    }
  }
  const stillTarget = kind === 'still' ? resolveStillTarget(folder, options?.photo) : folder;
  const invocationOptions = kind === 'still' && stillTarget !== folder ? {...options, photo: stillTarget} : options;
  const {argv, env} = buildJobInvocation({kind, folder, options: invocationOptions});
  return {
    ...commandResolver.cli(argv, {
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      omitEnvKeys: captionGenerationNeeded ? [] : ['DEEPSEEK_API_KEY'],
      env: {
      KISEKI_JSON_PROGRESS: '1',
      ...(captionGenerationNeeded ? {} : {KISEKI_DISABLE_CAPTION_KEY: '1'}),
      ...env,
      },
    }),
    progressSource: 'fd3',
    finalize: null,
    // Job leases always claim the project itself. Keep output paths explicit in
    // the spec so callers that need narrower future output claims have one API.
    outputPaths: kind === 'captions'
      ? [captionsPathFor(folder)]
      : kind === 'render'
      ? [resolveRenderOutputPath({
        folder,
        output: options.output ?? null,
        exif: options.exif,
        sign: options.sign,
        photoCaption: options.photoCaption,
        dark: options.dark,
        portrait: options.format === 'portrait',
        square: options.format === 'square',
        draft: options.draft,
        template: options.template ?? null,
        lyricsMode: options.lyricsMode,
      })]
      : kind === 'still'
        ? resolveJobs(stillTarget, options.output ?? null, {
          exif: options.exif, sign: options.sign, photoCaption: options.photoCaption, dark: options.dark,
          portrait: options.format === 'portrait', square: options.format === 'square',
        }).jobs.map((job) => job.outPath)
        : [],
  };
};
