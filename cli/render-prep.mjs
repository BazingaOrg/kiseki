/**
 * 渲染前资产准备：照片预缩放/胶片预冲洗 + 源音频响度预归一 + 跨机型自适应并发计算。
 *
 * 所有磁盘缓存均严格有界（条数 + 字节双上限 LRU 自动淘汰，并清理异常中断残留的 .tmp 文件），
 * 绝不向用户素材夹写入任何缓存文件；运行时只硬链进本次临时 serveDir/.kiseki-prep/，
 * 任务结束随 serveDir 立即删除。
 */

import {spawn, spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {develop} from '../film/src/index.mjs';
import {readSourceStat, sourceIdentity} from './image-identity.mjs';
import {sourceRuntimeLayout} from './runtime-layout.mjs';
import {envWithoutSecrets} from './secret-env.mjs';

const GIB = 1024 ** 3;
export const RESERVE_MEM_BYTES = 4 * GIB;
export const MEM_PER_WORKER_BYTES = 2 * GIB;
export const DEFAULT_HARD_CONCURRENCY_CAP = 4;

export const MAX_PREP_ENTRIES = 300;
export const MAX_PREP_BYTES = 250 * 1024 * 1024;
export const MAX_AUDIO_NORM_ENTRIES = 10;
export const MAX_AUDIO_NORM_BYTES = 100 * 1024 * 1024;
export const STALE_TMP_MS = 10 * 60 * 1000;

export const PREP_URL_PREFIX = '/.kiseki-prep/';

const TARGET_LUFS = -14;
const TARGET_TP = -1.5;

const PREP_ENTRY_RE = /^[a-f0-9]{24}_(\d+)x(\d+)\.(jpg|png)$/;
const AUDIO_ENTRY_RE = /^[a-f0-9]{24}\.m4a$/;
const TMP_ENTRY_RE = /\.tmp(\.[a-z0-9]+)?$/i;

/**
 * 按总内存估算可安全同时运行的 Chromium 渲染页数量：
 * 预留 4 GiB 给系统与前台软件，每路渲染页按 2 GiB 预算；低配 8 GiB 机器自动压到 2，4 GiB 压到 1。
 */
export const resolveMemoryConcurrencyCap = (totalMemBytes = os.totalmem()) => {
  if (!Number.isFinite(totalMemBytes) || totalMemBytes <= 0) return 1;
  return Math.max(1, Math.floor((totalMemBytes - RESERVE_MEM_BYTES) / MEM_PER_WORKER_BYTES));
};

/** 批量静态图导出与离线预处理的跨机型并发数。 */
export const resolveBoundedConcurrency = ({
  jobCount,
  parallelism,
  totalMemBytes = os.totalmem(),
  hardCap = DEFAULT_HARD_CONCURRENCY_CAP,
} = {}) => {
  if (jobCount !== undefined && jobCount <= 1) return 1;
  const cpuCap = Math.max(1, Math.round((parallelism ?? 1) / 2));
  const memCap = resolveMemoryConcurrencyCap(totalMemBytes);
  const limit = Math.min(cpuCap, memCap, hardCap);
  return jobCount === undefined ? Math.max(1, limit) : Math.max(1, Math.min(jobCount, limit));
};

/** 清理缓存目录里的崩溃残留 .tmp 文件，并按条数与总字节双上限 LRU 淘汰最旧文件。 */
export const pruneBoundedCache = (dir, {
  entryPattern,
  maxEntries,
  maxBytes,
  now = Date.now(),
  keepNames = null,
} = {}) => {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  const entries = [];
  let totalBytes = 0;
  for (const name of names) {
    const full = path.join(dir, name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (TMP_ENTRY_RE.test(name)) {
      if (now - stat.mtimeMs >= STALE_TMP_MS) {
        try { fs.rmSync(full, {force: true}); removed += 1; } catch {}
      }
      continue;
    }
    if (entryPattern && !entryPattern.test(name)) continue;
    entries.push({name, full, size: stat.size, atimeMs: stat.atimeMs || stat.mtimeMs});
    totalBytes += stat.size;
  }
  if (entries.length <= maxEntries && totalBytes <= maxBytes) return removed;

  entries.sort((a, b) => a.atimeMs - b.atimeMs);
  const targetEntries = Math.floor(maxEntries * 0.75);
  const targetBytes = Math.floor(maxBytes * 0.75);
  let remainingCount = entries.length;
  let remainingBytes = totalBytes;

  for (const entry of entries) {
    if (remainingCount <= targetEntries && remainingBytes <= targetBytes) break;
    if (keepNames?.has(entry.name)) continue;
    try {
      fs.rmSync(entry.full, {force: true});
      removed += 1;
      remainingCount -= 1;
      remainingBytes -= entry.size;
    } catch {}
  }
  return removed;
};

/** 解析 ffmpeg `-f image2pipe -vcodec pam` 输出的单个 PAM 帧（宽、高、RGBA 像素）。 */
export const parsePamRgba = (buffer) => {
  const marker = Buffer.from('ENDHDR\n');
  const endIndex = buffer.indexOf(marker);
  if (endIndex < 0) return null;
  const header = buffer.subarray(0, endIndex).toString('ascii');
  const width = Number(header.match(/^WIDTH\s+(\d+)$/m)?.[1] ?? 0);
  const height = Number(header.match(/^HEIGHT\s+(\d+)$/m)?.[1] ?? 0);
  const depth = Number(header.match(/^DEPTH\s+(\d+)$/m)?.[1] ?? 0);
  if (!(width > 0 && height > 0 && depth === 4)) return null;
  const pixelOffset = endIndex + marker.length;
  const expectedBytes = width * height * 4;
  if (buffer.length < pixelOffset + expectedBytes) return null;
  return {
    width,
    height,
    data: new Uint8ClampedArray(buffer.buffer, buffer.byteOffset + pixelOffset, expectedBytes),
  };
};

const runFfmpegBuffer = (ffmpeg, args, stdinBuffer = null) =>
  new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, {
      env: envWithoutSecrets(),
      stdio: [stdinBuffer ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      ...(process.platform === 'win32' ? {windowsHide: true} : {}),
    });
    const out = [];
    let stderr = '';
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-2000); });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(stderr.trim() || `ffmpeg 退出码 ${code}`));
    });
    if (stdinBuffer) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinBuffer);
    }
  });

