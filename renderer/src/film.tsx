import React from 'react';
import {Img, cancelRender, continueRender, delayRender, random, useCurrentFrame} from 'remotion';
import {develop, effectiveStrength, getRoll, grainOverlay, grainScale} from '../../film/src/index.mjs';
import type {PhotoFilm} from './types';

export type GrainMode = 'baked' | 'live' | 'none';

const GRAIN_TILE = 384;
const GRAIN_VARIANTS = 6;
const MAX_DEVELOPED = 32;

type Developed = {url: string; width: number; height: number};

const developed = new Map<string, Promise<Developed>>();
const grainTiles = new Map<string, string[]>();

const bucketLimit = (raw: number) => {
  if (!Number.isFinite(raw) || raw <= 0) return 2048;
  if (raw <= 512) return 512;
  if (raw <= 1024) return 1024;
  return Math.ceil(raw / 512) * 512;
};

const loadImage = (src: string) =>
  new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`照片读取失败: ${src}`));
    image.src = src;
  });

const canvasBlobUrl = (canvas: HTMLCanvasElement, type: string) =>
  new Promise<string>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(URL.createObjectURL(blob)) : reject(new Error('胶片冲洗失败'))), type, 0.95);
  });

const developToUrl = async (src: string, film: PhotoFilm, limit: number, grain: boolean): Promise<Developed> => {
  const image = await loadImage(src);
  const fit = Math.min(1, limit / Math.max(image.naturalWidth, image.naturalHeight));
  const width = Math.max(1, Math.round(image.naturalWidth * fit));
  const height = Math.max(1, Math.round(image.naturalHeight * fit));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', {willReadFrequently: true});
  if (!context) throw new Error('胶片冲洗失败');
  context.drawImage(image, 0, 0, width, height);
  const source = context.getImageData(0, 0, width, height);
  const result = develop(source, {
    roll: film.roll,
    strength: film.strength,
    sourceLook: film.sourceLook,
    date: film.date,
    seed: film.seed,
    grain,
  });
  source.data.set(result.data);
  context.putImageData(source, 0, 0);
  // 静态导出(grain=baked)保留无损 PNG；视频帧中间产物走高质量 JPEG，大幅降低浏览器内编码耗时与内存。
  return {url: await canvasBlobUrl(canvas, grain ? 'image/png' : 'image/jpeg'), width, height};
};

const developedUrl = (src: string, film: PhotoFilm, limit: number, grain: boolean) => {
  const key = JSON.stringify([src, film, limit, grain]);
  let pending = developed.get(key);
  if (pending) {
    developed.delete(key);
    developed.set(key, pending);
    return pending;
  }
  pending = developToUrl(src, film, limit, grain).catch((error) => {
    if (developed.get(key) === pending) developed.delete(key);
    throw error;
  });
  developed.set(key, pending);
  while (developed.size > MAX_DEVELOPED) {
    const oldestKey = developed.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = developed.get(oldestKey);
    developed.delete(oldestKey);
    evicted?.then((item) => URL.revokeObjectURL(item.url)).catch(() => {});
  }
  return pending;
};

const grainAmount = (film: PhotoFilm) => {
  const roll = getRoll(film.roll);
  if (!roll) return 0;
  return roll.effects.grain * effectiveStrength(roll.id, film.strength, film.sourceLook).effects;
};

const grainTileUrls = (film: PhotoFilm, photoHeight: number) => {
  const roll = getRoll(film.roll)!;
  const scale = grainScale(photoHeight, roll.effects.grainSize);
  const amount = grainAmount(film);
  const key = JSON.stringify([roll.id, Math.round(amount * 1000), Math.round(scale * 100)]);
  const cached = grainTiles.get(key);
  if (cached) return cached;
  const canvas = document.createElement('canvas');
  canvas.width = GRAIN_TILE;
  canvas.height = GRAIN_TILE;
  const context = canvas.getContext('2d')!;
  const urls = Array.from({length: GRAIN_VARIANTS}, (_, index) => {
    const tile = grainOverlay(GRAIN_TILE, GRAIN_TILE, {
      amount,
      color: roll.effects.grainColor,
      seed: 17 + index * 101,
      scale,
    });
    const pixels = context.createImageData(GRAIN_TILE, GRAIN_TILE);
    pixels.data.set(tile.data);
    context.putImageData(pixels, 0, 0);
    return canvas.toDataURL('image/png');
  });
  grainTiles.set(key, urls);
  return urls;
};

