import {develop} from '../../film/src/index.mjs';
import type {SourceLook} from '../../film/src/index.mjs';

export interface WorkerDevelopRequest {
  id: number;
  width: number;
  height: number;
  buffer: ArrayBuffer;
  roll: string;
  strength: number;
  sourceLook: SourceLook | null;
  grain: boolean;
  seed: number;
  date: string | null;
}

export interface WorkerDevelopResponse {
  id: number;
  ok: true;
  width: number;
  height: number;
  buffer: ArrayBuffer;
}

export interface WorkerDevelopError {
  id: number;
  ok: false;
  message: string;
}

self.onmessage = (event: MessageEvent<WorkerDevelopRequest>) => {
  const {id, width, height, buffer, roll, strength, sourceLook, grain, seed, date} = event.data;
  try {
    const result = develop(
      {width, height, data: new Uint8ClampedArray(buffer)},
      {roll, strength, sourceLook, grain, seed, date},
    );
    const outBuffer = result.data.buffer as ArrayBuffer;
    const reply: WorkerDevelopResponse = {id, ok: true, width: result.width, height: result.height, buffer: outBuffer};
    (self as unknown as Worker).postMessage(reply, [outBuffer]);
  } catch (error) {
    const reply: WorkerDevelopError = {
      id,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
    (self as unknown as Worker).postMessage(reply);
  }
};