const runFfmpegFile = (ffmpeg, args, stdinBuffer = null) =>
  new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, {
      env: envWithoutSecrets(),
      stdio: [stdinBuffer ? 'pipe' : 'ignore', 'ignore', 'pipe'],
      ...(process.platform === 'win32' ? {windowsHide: true} : {}),
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-2000); });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `ffmpeg 退出码 ${code}`));
    });
    if (stdinBuffer) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinBuffer);
    }
  });

const probeImageDimensions = (ffprobe, filePath) => {
  const result = spawnSync(ffprobe, [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', filePath,
  ], {encoding: 'utf8', env: envWithoutSecrets()});
  if (result.status !== 0) return null;
  const match = result.stdout.trim().match(/^(\d+)x(\d+)$/);
  return match ? {width: Number(match[1]), height: Number(match[2])} : null;
};

const photoPrepHash = (absPath, stat, limit, film, bakedGrain) => {
  const parts = [
    'prep-v1',
    sourceIdentity(absPath, stat, limit),
    film && film.strength > 0 ? JSON.stringify({
      roll: film.roll,
      strength: film.strength,
      sourceLook: film.sourceLook ?? null,
      date: film.date ?? null,
      seed: film.seed ?? 1,
      bakedGrain,
    }) : 'plain',
  ];
  return crypto.createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 24);
};

const findCachedPrep = (cacheDir, hash, ext) => {
  let names;
  try {
    names = fs.readdirSync(cacheDir);
  } catch {
    return null;
  }
  const prefix = `${hash}_`;
  const suffix = `.${ext}`;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
    const match = PREP_ENTRY_RE.exec(name);
    if (!match) continue;
    const full = path.join(cacheDir, name);
    try { fs.utimesSync(full, new Date(), new Date()); } catch {}
    return {
      name,
      absPath: full,
      width: Number(match[1]),
      height: Number(match[2]),
    };
  }
  return null;
};

