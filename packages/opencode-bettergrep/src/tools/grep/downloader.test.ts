import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { trackRipgrepCache } from '@better-opencode/internal/test/workspace';
import { getInstalledRipgrepPath, getRipgrepCacheDir } from './rg-cache';

const setupCache = trackRipgrepCache(getRipgrepCacheDir);
const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

test('cache readers leave an unverified binary in place and accept a matching publication', () => {
  const { binary, metadata } = setupCache();
  const script = '#!/bin/sh\necho "ripgrep 15.1.0"\n';
  writeFileSync(binary, script, { mode: 0o755 });
  const publish = (binarySha256: string) =>
    writeFileSync(
      metadata,
      JSON.stringify({
        version: '15.1.0',
        assetName: 'ripgrep-15.1.0-x86_64-unknown-linux-gnu.tar.gz',
        archiveSha256: sha256('archive'),
        binarySha256,
      }),
    );

  expect(getInstalledRipgrepPath()).toBeNull();
  expect(existsSync(binary)).toBe(true);
  publish(sha256('different'));
  expect(getInstalledRipgrepPath()).toBeNull();
  expect(existsSync(binary)).toBe(true);
  if (process.platform !== 'win32') {
    publish(sha256(script));
    expect(getInstalledRipgrepPath()).toBe(binary);
  }
});
