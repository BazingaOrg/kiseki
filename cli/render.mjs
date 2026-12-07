#!/usr/bin/env node

import {spawnSync} from 'node:child_process';
import {envWithoutSecrets} from './secret-env.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {applyBrandingOverrides} from './branding.mjs';
import {resolveAudioCredit} from './fetch.mjs';
import {bundleRenderer, loadRemotionRenderer} from './bundle.mjs';
import {commitAtomicOutput, createPartialOutput, removePartialOutput, resolveAtomicTaskId} from './atomic-output.mjs';
import {FIXES} from './dependencies.mjs';
import {extractFormattedExif, readFilmSource} from './exif.mjs';
import {emptyFilmSettings, filmSettingsPathFor, filmSettingsWithOverrides, isFilmPhotoClip, readFilmSettings, resolveClipFilms} from './film-settings.mjs';
import {createPercentProgress} from './progress.mjs';
import {isRollId} from '../film/src/index.mjs';
import {resolveTemplateComposition, TEMPLATES, templateMotionZoom} from './templates.mjs';
import {term} from './term.mjs';
import {resolveChromeExecutable} from './chrome-browser.mjs';
import {sourceRuntimeLayout} from './runtime-layout.mjs';
import {validateTimeline} from './timeline-validator.mjs';
import {cacheHit, captionsPathFor, loadCaptionCache} from './ai/photo-caption-cache.mjs';
import {normalizePhotoKey} from './ai/photo-key.mjs';
import {captionPageFromBrowser, fitTopCaption} from './ai/photo-caption-fit.mjs';
import {resolveVideoPhotoScale} from '../renderer/src/photoCaptionLayout.mjs';
import {assertUnchangedSources} from './ai/photo-caption-service.mjs';
import {PREVIEW_WIDTH, readSourceStat, sourceIdentityRecord} from './image-identity.mjs';
import {scanSingleFrameDiscontinuities} from './render-frame-integrity.mjs';
import {DEFAULT_HARD_CONCURRENCY_CAP, prepareNormalizedAudio, prepareRenderPhotos, resolveBoundedConcurrency, resolveMemoryConcurrencyCap} from './render-prep.mjs';

export const detectParallelism = (osModule = os) =>
  typeof osModule.availableParallelism === 'function'
    ? osModule.availableParallelism()
    : osModule.cpus().length;

export const resolveRenderSettings = (
  {draft = false, envConcurrency = process.env.KISEKI_CONCURRENCY, parallelism = detectParallelism()} = {},
) => {
  // 默认用一半核心,不是"核数减一".后者在 10 核机器上会拉起 9 个 chromium 把
  // 机器占满,风扇狂转、其它事都别想干了 —— 这是本地工具,渲染时用户多半还在用
  // 这台机器.想要满速的人可以用 KISEKI_CONCURRENCY 自己拉上去.
  let concurrency = Math.max(1, Math.round(parallelism / 2));
  if (envConcurrency !== undefined && envConcurrency !== '') {
    if (/^\d+$/.test(envConcurrency) && Number(envConcurrency) > 0) {
      concurrency = Number(envConcurrency);
      if (concurrency > parallelism) {
        throw new Error(`KISEKI_CONCURRENCY 不能超过可用 CPU 数 ${parallelism}`);
      }
    } else if (/^(?:100|[1-9]?\d)%$/.test(envConcurrency) && envConcurrency !== '0%') {
      concurrency = Math.max(1, Math.floor(parallelism * Number.parseInt(envConcurrency, 10) / 100));
    } else {
      throw new Error('KISEKI_CONCURRENCY 必须是正整数或 1%-100%');
    }
  }
  return {
    concurrency,
    scale: draft ? 2 / 3 : 1,
    crf: draft ? 23 : 16,
    jpegQuality: draft ? 80 : 90,
  };
};

export const resolveCaptureSettings = ({
  draft = false,
  envConcurrency = process.env.KISEKI_CONCURRENCY,
  parallelism = detectParallelism(),
  totalMemBytes = os.totalmem(),
} = {}) => {
  const requested = resolveRenderSettings({draft, envConcurrency, parallelism});
  if (envConcurrency !== undefined && envConcurrency !== '') return requested;
  const memCap = resolveMemoryConcurrencyCap(totalMemBytes);
  const cap = draft ? memCap : Math.min(memCap, DEFAULT_HARD_CONCURRENCY_CAP);
  return {...requested, concurrency: Math.max(1, Math.min(requested.concurrency, cap))};
};

