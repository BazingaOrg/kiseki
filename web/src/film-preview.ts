import {develop, filmSeedFor} from '../../film/src/index.mjs';
import type {SourceLook} from '../../film/src/index.mjs';
import type {WorkerDevelopError, WorkerDevelopRequest, WorkerDevelopResponse} from './film-preview.worker';

export interface PreviewRequest {
  url: string;
  roll: string | null;
  strength: number;
  sourceLook: SourceLook | null;
  grain: boolean;
  seed: number;
  date: string | null;
  priority?: 'high' | 'low';
  /** 同 slot 下尚未开始执行的旧任务会被新请求顶掉，避免拖滑块时积压渲染队列。 */
  slot?: string;
}

const images = new Map<string, Promise<ImageData>>();
const developed = new Map<string, Promise<string>>();
const MAX_IMAGES = 12;
const MAX_DEVELOPED = 96;

type QueuedTask = {
  slot?: string;
  cancel: () => void;
  run: () => Promise<void>;
};

const highQueue: QueuedTask[] = [];
const lowQueue: QueuedTask[] = [];
let draining = false;
let cacheEpoch = 0;

let workerInstance: Worker | null = null;
let workerNextId = 1;
const workerPending = new Map<number, {resolve: (pixels: ImageData) => void; reject: (error: Error) => void}>();

const failWorkerPending = (reason: Error) => {
  for (const entry of workerPending.values()) entry.reject(reason);
  workerPending.clear();
};

const stopWorker = () => {
  if (!workerInstance) return;
  workerInstance.terminate();
  workerInstance = null;
  failWorkerPending(new Error('worker terminated'));
};

const getWorker = (): Worker | null => {
  if (typeof Worker === 'undefined') return null;
  if (workerInstance) return workerInstance;
  try {
    const worker = new Worker(new URL('./film-preview.worker.ts', import.meta.url), {type: 'module'});
    worker.onmessage = (event: MessageEvent<WorkerDevelopResponse | WorkerDevelopError>) => {
      const payload = event.data;
      const entry = workerPending.get(payload.id);
      if (!entry) return;
      workerPending.delete(payload.id);
      if (!payload.ok) {
        entry.reject(new Error(payload.message));
        return;
      }
      entry.resolve(new ImageData(new Uint8ClampedArray(payload.buffer), payload.width, payload.height));
    };
    worker.onerror = () => {
      if (workerInstance === worker) workerInstance = null;
      worker.terminate();
      failWorkerPending(new Error('worker failed'));
    };
    workerInstance = worker;
    return worker;
  } catch {
    return null;
  }
};

const developInWorker = (source: ImageData, request: Omit<PreviewRequest, 'priority' | 'slot'>): Promise<ImageData> => {
  const worker = getWorker();
  if (!worker) {
    const result = develop(source, {
      roll: request.roll!,
      strength: request.strength,
      sourceLook: request.sourceLook,
      grain: request.grain,
      seed: request.seed,
      date: request.date,
    });
    const pixels = new ImageData(source.width, source.height);
    pixels.data.set(result.data);
    return Promise.resolve(pixels);
  }
  const id = workerNextId++;
  // 拷贝一份可转移缓冲发给 Worker，不破坏缓存里的原图 ImageData。
  const copy = new Uint8ClampedArray(source.data);
  const message: WorkerDevelopRequest = {
    id,
    width: source.width,
    height: source.height,
    buffer: copy.buffer,
    roll: request.roll!,
    strength: request.strength,
    sourceLook: request.sourceLook,
    grain: request.grain,
    seed: request.seed,
    date: request.date,
  };
  return new Promise<ImageData>((resolve, reject) => {
    workerPending.set(id, {resolve, reject});
    worker.postMessage(message, [copy.buffer]);
  });
};

const drainQueue = () => {
  if (draining) return;
  const next = highQueue.shift() ?? lowQueue.shift();
  if (!next) return;
  draining = true;
  next.run().finally(() => {
    draining = false;
    drainQueue();
  });
};

