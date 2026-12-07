/**
 * Remotion bundle 共享 helper:视频 render 与 still 共用同一套打包配置.
 *
 * 为避免每次导出单张静态图或渲染视频都从零跑 Webpack,编译产物按
 * renderer/film 源码指纹缓存在 cacheRoot/renderer-bundle/ 下,并严格只保留
 * 最新 1 份(旧指纹与崩溃残留目录在写入时立即清理).每次运行只创建一个轻量
 * 临时目录,把缓存文件软链/硬链过去并挂上本次独立的 publicDir,cleanup 时立删.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';

import {sourceRuntimeLayout} from './runtime-layout.mjs';

export const RENDERER = sourceRuntimeLayout.rendererRoot;
export const MAX_BUNDLE_CACHE_ENTRIES = 1;

const BUNDLE_CACHE_SCHEMA = 'v1';
const READY_MARKER = '.kiseki-bundle-ready';
const STALE_TMP_MS = 30 * 60 * 1000;
const STALE_SERVE_MS = 6 * 60 * 60 * 1000;
const SERVE_PREFIX = '.serve-';
const inFlightBuilds = new Map();

const loadBundler = (rendererRoot) => {
  const requireRenderer = createRequire(path.join(rendererRoot, 'package.json'));
  return requireRenderer('@remotion/bundler').bundle;
};

const walkFiles = (root, prefix, out) => {
  let entries;
  try {
    entries = fs.readdirSync(root, {withFileTypes: true});
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.')) continue;
    const full = path.join(root, entry.name);
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      walkFiles(full, rel, out);
    } else if (entry.isFile()) {
      if (/\.test\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      try {
        const stat = fs.statSync(full);
        out.push(`${rel}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
      } catch {}
    }
  }
};

/** 计算 renderer + film 源码与依赖指纹;源码目录不存在时返回 null(回退无缓存). */
export const computeRendererFingerprint = (rendererRoot, sourceRoot = path.dirname(rendererRoot)) => {
  const rendererSrc = path.join(rendererRoot, 'src');
  if (!fs.existsSync(rendererSrc)) return null;
  const records = [`schema:${BUNDLE_CACHE_SCHEMA}`, `platform:${process.platform}`];
  walkFiles(rendererSrc, 'renderer/src', records);
  walkFiles(path.join(sourceRoot, 'film', 'src'), 'film/src', records);
  walkFiles(path.join(sourceRoot, 'film', 'luts'), 'film/luts', records);
  for (const file of ['package.json', 'package-lock.json', 'tsconfig.json']) {
    const full = path.join(rendererRoot, file);
    try {
      const stat = fs.statSync(full);
      if (stat.isFile()) records.push(`renderer/${file}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
    } catch {}
  }
  if (records.length <= 2) return null;
  return crypto.createHash('sha256').update(records.join('\n')).digest('hex').slice(0, 16);
};

/** 清理缓存目录里的旧指纹与崩溃残留 .tmp- 目录,确保最多只保留 maxEntries 份. */
export const pruneBundleCache = (cacheDir, {keep = null, maxEntries = MAX_BUNDLE_CACHE_ENTRIES, now = Date.now()} = {}) => {
  let entries;
  try {
    entries = fs.readdirSync(cacheDir, {withFileTypes: true});
  } catch {
    return 0;
  }
  let removed = 0;
  const live = [];
  for (const entry of entries) {
    const full = path.join(cacheDir, entry.name);
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
    if (entry.name.startsWith('.tmp-') || entry.name.startsWith(SERVE_PREFIX)) {
      const ttl = entry.name.startsWith(SERVE_PREFIX) ? STALE_SERVE_MS : STALE_TMP_MS;
      if (now - mtimeMs >= ttl) {
        try { fs.rmSync(full, {recursive: true, force: true}); removed += 1; } catch {}
      }
      continue;
    }
    if (!/^[a-f0-9]{16}$/.test(entry.name)) continue;
    if (!fs.existsSync(path.join(full, READY_MARKER))) {
      if (now - mtimeMs >= STALE_TMP_MS) {
        try { fs.rmSync(full, {recursive: true, force: true}); removed += 1; } catch {}
      }
      continue;
    }
    live.push({name: entry.name, full, mtimeMs});
  }
  live.sort((a, b) => {
    if (a.name === keep) return -1;
    if (b.name === keep) return 1;
    return b.mtimeMs - a.mtimeMs;
  });
  for (const item of live.slice(Math.max(0, maxEntries))) {
    if (item.name === keep) continue;
    try { fs.rmSync(item.full, {recursive: true, force: true}); removed += 1; } catch {}
  }
  return removed;
};

const copyOrHardlinkTree = (srcDir, dstDir) => {
  for (const entry of fs.readdirSync(srcDir, {withFileTypes: true})) {
    if (entry.name === 'public' || entry.name === READY_MARKER) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(dst, {recursive: true});
      copyOrHardlinkTree(src, dst);
    } else if (entry.isFile()) {
      try {
        fs.linkSync(src, dst);
      } catch {
        fs.copyFileSync(src, dst);
      }
    }
  }
};

const mountPrepFiles = (serveDir, prepFiles) => {
  if (!Array.isArray(prepFiles) || prepFiles.length === 0) return;
  const prepDir = path.join(serveDir, '.kiseki-prep');
  fs.mkdirSync(prepDir, {recursive: true});
  for (const file of prepFiles) {
    if (!file?.name || !file?.absPath || !fs.existsSync(file.absPath)) continue;
    const dst = path.join(prepDir, path.basename(file.name));
    try {
      fs.linkSync(file.absPath, dst);
    } catch {
      fs.copyFileSync(file.absPath, dst);
    }
  }
};

const materializeServeDir = (cacheDir, cachedDir, publicDir, prepFiles = []) => {
  fs.mkdirSync(cacheDir, {recursive: true});
  const serveDir = fs.mkdtempSync(path.join(cacheDir, SERVE_PREFIX));
  try {
    // Remotion 静态服务器拒绝指向 serveUrl 之外的文件软链；
    // 同盘硬链零拷贝且 realpath 落在 serveDir 内，public 仍按 Remotion 原生方式软链。
    copyOrHardlinkTree(cachedDir, serveDir);
    mountPrepFiles(serveDir, prepFiles);
    const publicLink = path.join(serveDir, 'public');
    if (fs.existsSync(publicDir)) {
      fs.symlinkSync(publicDir, publicLink, process.platform === 'win32' ? 'junction' : 'dir');
    } else {
      fs.mkdirSync(publicLink, {recursive: true});
    }
    return serveDir;
  } catch (error) {
    fs.rmSync(serveDir, {recursive: true, force: true});
    throw error;
  }
};

const runUncachedBundle = async (publicDir, {rendererRoot, bundle, onProgress}) => {
  let bundleDir = null;
  let serveUrl;
  try {
    serveUrl = await bundle({
      entryPoint: path.join(rendererRoot, 'src/index.ts'),
      publicDir,
      rootDir: rendererRoot,
      symlinkPublicDir: true,
      enableCaching: false,
      onDirectoryCreated: (directory) => {
        bundleDir = directory;
      },
      onProgress,
      webpackOverride: (config) => ({
        ...config,
        module: {
          ...config.module,
          rules: [
            ...(config.module?.rules ?? []),
            {test: /\.(ttf|otf|woff2?)$/, type: 'asset/resource'},
          ],
        },
      }),
    });
  } catch (error) {
    if (bundleDir) fs.rmSync(bundleDir, {recursive: true, force: true});
    throw error;
  }
  return {
    serveUrl,
    bundleDir,
    cleanup: () => {
      if (!bundleDir) return;
      fs.rmSync(bundleDir, {recursive: true, force: true});
    },
  };
};

const ensureCachedBundle = async ({cacheDir, fingerprint, rendererRoot, publicDir, bundle, onProgress, maxEntries}) => {
  const targetDir = path.join(cacheDir, fingerprint);
  if (fs.existsSync(path.join(targetDir, READY_MARKER))) {
    try { fs.utimesSync(targetDir, new Date(), new Date()); } catch {}
    onProgress?.(1);
    return targetDir;
  }

  const inflightKey = `${cacheDir}:${fingerprint}`;
  const existing = inFlightBuilds.get(inflightKey);
  if (existing) {
    const dir = await existing;
    onProgress?.(1);
    return dir;
  }

  const buildPromise = (async () => {
    fs.mkdirSync(cacheDir, {recursive: true});
    const stagingDir = path.join(cacheDir, `.tmp-${fingerprint}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    let createdDir = null;
    try {
      const builtDir = await bundle({
        entryPoint: path.join(rendererRoot, 'src/index.ts'),
        publicDir,
        rootDir: rendererRoot,
        outDir: stagingDir,
        symlinkPublicDir: true,
        enableCaching: false,
        onDirectoryCreated: (directory) => {
          createdDir = directory;
        },
        onProgress,
        webpackOverride: (config) => ({
          ...config,
          module: {
            ...config.module,
            rules: [
              ...(config.module?.rules ?? []),
              {test: /\.(ttf|otf|woff2?)$/, type: 'asset/resource'},
            ],
          },
        }),
      });
      const sourceDir = builtDir || createdDir || stagingDir;
      // 缓存副本绝不保留某个具体项目的 public 软链,避免跨素材夹串目录.
      fs.rmSync(path.join(sourceDir, 'public'), {recursive: true, force: true});
      fs.writeFileSync(path.join(sourceDir, READY_MARKER), `${fingerprint}\n`);
      if (!fs.existsSync(path.join(targetDir, READY_MARKER))) {
        try {
          fs.renameSync(sourceDir, targetDir);
        } catch {
          // 并发进程刚好写入完成时,丢弃本次 staging 副本即可.
          fs.rmSync(sourceDir, {recursive: true, force: true});
          if (!fs.existsSync(path.join(targetDir, READY_MARKER))) throw new Error('缓存渲染器 bundle 失败');
        }
      } else {
        fs.rmSync(sourceDir, {recursive: true, force: true});
      }
      pruneBundleCache(cacheDir, {keep: fingerprint, maxEntries});
      return targetDir;
    } catch (error) {
      fs.rmSync(stagingDir, {recursive: true, force: true});
      if (createdDir && createdDir !== stagingDir) fs.rmSync(createdDir, {recursive: true, force: true});
      throw error;
    }
  })();

  inFlightBuilds.set(inflightKey, buildPromise);
  try {
    return await buildPromise;
  } finally {
    if (inFlightBuilds.get(inflightKey) === buildPromise) inFlightBuilds.delete(inflightKey);
  }
};

/**
 * @param {string} publicDir
 * @param {{onProgress?: (value: number) => void, runtime?: object, bundle?: Function, useCache?: boolean, maxCacheEntries?: number, prepFiles?: Array<{name: string, absPath: string}>}} [opts]
 * @returns {Promise<{serveUrl: string, bundleDir: string | null, cached?: boolean, cleanup: () => void}>}
 */
export const bundleRenderer = async (publicDir, opts = {}) => {
  const runtime = opts.runtime ?? sourceRuntimeLayout;
  const rendererRoot = runtime.rendererRoot ?? RENDERER;
  const sourceRoot = runtime.sourceRoot ?? path.dirname(rendererRoot);
  const bundle = opts.bundle ?? loadBundler(rendererRoot);
  const useCache = opts.useCache !== false && Boolean(runtime.cacheRoot);
  const fingerprint = useCache ? computeRendererFingerprint(rendererRoot, sourceRoot) : null;

  if (!fingerprint) {
    const result = await runUncachedBundle(publicDir, {rendererRoot, bundle, onProgress: opts.onProgress});
    if (result.bundleDir && opts.prepFiles?.length) mountPrepFiles(result.bundleDir, opts.prepFiles);
    return result;
  }

  const cacheDir = path.join(runtime.cacheRoot, 'renderer-bundle');
  pruneBundleCache(cacheDir, {keep: fingerprint, maxEntries: opts.maxCacheEntries ?? MAX_BUNDLE_CACHE_ENTRIES});
  const hadCache = fs.existsSync(path.join(cacheDir, fingerprint, READY_MARKER));
  const cachedDir = await ensureCachedBundle({
    cacheDir,
    fingerprint,
    rendererRoot,
    publicDir,
    bundle,
    onProgress: opts.onProgress,
    maxEntries: opts.maxCacheEntries ?? MAX_BUNDLE_CACHE_ENTRIES,
  });
  const serveDir = materializeServeDir(cacheDir, cachedDir, publicDir, opts.prepFiles);
  return {
    serveUrl: serveDir,
    bundleDir: serveDir,
    cached: hadCache,
    cleanup: () => {
      fs.rmSync(serveDir, {recursive: true, force: true});
    },
  };
};

export const loadRemotionRenderer = (runtime = sourceRuntimeLayout) =>
  createRequire(path.join(runtime.rendererRoot, 'package.json'))('@remotion/renderer');