export const readTimeline = (timelinePath, readFileSync = fs.readFileSync) =>
  validateTimeline(JSON.parse(readFileSync(timelinePath, 'utf8')));

/** 渲染前诊断只报告最终 composition 和已解析的设置,不能拿请求参数冒充实际值. */
export const formatRenderDiagnostics = ({draft, composition, renderSettings, speed = null}) => {
  const speedDetail = speed ? `;速度档位 ${speed}` : '';
  return `实际渲染配置:${draft ? '草稿' : '正式'};${composition.width}×${composition.height};${composition.fps} fps;${composition.durationInFrames} 帧;concurrency ${renderSettings.concurrency}${speedDetail}`;
};

const TARGET_LUFS = -14;
const TARGET_TP = -1.5;
const ffmpegQuiet = (args, runtime = sourceRuntimeLayout) =>
  spawnSync(runtime.ffmpeg, ['-hide_banner', '-nostats', ...args], {encoding: 'utf8', env: envWithoutSecrets()});

const normalizeLoudness = (file, runtime = sourceRuntimeLayout) => {
  const probe = ffmpegQuiet(['-i', file, '-map', 'a:0', '-af', `loudnorm=I=${TARGET_LUFS}:TP=${TARGET_TP}:LRA=11:print_format=json`, '-f', 'null', '-'], runtime);
  const match = probe.stderr?.match(/\{[\s\S]*?\}/);
  if (probe.error?.code === 'ENOENT') {
    term.warn('找不到命令 ffmpeg,已跳过响度检查');
    term.detail(FIXES.ffmpeg);
    term.detail('运行 kiseki doctor 可一次检查全部依赖');
    return;
  }
  if (probe.error || probe.status !== 0 || !match) {
    term.warn('响度测量失败,保留原始响度');
    return;
  }
  let measuredInfo;
  try { measuredInfo = JSON.parse(match[0]); } catch {
    term.warn('响度测量结果无法解析,保留原始响度');
    return;
  }
  const measured = parseFloat(measuredInfo.input_i);
  if (Math.abs(measured - TARGET_LUFS) <= 1.0 && parseFloat(measuredInfo.input_tp) <= -1.0) {
    term.success('响度已符合目标,无需调整');
    term.detail(`${measured.toFixed(1)} LUFS,目标 ${TARGET_LUFS} LUFS`);
    return;
  }
  const tmp = `${file}.loudnorm.mp4`;
  const af = `loudnorm=I=${TARGET_LUFS}:TP=${TARGET_TP}:LRA=11:linear=true:measured_I=${measuredInfo.input_i}:measured_TP=${measuredInfo.input_tp}:measured_LRA=${measuredInfo.input_lra}:measured_thresh=${measuredInfo.input_thresh}:offset=${measuredInfo.target_offset}`;
  const enc = ffmpegQuiet(['-y', '-i', file, '-c:v', 'copy', '-af', af, '-c:a', 'aac', '-b:a', '256k', tmp], runtime);
  if (enc.error || enc.status !== 0 || !fs.existsSync(tmp)) {
    fs.rmSync(tmp, {force: true});
    term.warn('响度归一失败,保留原始响度');
    return;
  }
  try {
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, {force: true});
  }
  term.success('响度归一完成');
  term.detail(`${measured.toFixed(1)} → ${TARGET_LUFS} LUFS(真峰值 ≤ ${TARGET_TP}dB)`);
};

/**
 * 渲染时覆盖 inputProps(timeline.json 本身绝不改写):
 * dark → 黑底;sign → 落款;exif → 按 src 去重逐张提取展签,信息不足置 null;
 * template → meta.templateId(呈现层由渲染器注册表解析,见 renderer/src/templates.ts).
 * @param {object} timeline
 * @param {{exif?: boolean, sign?: boolean, photoCaption?: boolean, dark?: boolean, portrait?: boolean, square?: boolean, template?: string | null, film?: string | null, filmStrength?: number}} flags
 * @param {{resolvePhotoPath: (src: string) => string, extractExif?: typeof extractFormattedExif, onExifShortage?: (count: number) => void, publicDir?: string | null, probeAudio?: Function, audioExists?: (file: string) => boolean, readFilm?: () => object, extractFilmSource?: typeof readFilmSource}} deps
 */
const stripRuntimeCaptions = (timeline) => {
  timeline.photos = (timeline.photos ?? []).map((photo) => {
    if (!photo || typeof photo !== 'object') return photo;
    const {caption: _caption, captionLayout: _layout, ...rest} = photo;
    return rest;
  });
};