const prepareOnePhoto = async ({absPath, limit, film, bakedGrain, cacheDir, runtime}) => {
  const stat = readSourceStat(absPath);
  if (!stat) return null;
  const activeFilm = film && film.strength > 0 ? film : null;
  const ext = bakedGrain ? 'png' : 'jpg';
  const hash = photoPrepHash(absPath, stat, limit, activeFilm, bakedGrain);
  const existing = findCachedPrep(cacheDir, hash, ext);
  if (existing) return existing;

  const tmpSuffix = `${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp.${ext}`;
  const tmpPath = path.join(cacheDir, `${hash}.${tmpSuffix}`);

  try {
    let width;
    let height;
    if (!activeFilm) {
      await runFfmpegFile(runtime.ffmpeg, [
        '-y', '-v', 'error', '-i', `file:${absPath}`,
        '-vf', `scale='min(${limit},iw)':'min(${limit},ih)':force_original_aspect_ratio=decrease`,
        '-frames:v', '1',
        ...(ext === 'jpg' ? ['-q:v', '2'] : []),
        tmpPath,
      ]);
      const dims = probeImageDimensions(runtime.ffprobe, tmpPath);
      if (!dims) {
        fs.rmSync(tmpPath, {force: true});
        return null;
      }
      width = dims.width;
      height = dims.height;
    } else {
      const pamBuffer = await runFfmpegBuffer(runtime.ffmpeg, [
        '-v', 'error', '-i', `file:${absPath}`,
        '-vf', `scale='min(${limit},iw)':'min(${limit},ih)':force_original_aspect_ratio=decrease,format=rgba`,
        '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'pam', '-',
      ]);
      const decoded = parsePamRgba(pamBuffer);
      if (!decoded) return null;
      width = decoded.width;
      height = decoded.height;
      const developed = develop(decoded, {
        roll: activeFilm.roll,
        strength: activeFilm.strength,
        sourceLook: activeFilm.sourceLook ?? null,
        date: activeFilm.date ?? null,
        seed: activeFilm.seed ?? 1,
        grain: bakedGrain,
      });
      const rawBuffer = Buffer.from(developed.data.buffer, developed.data.byteOffset, developed.data.byteLength);
      await runFfmpegFile(runtime.ffmpeg, [
        '-y', '-v', 'error',
        '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-i', 'pipe:0',
        '-frames:v', '1',
        ...(ext === 'jpg' ? ['-q:v', '2'] : []),
        tmpPath,
      ], rawBuffer);
    }

    const finalName = `${hash}_${width}x${height}.${ext}`;
    const finalPath = path.join(cacheDir, finalName);
    try {
      fs.renameSync(tmpPath, finalPath);
    } catch {
      fs.rmSync(tmpPath, {force: true});
      if (!fs.existsSync(finalPath)) return null;
    }
    return {name: finalName, absPath: finalPath, width, height};
  } catch {
    fs.rmSync(tmpPath, {force: true});
    return null;
  }
};

const runWithPool = async (items, concurrency, worker) => {
  const results = new Array(items.length);
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({length: Math.min(concurrency, items.length)}, runWorker));
  return results;
};

/**
 * 为本次渲染提前缩放（并在启用胶片时离线冲洗）所有去重后的照片，写入有界缓存。
 * 失败的单张照片静默回退原图路径，绝不阻断渲染。
 */
export const prepareRenderPhotos = async (clips, {
  resolvePhotoPath,
  maxEdge,
  bakedGrain = false,
  runtime = sourceRuntimeLayout,
  concurrency = resolveBoundedConcurrency({parallelism: os.availableParallelism?.() ?? os.cpus().length}),
  onProgress,
} = {}) => {
  const cacheDir = path.join(runtime.cacheRoot, 'render-prep');
  try {
    fs.mkdirSync(cacheDir, {recursive: true});
  } catch {
    return {preparedByKey: new Map(), prepFiles: []};
  }

  const unique = new Map();
  for (const clip of clips) {
    if (!clip || typeof clip.src !== 'string') continue;
    const filmKey = clip.film && clip.film.strength > 0 ? JSON.stringify(clip.film) : '';
    const key = `${clip.src}\0${filmKey}`;
    if (!unique.has(key)) {
      unique.set(key, {key, src: clip.src, absPath: resolvePhotoPath(clip.src), film: clip.film ?? null});
    }
  }
  const list = [...unique.values()];
  if (list.length === 0) return {preparedByKey: new Map(), prepFiles: []};

  let completed = 0;
  const preparedByKey = new Map();
  const keepNames = new Set();
  const prepFiles = [];

  await runWithPool(list, Math.max(1, concurrency), async (item) => {
    const ready = await prepareOnePhoto({
      absPath: item.absPath,
      limit: maxEdge,
      film: item.film,
      bakedGrain,
      cacheDir,
      runtime,
    });
    completed += 1;
    onProgress?.(completed / list.length);
    if (ready) {
      preparedByKey.set(item.key, {
        ...ready,
        url: `${PREP_URL_PREFIX}${ready.name}`,
        predeveloped: Boolean(item.film && item.film.strength > 0),
      });
      if (!keepNames.has(ready.name)) {
        keepNames.add(ready.name);
        prepFiles.push({name: ready.name, absPath: ready.absPath});
      }
    }
  });

  pruneBoundedCache(cacheDir, {
    entryPattern: PREP_ENTRY_RE,
    maxEntries: MAX_PREP_ENTRIES,
    maxBytes: MAX_PREP_BYTES,
    keepNames,
  });

  return {preparedByKey, prepFiles};
};

