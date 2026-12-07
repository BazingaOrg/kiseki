import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {createRuntimeLayout} from './runtime-layout.mjs';
import {bundleRenderer, computeRendererFingerprint, pruneBundleCache} from './bundle.mjs';

const makeRuntime = ({withSources = false} = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiseki-bundle-'));
  if (withSources) {
    fs.mkdirSync(path.join(root, 'renderer', 'src'), {recursive: true});
    fs.writeFileSync(path.join(root, 'renderer', 'src', 'index.ts'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(root, 'renderer', 'package.json'), '{"name":"r"}\n');
  }
  return createRuntimeLayout({
    sourceRoot: root,
    cacheRoot: path.join(root, 'cache'),
    rendererRoot: path.join(root, 'renderer'),
    tempRoot: path.join(root, 'tmp'),
  });
};

const stubBundle = (observe) => async (args) => {
  observe?.(args);
  const outDir = args.outDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'remotion-webpack-bundle-'));
  fs.mkdirSync(path.join(outDir, 'public'), {recursive: true});
  fs.writeFileSync(path.join(outDir, 'index.html'), '<html></html>');
  args.onDirectoryCreated?.(outDir);
  return outDir;
};

test('a bundle uses a temporary output and removes it on cleanup', async () => {
  const runtime = makeRuntime();
  let argumentsSeen;
  const bundled = await bundleRenderer('/album', {
    runtime,
    bundle: stubBundle((args) => { argumentsSeen = args; }),
  });
  assert.equal(argumentsSeen.publicDir, '/album');
  assert.equal(argumentsSeen.symlinkPublicDir, true);
  assert.equal(argumentsSeen.enableCaching, false);
  assert.equal(argumentsSeen.outDir, undefined);
  assert.ok(fs.existsSync(path.join(bundled.bundleDir, 'index.html')));
  bundled.cleanup();
  assert.equal(fs.existsSync(bundled.bundleDir), false);
});

test('concurrent bundles keep their materials isolated through cleanup', async () => {
  const runtime = makeRuntime();
  const [first, second] = await Promise.all([
    bundleRenderer('/first/album', {runtime, bundle: stubBundle()}),
    bundleRenderer('/second/album', {runtime, bundle: stubBundle()}),
  ]);
  assert.notEqual(first.bundleDir, second.bundleDir);
  fs.writeFileSync(path.join(second.bundleDir, 'public', 'photo.jpg'), 'second');
  first.cleanup();
  assert.equal(fs.existsSync(first.bundleDir), false);
  assert.equal(fs.readFileSync(path.join(second.bundleDir, 'public', 'photo.jpg'), 'utf8'), 'second');
  second.cleanup();
  assert.equal(fs.existsSync(second.bundleDir), false);
});

test('a failed bundle removes its own output directory', async () => {
  const runtime = makeRuntime();
  let directory;
  await assert.rejects(bundleRenderer('/album', {
    runtime,
    bundle: async (args) => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kiseki-failed-bundle-'));
      args.onDirectoryCreated(directory);
      throw new Error('bundle failed');
    },
  }), /bundle failed/);
  assert.equal(fs.existsSync(directory), false);
});

test('reuses cached renderer bundle across albums with isolated public dirs and prunes old fingerprints', async () => {
  const runtime = makeRuntime({withSources: true});
  const root = path.dirname(runtime.rendererRoot);
  const albumA = path.join(root, 'album-a');
  const albumB = path.join(root, 'album-b');
  fs.mkdirSync(albumA, {recursive: true});
  fs.mkdirSync(albumB, {recursive: true});
  fs.writeFileSync(path.join(albumA, 'a.jpg'), 'A');
  fs.writeFileSync(path.join(albumB, 'b.jpg'), 'B');

  let builds = 0;
  const fakeBundle = stubBundle(() => { builds += 1; });

  const first = await bundleRenderer(albumA, {runtime, bundle: fakeBundle});
  assert.equal(builds, 1);
  assert.equal(first.cached, false);
  assert.equal(fs.readFileSync(path.join(first.serveUrl, 'public', 'a.jpg'), 'utf8'), 'A');

  const second = await bundleRenderer(albumB, {runtime, bundle: fakeBundle});
  assert.equal(builds, 1, 'second run should hit renderer bundle cache');
  assert.equal(second.cached, true);
  assert.notEqual(first.serveUrl, second.serveUrl);
  assert.equal(fs.readFileSync(path.join(second.serveUrl, 'public', 'b.jpg'), 'utf8'), 'B');

  first.cleanup();
  assert.equal(fs.existsSync(first.serveUrl), false);
  assert.equal(fs.readFileSync(path.join(second.serveUrl, 'public', 'b.jpg'), 'utf8'), 'B');
  second.cleanup();
  assert.equal(fs.existsSync(second.serveUrl), false);

  const cacheDir = path.join(runtime.cacheRoot, 'renderer-bundle');
  const firstFingerprint = computeRendererFingerprint(runtime.rendererRoot, root);
  assert.ok(fs.existsSync(path.join(cacheDir, firstFingerprint)));

  // Modify renderer source -> fingerprint changes -> rebuilds and immediately prunes old fingerprint.
  const indexFile = path.join(runtime.rendererRoot, 'src', 'index.ts');
  fs.writeFileSync(indexFile, 'export const v = 2; // changed\n');
  const secondFingerprint = computeRendererFingerprint(runtime.rendererRoot, root);
  assert.notEqual(secondFingerprint, firstFingerprint);

  const third = await bundleRenderer(albumA, {runtime, bundle: fakeBundle});
  assert.equal(builds, 2);
  assert.equal(third.cached, false);
  third.cleanup();

  assert.equal(fs.existsSync(path.join(cacheDir, firstFingerprint)), false, 'old fingerprint must be pruned immediately');
  assert.equal(fs.existsSync(path.join(cacheDir, secondFingerprint)), true);
});

test('pruneBundleCache removes stale .tmp directories without touching active ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiseki-bundle-prune-'));
  const staleTmp = path.join(dir, '.tmp-old');
  const freshTmp = path.join(dir, '.tmp-fresh');
  fs.mkdirSync(staleTmp);
  fs.mkdirSync(freshTmp);
  const oldDate = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(staleTmp, oldDate, oldDate);

  const removed = pruneBundleCache(dir);
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(fs.existsSync(freshTmp), true);
  fs.rmSync(dir, {recursive: true, force: true});
});