export const applyRenderVariants = async (
  timeline,
  {exif = false, sign = false, photoCaption = false, dark = false, portrait = false, square = false, template = null, lyricsMode = 'bilingual', outroText, signature, film, filmStrength} = {},
  {
    resolvePhotoPath,
    extractExif = extractFormattedExif,
    onExifShortage,
    publicDir = null,
    probeAudio,
    audioExists,
    readFilm = () => (publicDir ? readFilmSettings(filmSettingsPathFor(publicDir)) : emptyFilmSettings()),
    extractFilmSource = readFilmSource,
  } = {},
) => {
  if (!['original', 'bilingual', 'none'].includes(lyricsMode)) throw new Error('--lyrics-mode 必须是 original、bilingual 或 none');
  timeline.meta = {...timeline.meta, lyrics_mode: lyricsMode};
  if (portrait && square) throw new Error('--portrait 与 --square 不能同时使用');
  if (portrait) timeline.meta = {...timeline.meta, width: 1080, height: 1920};
  if (square) timeline.meta = {...timeline.meta, width: 1080, height: 1080};
  if (dark) {
    timeline.meta = {...timeline.meta, background: '#000000'};
  }
  if (sign) {
    timeline.meta = {...timeline.meta, sign: true};
  }
  if (template) {
    timeline.meta = {...timeline.meta, templateId: template};
  }
  if (outroText !== undefined || signature) {
    applyBrandingOverrides(timeline, {outroText, signature});
  }
  const audioCredit = resolveAudioCredit({
    audio: timeline.meta?.audio,
    publicDir,
    ...(probeAudio ? {probe: probeAudio} : {}),
    ...(audioExists ? {exists: audioExists} : {}),
  });
  if (audioCredit) timeline.meta = {...timeline.meta, audio_credit: audioCredit};
  stripRuntimeCaptions(timeline);
  const captionSources = [];
  if (photoCaption && publicDir) {
    const cache = loadCaptionCache(captionsPathFor(publicDir));
    timeline.photos = (timeline.photos ?? []).map((photo) => {
      if ((photo.kind !== undefined && photo.kind !== 'photo') || typeof photo.src !== 'string') return photo;
      const key = normalizePhotoKey(publicDir, photo.src);
      if (!key) return photo;
      const absPath = path.join(publicDir, key);
      const stat = readSourceStat(absPath);
      if (!stat) throw Object.assign(new Error('照片已变化，请重新制作'), {code: 'source-changed', failureStage: 'photo-caption'});
      const item = cacheHit(cache, key, sourceIdentityRecord(key, stat, PREVIEW_WIDTH));
      if (!item?.text) return photo;
      captionSources.push({absPath, key});
      return {
        ...photo,
        caption: item.text,
        captionPreview: {
          width: item.preview_pixel_width || 640,
          height: item.preview_pixel_height || 480,
        },
      };
    });
  }
  timeline._captionSources = captionSources;
  if (exif) {
    const exifBySrc = new Map();
    const sources = [...new Set((timeline.photos ?? [])
      .filter((clip) => (clip.kind === undefined || clip.kind === 'photo') && typeof clip.src === 'string')
      .map((photo) => photo.src))];
    for (let offset = 0; offset < sources.length; offset += 8) {
      const batch = sources.slice(offset, offset + 8);
      const entries = await Promise.all(batch.map(async (src) => [src, await extractExif(resolvePhotoPath(src))]));
      for (const [src, formatted] of entries) exifBySrc.set(src, formatted);
    }
    timeline.photos = (timeline.photos ?? []).map((photo) => {
      if ((photo.kind !== undefined && photo.kind !== 'photo') || typeof photo.src !== 'string') return photo;
      const formatted = exifBySrc.get(photo.src) ?? null;
      return {...photo, exif: formatted};
    });
    const shortage = [...exifBySrc.values()].filter((formatted) => !formatted).length;
    if (shortage > 0) onExifShortage?.(shortage);
  }
  const filmBySrc = await resolveClipFilms(timeline.photos ?? [], {
    settings: filmSettingsWithOverrides(readFilm(), {film, filmStrength}),
    photoKey: (src) => (publicDir ? normalizePhotoKey(publicDir, src) : src),
    resolvePhotoPath,
    extractFilmSource,
  });
  timeline.photos = (timeline.photos ?? []).map((photo) => {
    if (!isFilmPhotoClip(photo)) return photo;
    const {film: _film, ...rest} = photo;
    const resolved = filmBySrc.get(photo.src);
    return resolved ? {...rest, film: resolved} : rest;
  });
  return timeline;
};