/**
 * 渲染前对源音频做响度测量与线性归一，写入有界缓存。
 * 这样 Remotion 直接把已归一化的音频编进成片，省掉渲染后再扫描、重写整支大 MP4 的开销。
 */
export const prepareNormalizedAudio = (audioAbsPath, {runtime = sourceRuntimeLayout} = {}) => {
  const stat = readSourceStat(audioAbsPath);
  if (!stat) return {status: 'skipped', reason: 'missing'};
  const cacheDir = path.join(runtime.cacheRoot, 'audio-norm');
  try {
    fs.mkdirSync(cacheDir, {recursive: true});
  } catch {
    return {status: 'skipped', reason: 'cache-unavailable'};
  }
  const hash = crypto.createHash('sha1').update(`audio-norm-v1\0${sourceIdentity(audioAbsPath, stat, 0)}`).digest('hex').slice(0, 24);
  const cachedName = `${hash}.m4a`;
  const cachedPath = path.join(cacheDir, cachedName);
  if (fs.existsSync(cachedPath)) {
    try { fs.utimesSync(cachedPath, new Date(), new Date()); } catch {}
    return {
      status: 'normalized',
      cached: true,
      url: `${PREP_URL_PREFIX}${cachedName}`,
      prepFile: {name: cachedName, absPath: cachedPath},
    };
  }

  const probe = spawnSync(runtime.ffmpeg, [
    '-hide_banner', '-nostats', '-i', `file:${audioAbsPath}`,
    '-map', 'a:0', '-af', `loudnorm=I=${TARGET_LUFS}:TP=${TARGET_TP}:LRA=11:print_format=json`,
    '-f', 'null', '-',
  ], {encoding: 'utf8', env: envWithoutSecrets()});
  const match = probe.stderr?.match(/\{[\s\S]*?\}/);
  if (probe.error || probe.status !== 0 || !match) {
    return {status: 'failed', reason: probe.error?.code === 'ENOENT' ? 'enoent' : 'probe-failed'};
  }
  let measuredInfo;
  try {
    measuredInfo = JSON.parse(match[0]);
  } catch {
    return {status: 'failed', reason: 'parse-failed'};
  }
  const measured = parseFloat(measuredInfo.input_i);
  const measuredTp = parseFloat(measuredInfo.input_tp);
  if (!Number.isFinite(measured)) return {status: 'failed', reason: 'invalid-lufs'};
  if (Math.abs(measured - TARGET_LUFS) <= 1.0 && measuredTp <= -1.0) {
    return {status: 'already-ok', measured};
  }

  const tmpPath = path.join(cacheDir, `${hash}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp.m4a`);
  const af = `loudnorm=I=${TARGET_LUFS}:TP=${TARGET_TP}:LRA=11:linear=true:measured_I=${measuredInfo.input_i}:measured_TP=${measuredInfo.input_tp}:measured_LRA=${measuredInfo.input_lra}:measured_thresh=${measuredInfo.input_thresh}:offset=${measuredInfo.target_offset}`;
  const enc = spawnSync(runtime.ffmpeg, [
    '-hide_banner', '-nostats', '-y', '-i', `file:${audioAbsPath}`,
    '-vn', '-af', af, '-c:a', 'aac', '-b:a', '256k', tmpPath,
  ], {encoding: 'utf8', env: envWithoutSecrets()});
  if (enc.error || enc.status !== 0 || !fs.existsSync(tmpPath)) {
    fs.rmSync(tmpPath, {force: true});
    return {status: 'failed', reason: 'encode-failed'};
  }
  try {
    fs.renameSync(tmpPath, cachedPath);
  } catch {
    fs.rmSync(tmpPath, {force: true});
    if (!fs.existsSync(cachedPath)) return {status: 'failed', reason: 'rename-failed'};
  }
  pruneBoundedCache(cacheDir, {
    entryPattern: AUDIO_ENTRY_RE,
    maxEntries: MAX_AUDIO_NORM_ENTRIES,
    maxBytes: MAX_AUDIO_NORM_BYTES,
    keepNames: new Set([cachedName]),
  });
  return {
    status: 'normalized',
    cached: false,
    measured,
    url: `${PREP_URL_PREFIX}${cachedName}`,
    prepFile: {name: cachedName, absPath: cachedPath},
  };
};
