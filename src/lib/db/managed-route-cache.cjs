const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const FileSystemCache = require('next/dist/server/lib/incremental-cache/file-system-cache').default;
const { privateDirectory, privateFile } = require('./managed.cjs');

// Keep Next's build-seed reads, promotion and atomic publication; move only runtime entries.
module.exports = class ManagedRouteCache extends FileSystemCache {
  getFilePath(key, kind) {
    const original = super.getFilePath(key, kind);
    if (process.env.NINEROUTER_MANAGED_WORKER !== '1' || !key.startsWith('/route-cache/')) return original;
    const parts = key.slice(1).split('/');
    const slot = process.env.NINEROUTER_SLOT;
    if (!['a', 'b'].includes(slot) || parts.some(p => !p || p === '.' || p === '..')) throw new Error('Invalid managed cache path');
    let dir = process.env.DATA_DIR; // Keep the restorable socket directory free of persistent caches.
    privateDirectory(dir);
    // A slot can later run a different immutable release. Never reuse its cached HTML.
    const release = createHash('sha256').update(this.serverDistDir).digest('hex');
    const file = parts.pop();
    for (const component of ['cache-' + slot, release, ...parts]) {
      dir = path.join(dir, component);
      try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
      privateDirectory(dir);
    }
    const result = path.join(dir, file);
    privateFile(result, true);
    return result;
  }
};