export const applyCaptionLayouts = async (timeline, {page, templateId = null, motionZoom = 1} = {}) => {
  const width = timeline.meta.width;
  const height = timeline.meta.height;
  const visualScale = Math.min(width, height) / 1080;
  const hasCaption = (timeline.photos ?? []).some((photo) => (photo.kind === undefined || photo.kind === 'photo') && photo.caption);
  const bilingual = timeline.meta.lyrics_mode !== 'original'
    && timeline.meta.lyrics_mode !== 'none'
    && (timeline.subtitles ?? []).some((line) => line?.translation?.text);
  const template = TEMPLATES.find((item) => item.id === templateId);
  const photoScale = templateId === 'filmstrip' || templateId === 'polaroid'
    ? timeline.meta.photo_scale
    : resolveVideoPhotoScale({
      photoScale: timeline.meta.photo_scale,
      canvasHeight: height,
      visualScale,
      bilingual,
      hasCaption,
      fontSize: template?.captionsFontSize ?? 30,
      riseDistance: template?.captionsRise ?? 0,
    });
  let skippedLayout = 0;
  const next = [];
  for (const photo of timeline.photos ?? []) {
    if ((photo.kind !== undefined && photo.kind !== 'photo') || !photo.caption) {
      const {captionPreview: _preview, ...rest} = photo;
      next.push(rest);
      continue;
    }
    const captionLayout = await fitTopCaption({
      text: photo.caption,
      canvasWidth: width,
      canvasHeight: height,
      photoScale,
      imageWidth: photo.captionPreview?.width || 640,
      imageHeight: photo.captionPreview?.height || 480,
      visualScale,
      hasExif: Boolean(photo.exif && (photo.exif.camera || photo.exif.lens || photo.exif.params?.length || photo.exif.datetime)),
      sign: Boolean(timeline.meta?.sign),
      templateId,
      src: photo.src,
      motionZoom,
      page,
    });
    if (!captionLayout) skippedLayout += 1;
    const {captionPreview: _preview, ...rest} = photo;
    next.push({...rest, captionLayout});
  }
  timeline.photos = next;
  return {skippedLayout};
};

export const readFilmFlags = (readFlagValue) => {
  const roll = readFlagValue('--film');
  const strength = readFlagValue('--film-strength');
  if (roll !== undefined && roll !== 'none' && !isRollId(roll)) throw new Error(`--film 未知胶卷 id: ${roll}`);
  if (strength !== undefined && !(Number(strength) >= 0 && Number(strength) <= 1)) throw new Error('--film-strength 需要 0–1 之间的数字');
  return {
    ...(roll !== undefined ? {film: roll === 'none' ? null : roll} : {}),
    ...(strength !== undefined ? {filmStrength: Number(strength)} : {}),
  };
};

