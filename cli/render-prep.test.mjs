import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  parsePamRgba,
  pruneBoundedCache,
  resolveBoundedConcurrency,
  resolveMemoryConcurrencyCap,
} from './render-prep.mjs';

const GiB = 1024 ** 3;

test('memory concurrency cap scales conservatively across 4GB/8GB/16GB/32GB hosts', () => {
  assert.equal(resolveMemoryConcurrencyCap(4 * GiB), 1);
  assert.equal(resolveMemoryConcurrencyCap(8 * GiB), 2);
  assert.equal(resolveMemoryConcurrencyCap(16 * GiB), 6);
  assert.equal(resolveMemoryConcurrencyCap(32 * GiB), 14);
});

test('bounded concurrency respects jobCount, CPU, memory, and hard cap together', () => {
  assert.equal(resolveBoundedConcurrency({jobCount: 1, parallelism: 12, totalMemBytes: 32 * GiB}), 1);
  assert.equal(resolveBoundedConcurrency({jobCount: 80, parallelism: 4, totalMemBytes: 16 * GiB}), 2);
  assert.equal(resolveBoundedConcurrency({jobCount: 80, parallelism: 12, totalMemBytes: 8 * GiB}), 2);
  assert.equal(resolveBoundedConcurrency({jobCount: 80, parallelism: 16, totalMemBytes: 32 * GiB}), 4);
  assert.equal(resolveBoundedConcurrency({jobCount: 3, parallelism: 16, totalMemBytes: 32 * GiB}), 3);
});

test('pruneBoundedCache enforces entry count, byte budget, keepNames, and stale tmp cleanup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiseki-prep-prune-'));
  try {
    const names = [0, 1, 2, 3, 4].map((i) => `${i.toString(16).padStart(24, '0')}_100x100.jpg`);
    const now = Date.now();
    names.forEach((name, idx) => {
      const full = path.join(dir, name);
      fs.writeFileSync(full, Buffer.alloc(1024, idx));
      const t = new Date(now - (10 - idx) * 60_000);
      fs.utimesSync(full, t, t);
    });
    const staleTmp = path.join(dir, 'abc.123.deadbeef.tmp.jpg');
    const freshTmp = path.join(dir, 'def.123.cafebabe.tmp.jpg');
    fs.writeFileSync(staleTmp, 'x');
    fs.writeFileSync(freshTmp, 'x');
    const old = new Date(now - 30 * 60_000);
    fs.utimesSync(staleTmp, old, old);

    // maxEntries=4 -> 5 files exceed limit -> prune oldest down to 75% (3), keep names[0] protected.
    const removed = pruneBoundedCache(dir, {
      entryPattern: /^[a-f0-9]{24}_\d+x\d+\.jpg$/,
      maxEntries: 4,
      maxBytes: 100 * 1024,
      now,
      keepNames: new Set([names[0]]),
    });
    assert.equal(removed, 3); // 1 staleTmp + 2 oldest non-protected entries (names[1], names[2])
    assert.equal(fs.existsSync(staleTmp), false);
    assert.equal(fs.existsSync(freshTmp), true);
    assert.equal(fs.existsSync(path.join(dir, names[0])), true, 'protected entry must stay');
    assert.equal(fs.existsSync(path.join(dir, names[1])), false);
    assert.equal(fs.existsSync(path.join(dir, names[2])), false);
    assert.equal(fs.existsSync(path.join(dir, names[3])), true);
    assert.equal(fs.existsSync(path.join(dir, names[4])), true);

    // Byte budget enforcement: 3 remaining files = 3072 bytes; limit 2048 -> target 1536 -> keeps only 1 newest.
    const byteRemoved = pruneBoundedCache(dir, {
      entryPattern: /^[a-f0-9]{24}_\d+x\d+\.jpg$/,
      maxEntries: 100,
      maxBytes: 2048,
      now,
    });
    assert.equal(byteRemoved, 2);
    assert.equal(fs.existsSync(path.join(dir, names[4])), true);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('parsePamRgba parses valid 4-channel PAM header and rejects invalid buffers', () => {
  const header = Buffer.from('P7\nWIDTH 2\nHEIGHT 1\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n', 'ascii');
  const pixels = Buffer.from([10, 20, 30, 255, 40, 50, 60, 255]);
  const parsed = parsePamRgba(Buffer.concat([header, pixels]));
  assert.ok(parsed);
  assert.equal(parsed.width, 2);
  assert.equal(parsed.height, 1);
  assert.deepEqual([...parsed.data], [10, 20, 30, 255, 40, 50, 60, 255]);

  assert.equal(parsePamRgba(Buffer.from('not a pam')), null);
  assert.equal(parsePamRgba(Buffer.concat([header, Buffer.from([1, 2])])), null);
});