export const useFilmImage = (src: string, film: PhotoFilm | null | undefined, limit: number, grain: GrainMode) => {
  const active = Boolean(film && film.strength > 0);
  const [image, setImage] = React.useState<{key: string; value: Developed} | null>(null);
  const requestKey = active ? JSON.stringify([src, film, limit, grain === 'baked']) : '';
  const handleRef = React.useRef<number | null>(null);

  React.useLayoutEffect(() => {
    if (!active || !film) {
      setImage(null);
      return;
    }
    if (image?.key === requestKey) return;
    const handle = delayRender(`冲洗胶片 ${src}`);
    handleRef.current = handle;
    let cancelled = false;
    developedUrl(src, film, limit, grain === 'baked')
      .then((next) => {
        if (cancelled) return;
        setImage({key: requestKey, value: next});
      })
      .catch((error) => {
        if (!cancelled) cancelRender(error);
      });
    return () => {
      cancelled = true;
      if (handleRef.current === handle) {
        handleRef.current = null;
        continueRender(handle);
      }
    };
  }, [active, src, requestKey, limit, grain]);

  React.useLayoutEffect(() => {
    if (image?.key === requestKey && handleRef.current !== null) {
      const handle = handleRef.current;
      handleRef.current = null;
      continueRender(handle);
    }
  }, [image, requestKey]);

  return image?.key === requestKey ? image.value : null;
};

const displayHeight = (image: Developed, style: React.CSSProperties) => {
  if (typeof style.height === 'number') return style.height;
  const maxWidth = typeof style.maxWidth === 'number' ? style.maxWidth : Infinity;
  const maxHeight = typeof style.maxHeight === 'number' ? style.maxHeight : Infinity;
  return image.height * Math.min(1, maxWidth / image.width, maxHeight / image.height);
};

const FilmGrain: React.FC<{film: PhotoFilm; photoHeight: number}> = ({film, photoHeight}) => {
  const frame = useCurrentFrame();
  if (grainAmount(film) <= 0.001) return null;
  const urls = grainTileUrls(film, photoHeight);
  const ox = Math.floor(random(`grain-x-${film.seed}-${frame}`) * GRAIN_TILE);
  const oy = Math.floor(random(`grain-y-${film.seed}-${frame}`) * GRAIN_TILE);
  return (
    <span
      aria-hidden
      style={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        backgroundImage: `url(${urls[frame % urls.length]})`,
        backgroundSize: `${GRAIN_TILE}px ${GRAIN_TILE}px`,
        backgroundPosition: `${ox}px ${oy}px`,
        mixBlendMode: 'overlay',
      }}
    />
  );
};

export const FilmImg: React.FC<{
  src: string;
  film?: PhotoFilm | null;
  grain?: GrainMode;
  style: React.CSSProperties;
  wrapperStyle?: React.CSSProperties;
}> = ({src, film, grain = 'live', style, wrapperStyle}) => {
  const rawLimit = Math.ceil(Math.max(Number(style.maxWidth) || 0, Number(style.maxHeight) || 0, Number(style.height) || 0) * 1.5);
  const limit = bucketLimit(rawLimit);
  const activeFilm = film && film.strength > 0 ? film : null;
  const predeveloped = Boolean(activeFilm?.predeveloped);
  const image = useFilmImage(src, predeveloped ? null : activeFilm, limit, grain);
  if (!activeFilm) return <Img src={src} style={style} />;
  if (predeveloped) {
    if (grain !== 'live') return <Img src={src} style={style} />;
    const size = activeFilm.predevelopedSize ?? {width: limit, height: limit};
    return (
      <span style={{position: 'relative', display: 'inline-flex', ...wrapperStyle}}>
        <Img src={src} style={style} />
        <FilmGrain film={activeFilm} photoHeight={displayHeight({url: src, ...size}, style)} />
      </span>
    );
  }
  if (!image) return null;
  if (grain !== 'live') return <Img src={image.url} style={style} />;
  return (
    <span style={{position: 'relative', display: 'inline-flex', ...wrapperStyle}}>
      <Img src={image.url} style={style} />
      <FilmGrain film={activeFilm} photoHeight={displayHeight(image, style)} />
    </span>
  );
};