const main = async () => {
  const [timelineArg, outputArg, publicDirArg, ...flagArgs] = process.argv.slice(2);
  if (!timelineArg || !outputArg || !publicDirArg) {
    throw new Error(
      '用法: render.mjs <timeline.json> <output.mp4> <public-dir> [--exif] [--sign] [--dark] [--portrait|--square] [--draft] [--template <id>]\n' +
        '此为内部入口,日常请用 kiseki <folder>',
    );
  }
  const templateIndex = flagArgs.indexOf('--template');
  const lyricsModeIndex = flagArgs.indexOf('--lyrics-mode');
  const readFlagValue = (flag) => {
    const index = flagArgs.indexOf(flag);
    if (index < 0) return undefined;
    const value = flagArgs[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} 缺少参数`);
    return value;
  };
  const flags = {
    exif: flagArgs.includes('--exif'),
    sign: flagArgs.includes('--sign'),
    photoCaption: flagArgs.includes('--photo-caption'),
    dark: flagArgs.includes('--dark'),
    portrait: flagArgs.includes('--portrait'),
    square: flagArgs.includes('--square'),
    draft: flagArgs.includes('--draft'),
    template: templateIndex >= 0 ? flagArgs[templateIndex + 1] : null,
    lyricsMode: lyricsModeIndex >= 0 ? flagArgs[lyricsModeIndex + 1] ?? null : 'bilingual',
    outroText: readFlagValue('--outro-text'),
    signature: readFlagValue('--signature'),
    ...readFilmFlags(readFlagValue),
  };

  const timelinePath = path.resolve(timelineArg);
  const outputPath = path.resolve(outputArg);
  const taskId = resolveAtomicTaskId();
  const partialOutputPath = createPartialOutput(outputPath, taskId);
  const publicDir = path.resolve(publicDirArg);
  // 必须在加载 Remotion 前失败:内部入口也可直接调用,不能只依赖主 CLI.
  delete process.env.DEEPSEEK_API_KEY;
  const timeline = readTimeline(timelinePath);
  const {renderMedia, selectComposition, openBrowser} = loadRemotionRenderer();
  const progress = createPercentProgress();
  const renderSettings = resolveCaptureSettings({draft: flags.draft});
  let cleanup = () => {};
  let browser = null;

  const inputProps = await applyRenderVariants(timeline, flags, {
    resolvePhotoPath: (src) => path.join(publicDir, src),
    onExifShortage: (count) => progress.println(`└ ${count} 张照片 EXIF 信息不足,视频中不显示展签`),
    publicDir,
  });
  const captionSources = inputProps._captionSources ?? [];
  delete inputProps._captionSources;

  const browserExecutable = resolveChromeExecutable(sourceRuntimeLayout.chromium);
  try {
    fs.mkdirSync(path.dirname(outputPath), {recursive: true});

    const prepFiles = [];
    const maxEdge = Math.max(
      1024,
      Math.ceil((Math.max(inputProps.meta.width, inputProps.meta.height) * renderSettings.scale * 1.15) / 128) * 128,
    );
    const photoClipsForPrep = (inputProps.photos ?? []).filter(isFilmPhotoClip);
    if (photoClipsForPrep.length > 0) {
      const prepConcurrency = resolveBoundedConcurrency({parallelism: detectParallelism()});
      const prepared = await prepareRenderPhotos(photoClipsForPrep, {
        resolvePhotoPath: (src) => path.join(publicDir, src),
        maxEdge,
        bakedGrain: false,
        runtime: sourceRuntimeLayout,
        concurrency: prepConcurrency,
        onProgress: (value) => progress.update('Preparing photos', value),
      });
      progress.endLine();
      prepFiles.push(...prepared.prepFiles);
      if (prepared.preparedByKey.size > 0) {
        inputProps.photos = (inputProps.photos ?? []).map((clip) => {
          if (!isFilmPhotoClip(clip)) return clip;
          const filmKey = clip.film && clip.film.strength > 0 ? JSON.stringify(clip.film) : '';
          const entry = prepared.preparedByKey.get(`${clip.src}\0${filmKey}`);
          if (!entry) return clip;
          return {
            ...clip,
            renderSrc: entry.url,
            ...(entry.predeveloped && clip.film ? {
              film: {
                ...clip.film,
                predeveloped: true,
                predevelopedSize: {width: entry.width, height: entry.height},
              },
            } : {}),
          };
        });
      }
    }

    let audioPreNormalized = false;
    if (!flags.draft && inputProps.meta?.audio) {
      const audioAbsPath = path.join(publicDir, inputProps.meta.audio);
      const audioPrep = prepareNormalizedAudio(audioAbsPath, {runtime: sourceRuntimeLayout});
      if (audioPrep.status === 'normalized' && audioPrep.prepFile) {
        inputProps.meta = {...inputProps.meta, renderAudio: audioPrep.url};
        prepFiles.push(audioPrep.prepFile);
        audioPreNormalized = true;
        term.detail(audioPrep.cached
          ? '音频响度已命中缓存'
          : `源音频响度已预归一: ${audioPrep.measured.toFixed(1)} → ${TARGET_LUFS} LUFS`);
      } else if (audioPrep.status === 'already-ok') {
        audioPreNormalized = true;
        term.detail(`源音频响度已符合目标 (${audioPrep.measured.toFixed(1)} LUFS)`);
      }
    }

    const bundled = await bundleRenderer(publicDir, {
      prepFiles,
      onProgress: (value) => progress.update('Bundling code', value),
    });
    cleanup = bundled.cleanup;
    // 后面的 detail 会另起一行;只收束 bundling 的活动 TTY 行,不把整个
    // progress 生命周期提前 finish,renderMedia 仍复用它进入渲染阶段.
    progress.endLine();

    if (flags.photoCaption) {
      browser = await openBrowser('chrome', {logLevel: 'error', browserExecutable});
      const bundledCleanup = bundled.cleanup;
      cleanup = () => {
        Promise.resolve(browser.close({silent: true})).catch(() => {});
        bundledCleanup();
      };
    }
    const composition = await selectComposition({
      serveUrl: bundled.serveUrl,
      id: resolveTemplateComposition(flags.template),
      inputProps,
      logLevel: 'error',
      browserExecutable,
      ...(browser ? {puppeteerInstance: browser} : {}),
    });
    if (flags.photoCaption) {
      if (captionSources.length > 0) {
        assertUnchangedSources(publicDir, captionSources, loadCaptionCache(captionsPathFor(publicDir)));
      }
      const page = await captionPageFromBrowser(browser, bundled.serveUrl);
      const {skippedLayout} = await applyCaptionLayouts(inputProps, {
        page,
        templateId: flags.template,
        motionZoom: templateMotionZoom(flags.template),
      });
      if (skippedLayout > 0) progress.println(`└ 旁白排版跳过 ${skippedLayout} 张`);
    }
    const totalFrames = composition.durationInFrames;
    // 这里已拿到最终 composition;紧邻 renderMedia 输出,CLI 和 Web fd3 日志看见
    // 的都是同一份实际负载,而非原始请求或百分比历史.
    term.detail(formatRenderDiagnostics({
      draft: flags.draft,
      composition,
      renderSettings,
      speed: ['saver', 'balanced', 'full'].includes(process.env.KISEKI_RENDER_SPEED)
        ? process.env.KISEKI_RENDER_SPEED
        : null,
    }));

    if (flags.photoCaption && captionSources.length > 0) {
      assertUnchangedSources(publicDir, captionSources, loadCaptionCache(captionsPathFor(publicDir)));
    }
    const renderOptions = {
      serveUrl: bundled.serveUrl,
      composition: {...composition, props: inputProps},
      inputProps,
      ...(browser ? {puppeteerInstance: browser} : {}),
      codec: 'h264',
      ...renderSettings,
      audioCodec: 'aac',
      pixelFormat: 'yuv420p',
      outputLocation: partialOutputPath,
      overwrite: true,
      logLevel: 'error',
      browserExecutable,
      // 接管浏览器控制台输出:不再与进行中的进度行挤在同一行
      onBrowserLog: ({type, text, stackTrace}) => {
        if (type !== 'error' && type !== 'warning') return;
        const at = stackTrace?.[0]?.url
          ? ` (${stackTrace[0].url}:${stackTrace[0].lineNumber ?? '?'})`
          : '';
        progress.println(`[browser ${type}] ${text}${at}`);
      },
      onProgress: ({renderedFrames, encodedFrames}) => {
        if (renderedFrames < totalFrames) {
          progress.update('Rendering frames', renderedFrames / totalFrames);
        } else {
          progress.update('Encoding video', encodedFrames / totalFrames);
        }
      },
    };
    await renderMedia(renderOptions);
    let scan = await scanSingleFrameDiscontinuities(partialOutputPath, sourceRuntimeLayout.ffmpeg);
    if (scan.frameCount !== totalFrames || scan.found.length > 0) {
      term.warn(`检测到成片异常（${scan.frameCount}/${totalFrames} 帧，${scan.found.length} 处单帧闪动），正在用单并发重渲`);
      await renderMedia({...renderOptions, concurrency: 1});
      scan = await scanSingleFrameDiscontinuities(partialOutputPath, sourceRuntimeLayout.ffmpeg);
      if (scan.frameCount !== totalFrames || scan.found.length > 0) {
        throw new Error(`重渲后仍有异常帧: ${scan.found.join(', ') || `帧数 ${scan.frameCount}/${totalFrames}`}`);
      }
    }
    progress.update('Encoding video', 1);
    if (!flags.draft && !audioPreNormalized) {
      term.start('检查成片响度');
      normalizeLoudness(partialOutputPath);
    } else if (flags.draft) {
      term.detail('草稿模式: 跳过响度归一');
    }
    if (flags.photoCaption && captionSources.length > 0) {
      assertUnchangedSources(publicDir, captionSources, loadCaptionCache(captionsPathFor(publicDir)));
    }
    commitAtomicOutput(outputPath, partialOutputPath, {taskId});
  } finally {
    removePartialOutput(partialOutputPath);
    progress.finish();
    cleanup();
  }
};

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    if ((process.env.KISEKI_DEBUG === '1' || process.env.DEBUG === '1') && error instanceof Error && error.stack) console.error(error.stack);
    process.exitCode = 1;
  }
}
