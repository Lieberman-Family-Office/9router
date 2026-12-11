// Run from the repo root: node tests/mac/managed-route-cache.check.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
(async () => {
  process.env.NEXT_DIST_DIR = '.next-cli-build';
  const config = (await import('../../next.config.mjs')).default;
  const Base = require('next/dist/server/lib/incremental-cache/file-system-cache').default;
  const Handler = config.cacheHandler ? require(config.cacheHandler) : Base;
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), '9r-cache-'));
  try {
    Object.assign(process.env, { NINEROUTER_MANAGED_WORKER: '1', NINEROUTER_SLOT: 'a', DATA_DIR: root });
    const serverDistDir = path.join(root, 'installed/server');
    const cache = () => new Handler({ serverDistDir, flushToDisk: true });
    const name = '/route-cache/APP_PAGE/seed/$/login.html';
    const file = cache().getFilePath(name, 'APP_PAGE');
    assert.ok(!file.startsWith(serverDistDir + '/'), 'runtime write targets immutable release');
    assert.equal(cache().getFilePath('/login.html', 'APP_PAGE'), path.join(serverDistDir, 'app/login.html'));
    process.env.NINEROUTER_SLOT = 'b';
    assert.notEqual(cache().getFilePath(name, 'APP_PAGE'), file);
    fs.chmodSync(root, 0o755);
    assert.throws(() => cache().getFilePath(name, 'APP_PAGE'));
    fs.chmodSync(root, 0o700);
    const alias = root + '/alias'; fs.symlinkSync(root, alias); process.env.DATA_DIR = alias;
    assert.throws(() => cache().getFilePath(name, 'APP_PAGE'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
})().catch(e => { console.error(e.message); process.exitCode = 1; });