const dropSuperseded = (queue: QueuedTask[], slot: string) => {
  for (let index = queue.length - 1; index >= 0; index -= 1) {
    if (queue[index].slot === slot) {
      const [dropped] = queue.splice(index, 1);
      dropped.cancel();
    }
  }
};

const enqueue = <T,>(priority: 'high' | 'low', slot: string | undefined, work: () => Promise<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const target = priority === 'high' ? highQueue : lowQueue;
    if (slot) dropSuperseded(target, slot);
    target.push({
      slot,
      cancel: () => reject(new DOMException('superseded', 'AbortError')),
      run: () => work().then(resolve, reject),
    });
    drainQueue();
  });

const yieldToBrowser = () => new Promise((resolve) => setTimeout(resolve, 0));

const loadPixels = (url: string) => {
  let pending = images.get(url);
  if (pending) {
    images.delete(url);
    images.set(url, pending);
    return pending;
  }
  pending = new Promise<ImageData>((resolve, reject) => {
    const image = new Image();
    image.decoding = 'async';
    image.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d', {willReadFrequently: true});
      if (!context) return reject(new Error('canvas unavailable'));
      context.drawImage(image, 0, 0);
      resolve(context.getImageData(0, 0, canvas.width, canvas.height));
    };
    image.onerror = () => reject(new Error('image failed'));
    image.src = url;
  });
  pending.catch(() => images.delete(url));
  images.set(url, pending);
  while (images.size > MAX_IMAGES) {
    const oldestKey = images.keys().next().value;
    if (oldestKey === undefined) break;
    images.delete(oldestKey);
  }
  return pending;
};

const toObjectUrl = async (pixels: ImageData) => {
  const canvas = document.createElement('canvas');
  canvas.width = pixels.width;
  canvas.height = pixels.height;
  canvas.getContext('2d')!.putImageData(pixels, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
  if (!blob) throw new Error('encode failed');
  return URL.createObjectURL(blob);
};

const run = async (request: Omit<PreviewRequest, 'priority' | 'slot'>, epoch: number) => {
  const source = await loadPixels(request.url);
  if (epoch !== cacheEpoch) throw new DOMException('released', 'AbortError');
  await yieldToBrowser();
  if (epoch !== cacheEpoch) throw new DOMException('released', 'AbortError');
  const pixels = await developInWorker(source, request);
  if (epoch !== cacheEpoch) throw new DOMException('released', 'AbortError');
  const url = await toObjectUrl(pixels);
  if (epoch !== cacheEpoch) {
    URL.revokeObjectURL(url);
    throw new DOMException('released', 'AbortError');
  }
  return url;
};

export const developPreview = (request: PreviewRequest): Promise<string> => {
  if (!request.roll || request.strength <= 0) return Promise.resolve(request.url);
  const {priority = 'low', slot, ...cacheFields} = request;
  const key = JSON.stringify(cacheFields);
  const cached = developed.get(key);
  if (cached) {
    developed.delete(key);
    developed.set(key, cached);
    return cached;
  }
  const epoch = cacheEpoch;
  const pending = enqueue(priority, slot, () => run(cacheFields, epoch));
  pending.catch(() => {
    if (developed.get(key) === pending) developed.delete(key);
  });
  developed.set(key, pending);
  while (developed.size > MAX_DEVELOPED) {
    const oldest = developed.entries().next().value;
    if (!oldest) break;
    const [oldestKey, oldestPromise] = oldest;
    developed.delete(oldestKey);
    oldestPromise.then((url) => URL.revokeObjectURL(url), () => undefined);
  }
  return pending;
};

/** 离开胶片暗房时立即回收全部 Object URL、像素缓存与后台 Worker，避免常驻内存。 */
export const releasePreviewCache = () => {
  cacheEpoch += 1;
  while (highQueue.length > 0) highQueue.shift()!.cancel();
  while (lowQueue.length > 0) lowQueue.shift()!.cancel();
  for (const pending of developed.values()) {
    pending.then((url) => URL.revokeObjectURL(url), () => undefined);
  }
  developed.clear();
  images.clear();
  stopWorker();
};

export const seedFor = (assetId: string) => filmSeedFor(assetId.replace(/^photo:/, ''));
