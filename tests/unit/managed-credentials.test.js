import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import managed from '../../src/lib/db/managed.cjs';
import { TABLES, buildCreateTableSql } from '../../src/lib/db/schema.js';

let root;
let db;
const saved = { ...process.env };
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), '9r-credentials-'));
  const directory = path.join(root, 'db');
  fs.mkdirSync(directory, { mode: 0o700 });
  const file = path.join(directory, 'data.sqlite');
  fs.writeFileSync(file, '', { mode: 0o600 });
  db = new DatabaseSync(file);
  for (const [name, definition] of Object.entries(TABLES)) {
    db.exec(buildCreateTableSql(name, definition));
    for (const index of definition.indexes || []) db.exec(index);
  }
  const manifest = await managed.createManifest(path.resolve(import.meta.dirname, '../..'));
  const insertMeta = db.prepare('INSERT INTO _meta VALUES(?,?)');
  insertMeta.run('schemaVersion', String(manifest.migrationVersion));
  insertMeta.run('backupSchemaVersion', String(manifest.schemaVersion));
  db.exec("INSERT INTO providerConnections VALUES('fake-id','github','oauth',NULL,NULL,1,1,'{}','now','now')");
  const receipt = path.join(directory, 'enrolled.json');
  fs.writeFileSync(receipt, JSON.stringify(manifest), { mode: 0o600 });
  const refresh = path.join(directory, 'refresh.sqlite');
  managed.enrollRefreshStore(refresh, 4);
  process.env.DATA_DIR = root;
  process.env.NINEROUTER_MANAGED_WORKER = '1';
  process.env.NINEROUTER_HOTSWAP_MANIFEST = receipt;
  process.env.NINEROUTER_HOTSWAP_ENROLLED_MANIFEST = receipt;
  process.env.NINEROUTER_HOTSWAP_REFRESH_DB = refresh;
  delete global._dbAdapter;
  delete global.__routerCatalogPool;
  vi.resetModules();
});
afterEach(() => {
  global._dbAdapter?.instance?.close();
  delete global._dbAdapter;
  db?.close();
  fs.rmSync(root, { recursive: true, force: true });
  for (const key of ['DATA_DIR', 'NINEROUTER_MANAGED_WORKER', 'NINEROUTER_HOTSWAP_MANIFEST', 'NINEROUTER_HOTSWAP_ENROLLED_MANIFEST', 'NINEROUTER_HOTSWAP_REFRESH_DB']) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
  vi.doUnmock('undici');
});

const oauth = generation => ({ accessToken: `fake-oauth-${generation}`, refreshToken: `fake-rotate-${generation}`,
  expiresAt: `2030-01-0${generation}T00:00:00.000Z`, refreshGenerations: { oauth: generation } });
const copilot = generation => ({ copilotToken: `fake-copilot-${generation}`, copilotTokenExpiresAt: 1900000000 + generation,
  refreshGenerations: { copilot: generation } });

// Enter the persistence dispatch, which calls the real SQLite repository.
describe('managed family generation persistence', () => {
  for (const family of ['oauth', 'copilot']) {
    for (const order of [[1, 2], [2, 1]]) {
      it(`${family} keeps newest credentials through dispatch in order ${order}`, async () => {
        const { updateProviderCredentials } = await import('@/sse/services/tokenRefresh.js');
        const { getProviderConnectionById } = await import('@/lib/db/repos/connectionsRepo.js');
        for (const generation of order) await updateProviderCredentials('fake-id', (family === 'oauth' ? oauth : copilot)(generation));
        const row = await getProviderConnectionById('fake-id');
        expect(row.refreshGenerations[family]).toBe(2);
        if (family === 'oauth') {
          expect(row.accessToken === oauth(2).accessToken).toBe(true);
          expect(row.refreshToken === oauth(2).refreshToken).toBe(true);
          expect(row.expiresAt).toBe(oauth(2).expiresAt);
        } else {
          expect(row.providerSpecificData.copilotToken === copilot(2).copilotToken).toBe(true);
          expect(row.providerSpecificData.copilotTokenExpiresAt).toBe(copilot(2).copilotTokenExpiresAt);
          expect(row.expiresAt).toBeUndefined();
        }
      });
    }
  }
  for (const order of [['oauth', 'copilot'], ['copilot', 'oauth']]) {
    it(`merges crossed families and stale nested snapshots in order ${order}`, async () => {
      const { updateProviderCredentials } = await import('@/sse/services/tokenRefresh.js');
      const { updateProviderConnection, getProviderConnectionById } = await import('@/lib/db/repos/connectionsRepo.js');
      await updateProviderConnection('fake-id', { providerSpecificData: { usage: 7, project: 'kept' } });
      for (const family of order) {
        await updateProviderCredentials('fake-id', {
          ...(family === 'oauth' ? oauth(1) : copilot(2)),
          existingProviderSpecificData: { usage: 0, copilotToken: 'fake-stale' },
        });
      }
      const row = await getProviderConnectionById('fake-id');
      expect(row.refreshGenerations).toEqual({ oauth: 1, copilot: 2 });
      expect(row.accessToken === oauth(1).accessToken).toBe(true);
      expect(row.providerSpecificData.copilotToken === copilot(2).copilotToken).toBe(true);
      expect(row.providerSpecificData.usage).toBe(7);
      expect(row.providerSpecificData.project).toBe('kept');
      expect(row.expiresAt).toBe(oauth(1).expiresAt);
    });
  }
  it('merges a combined result independently when only one family is stale', async () => {
    const { updateProviderCredentials } = await import('@/sse/services/tokenRefresh.js');
    const { getProviderConnectionById } = await import('@/lib/db/repos/connectionsRepo.js');
    await updateProviderCredentials('fake-id', oauth(3));
    await updateProviderCredentials('fake-id', { ...oauth(1), ...copilot(2), refreshGenerations: { oauth: 1, copilot: 2 } });
    const row = await getProviderConnectionById('fake-id');
    expect(row.accessToken === oauth(3).accessToken).toBe(true);
    expect(row.providerSpecificData.copilotToken === copilot(2).copilotToken).toBe(true);
    expect(row.refreshGenerations).toEqual({ oauth: 3, copilot: 2 });
    expect(row.expiresAt).toBe(oauth(3).expiresAt);
    await updateProviderCredentials('fake-id', { ...oauth(4), ...copilot(1), refreshGenerations: { oauth: 4, copilot: 1 } });
    const next = await getProviderConnectionById('fake-id');
    expect(next.accessToken === oauth(4).accessToken).toBe(true);
    expect(next.providerSpecificData.copilotToken === copilot(2).copilotToken).toBe(true);
  });
  it('refuses missing, unknown, and malformed family generations at the actual repository', async () => {
    const { updateProviderConnection } = await import('@/lib/db/repos/connectionsRepo.js');
    for (const patch of [{ accessToken: 'fake' }, { expiresAt: '2030-01-01' }, { apiKey: 'fake' },
      { providerSpecificData: { copilotTokenExpiresAt: 1 } }]) {
      await expect(updateProviderConnection('fake-id', patch)).rejects.toThrow('generation');
    }
    for (const generations of [null, true, 1, {}, { other: 1 }, { oauth: true }, { oauth: NaN },
      { oauth: Infinity }, { oauth: -1 }, { oauth: 0 }, { oauth: 1.5 }, { copilot: 1 }]) {
      await expect(updateProviderConnection('fake-id', { accessToken: 'fake' }, generations)).rejects.toThrow('generation');
    }
  });
  for (const mode of ['rotated', 'unchanged', 'omitted']) {
    it(`renews a persisted Codex grant twice when the replacement is ${mode}`, async () => {
      const initial = { refreshToken: 'fake-original', expiresAt: new Date(0).toISOString() };
      db.prepare("UPDATE providerConnections SET provider='codex',data=?").run(JSON.stringify(initial));
      const issuer = vi.fn(async () => ({ ok: true, json: async () => ({
        access_token: `fake-access-${issuer.mock.calls.length}`, expires_in: 3600,
        refresh_token: mode === 'omitted' ? undefined : mode === 'rotated' ? 'fake-next' : initial.refreshToken,
      }) }));
      vi.doMock('undici', async () => ({ ...await vi.importActual('undici'), fetch: issuer }));
      const { checkAndRefreshToken } = await import('@/sse/services/tokenRefresh.js');
      const renew = () => checkAndRefreshToken('codex', { connectionId: 'fake-id' });
      const first = await renew();
      expect(first.refreshGenerations.oauth).toBe(5);
      const clock = vi.spyOn(Date, 'now');
      try {
        clock.mockReturnValue(Date.parse(first.expiresAt) + 1);
        const second = await renew();
        expect(issuer).toHaveBeenCalledTimes(2);
        expect(JSON.parse(issuer.mock.calls[1][1].body).refresh_token === first.refreshToken).toBe(true);
        expect(second.refreshGenerations.oauth).toBe(6);
        expect(second.accessToken !== first.accessToken).toBe(true);
        expect(Date.parse(second.expiresAt)).toBeGreaterThan(Date.now());
      } finally { clock.mockRestore(); }
    });
  }
  it.each(['codex', 'gemini-cli', 'kiro', 'kiro-v1', 'codebuddy-cn'])('renews %s model discovery twice without expiry drift', async route => {
    const provider = route === 'kiro-v1' ? 'kiro' : route;
    const initial = { accessToken: 'fake-old', refreshToken: 'fake-same', providerSpecificData: { profileArn: 'fake-profile' } };
    db.prepare('UPDATE providerConnections SET provider=?,data=?').run(provider, JSON.stringify(initial));
    let now = Date.now(), grants = 0, catalogs = 0;
    const transport = async (url, options) => {
      if (options.headers?.['X-Refresh-Token']) {
        return Response.json({ code: 0, data: { accessToken: `fake-renewed-${++grants}`, expiresIn: 3600 } });
      }
      if (/\/(token|refreshToken)$/.test(url)) {
        const access = `fake-renewed-${++grants}`;
        return Response.json(provider === 'kiro' ? { accessToken: access, expiresIn: 3600 } : { access_token: access, expires_in: 3600 });
      }
      // /v1/models also discovers unrelated free providers. Do not count them as Kiro retries.
      if (route === 'kiro-v1' && new URL(url).pathname !== '/ListAvailableModels') return Response.json({ data: [] });
      if (++catalogs % 2) return new Response(null, { status: provider === 'gemini-cli' ? 403 : 401 });
      expect(options.headers.Authorization === `Bearer fake-renewed-${grants}`).toBe(true);
      return Response.json({ models: [{ id: 'fixture-model', supportsToolCall: true, maxInputTokens: 200000, maxOutputTokens: 16000 }] });
    };
    vi.doMock('undici', async () => ({ ...await vi.importActual('undici'), fetch: transport }));
    const { GET } = await import('@/app/api/providers/[id]/models/route.js');
    const store = managed.openRefreshStore(process.env.NINEROUTER_HOTSWAP_REFRESH_DB);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now++);
    try {
      for (const generation of [5, 6]) {
        if (route === 'kiro-v1') {
          const { buildModelsList } = await import('@/app/api/v1/models/route.js');
          const models = await buildModelsList(['llm']);
          expect(models.some(m => m.id.endsWith('/fixture-model'))).toBe(true);
        } else {
          const response = await GET(null, { params: Promise.resolve({ id: 'fake-id' }) });
          const body = await response.json();
          expect(body.warning).toBeUndefined();
          expect(body.models.some(m => m.id === 'fixture-model')).toBe(true);
        }
        const saved = JSON.parse(db.prepare('SELECT data FROM providerConnections').get().data);
        const flight = store.prepare("SELECT result FROM refresh_flights WHERE state='done' AND generation=?").get(generation);
        expect(saved.refreshGenerations.oauth).toBe(generation);
        expect(saved.expiresAt).toBe(JSON.parse(flight.result).expiresAt);
        // The six-hour catalog TTL outlives the one-hour grant. Exercise renewal after both expire.
        now += 6 * 60 * 60 * 1000;
      }
      expect([grants, catalogs]).toEqual([2, 4]);
    } finally { clock.mockRestore(); store.close(); }
  });
  it('tracks scheduled discovery through drain and discards a response after a slot change', async () => {
    db.prepare('UPDATE providerConnections SET provider=?,data=?').run('codex', JSON.stringify({ accessToken: 'fixture' }));
    const { default: runtime } = await import('@/lib/db/managed.cjs');
    const active = vi.spyOn(runtime, 'isActiveSlot').mockReturnValue(true);
    let inFlight;
    const transport = vi.fn(async () => {
      active.mockReturnValue(false);
      inFlight = { ...managed.workState() };
      return Response.json({ models: [{ slug: 'fixture-model' }] });
    });
    vi.doMock('undici', async () => ({ ...await vi.importActual('undici'), fetch: transport }));
    try {
      const { getProviderCatalog } = await import('@/lib/modelCatalog/sync.js');
      await getProviderCatalog('codex', true, true);
      await getProviderCatalog('codex', true, true);
      expect(transport).toHaveBeenCalledTimes(1);
      // The refresh alarm reads `background` as the token scheduler. Drain still waits for `persistence`.
      expect(inFlight.persistence).toBeGreaterThan(0);
      expect(inFlight.background).toBe(0);
      expect(managed.workState().persistence).toBe(0);
      expect(db.prepare("SELECT value FROM kv WHERE scope='providerModels'").get()).toBeUndefined();
    } finally { active.mockRestore(); }
  });
  it('keeps the daily model catalog download out of the token scheduler counter', async () => {
    const { default: runtime } = await import('@/lib/db/managed.cjs');
    const { startModelCatalogSync } = await import('@/lib/modelCatalog/sync.js');
    const active = vi.spyOn(runtime, 'isActiveSlot').mockReturnValue(true);
    let inFlight;
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      inFlight = { ...managed.workState() };
      return new Response(null, { status: 503 });
    });
    vi.useFakeTimers();
    try {
      startModelCatalogSync();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(transport).toHaveBeenCalledTimes(1);
      expect([inFlight.persistence, inFlight.background]).toEqual([1, 0]);
    } finally { vi.clearAllTimers(); vi.useRealTimers(); transport.mockRestore(); active.mockRestore(); }
    await vi.waitFor(() => expect(managed.workState().persistence).toBe(0));
  });
  it('refuses stale or uncommitted claims before contacting the issuer again', async () => {
    const { dedupRefresh, withRefreshAccount } = await import('../../open-sse/services/tokenRefresh/dedup.js');
    const { updateProviderConnection } = await import('@/lib/db/repos/connectionsRepo.js');
    const issuer = vi.fn(async () => ({ accessToken: 'fake-access', refreshToken: 'fake-same', expiresIn: 0 }));
    const first = await dedupRefresh('github', 'fake-same', issuer);
    const renew = (id, generation) => withRefreshAccount('github', { id, refreshGenerations: { oauth: generation } },
      () => dedupRefresh('github', 'fake-same', issuer));
    await expect(renew('fake-id', 5)).rejects.toThrow('claim refused');
    await updateProviderConnection('fake-id', first);
    await expect(renew('other-id', 5)).rejects.toThrow('claim refused');
    await expect(renew('fake-id', 4)).rejects.toThrow('claim refused');
    db.exec('UPDATE providerConnections SET isActive=0');
    await expect(renew('fake-id', 5)).rejects.toThrow('claim refused');
    expect(issuer).toHaveBeenCalledTimes(1);
  });
  describe('a renewal the issuer did not complete', () => {
    const day = 86400_000;
    const renewed = { access_token: 'fake-renewed', refresh_token: 'fake-next', expires_in: 864000 };
    // Due by age for Codex and by expiry lead for Claude. The access token itself still works.
    async function due(provider, reply) {
      const expiresAt = new Date(Date.now() + (provider === 'claude' ? 3600_000 : 2 * day)).toISOString();
      db.prepare('UPDATE providerConnections SET provider=?,data=?').run(provider, JSON.stringify({
        accessToken: 'fake-current', refreshToken: 'fake-unused', expiresAt,
        lastRefreshAt: new Date(Date.now() - 9 * day).toISOString() }));
      const issuer = vi.fn(async () => reply());
      vi.doMock('undici', async () => ({ ...await vi.importActual('undici'), fetch: issuer }));
      const { checkAndRefreshToken } = await import('@/sse/services/tokenRefresh.js');
      return { issuer, expiresAt, renew: options => checkAndRefreshToken(provider, { connectionId: 'fake-id' }, options) };
    }
    const flights = () => {
      const store = managed.openRefreshStore(process.env.NINEROUTER_HOTSWAP_REFRESH_DB);
      try { return store.prepare('SELECT owner,state,result,started_at,generation FROM refresh_flights').all(); } finally { store.close(); }
    };

    it.each(['codex', 'claude'])('%s: a 429 keeps the current token, waits, then renews', async provider => {
      let reply = () => new Response('slow down', { status: 429 });
      const { issuer, renew } = await due(provider, () => reply());
      expect((await renew()).accessToken).toBe('fake-current');
      expect(flights()).toEqual([]);
      reply = () => Response.json(renewed);
      expect((await renew()).accessToken).toBe('fake-current');
      await expect(renew({ force: true })).rejects.toThrow('refused by issuer');
      expect(issuer).toHaveBeenCalledTimes(1);
      const later = Date.now() + 5 * 60_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
      try { expect((await renew()).accessToken).toBe('fake-renewed'); } finally { clock.mockRestore(); }
      expect(issuer).toHaveBeenCalledTimes(2);
      expect(flights().map(row => row.state)).toEqual(['done']);
    });

    it.each([
      ['server error', () => new Response('busy', { status: 503 })],
      ['lost reply', () => { throw new Error('socket closed'); }],
      ['used token', () => Response.json({ error: { code: 'refresh_token_reused' } }, { status: 401 })],
    ])('%s: never sends the token again and serves until expiry', async (_name, reply) => {
      const { issuer, expiresAt, renew } = await due('codex', reply);
      expect((await renew()).accessToken).toBe('fake-current');
      expect((await renew()).accessToken).toBe('fake-current');
      await expect(renew({ force: true })).rejects.toThrow('Uncertain');
      expect(flights().map(row => row.state)).toEqual(['uncertain']);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expiresAt));
      try { await expect(renew()).rejects.toThrow('Uncertain'); } finally { clock.mockRestore(); }
      expect(issuer).toHaveBeenCalledTimes(1);
    });

    it('a 429 restores the completed record that guards a reused token', async () => {
      const { dedupRefresh, withRefreshAccount, REFUSED } = await import('../../open-sse/services/tokenRefresh/dedup.js');
      const { updateProviderConnection } = await import('@/lib/db/repos/connectionsRepo.js');
      const first = await dedupRefresh('github', 'fake-same', async () => ({ accessToken: 'fake-access', refreshToken: 'fake-same', expiresIn: 0 }));
      await updateProviderConnection('fake-id', first);
      const before = flights();
      let answer;
      const owner = withRefreshAccount('github', { id: 'fake-id', refreshGenerations: { oauth: 5 } },
        () => dedupRefresh('github', 'fake-same', () => new Promise(resolve => { answer = resolve; })));
      // A second worker must learn of the refusal, not receive the old result as a renewal.
      const waiter = dedupRefresh('github', 'fake-same', () => { throw new Error('must not send'); });
      answer(REFUSED);
      await Promise.all([owner, waiter].map(refresh => expect(refresh).rejects.toThrow('refused by issuer')));
      expect(flights()).toEqual(before);
    });

    it.each(['2020-01-01T00:00:00.000Z', 'unreadable'])('a claim orphaned at %s does not hold each request for the full wait', async started => {
      const { dedupRefresh, REFUSED } = await import('../../open-sse/services/tokenRefresh/dedup.js');
      let answer;
      const dead = dedupRefresh('codex', 'fake-orphan', () => new Promise(resolve => { answer = resolve; }));
      const store = managed.openRefreshStore(process.env.NINEROUTER_HOTSWAP_REFRESH_DB);
      store.prepare('UPDATE refresh_flights SET started_at=?').run(started);
      store.close();
      // The default wait is 30 seconds, beyond this test's timeout.
      await expect(dedupRefresh('codex', 'fake-orphan', () => { throw new Error('must not send'); })).rejects.toThrow('unresolved');
      answer(REFUSED);
      await expect(dead).rejects.toThrow('refused by issuer');
    });

    it('reads every stored expiry format before giving up on a valid token', async () => {
      const { renew } = await due('codex', () => new Response('busy', { status: 503 }));
      db.prepare('UPDATE providerConnections SET data=?').run(JSON.stringify({ accessToken: 'fake-current',
        refreshToken: 'fake-unused', tokenExpiresAt: Math.floor((Date.now() + 2 * day) / 1000) }));
      expect((await renew()).accessToken).toBe('fake-current');
    });

    it('an unmanaged refresh still reports a 429 as null', async () => {
      delete process.env.NINEROUTER_MANAGED_WORKER;
      const { dedupRefresh, REFUSED } = await import('../../open-sse/services/tokenRefresh/dedup.js');
      expect(await dedupRefresh('codex', 'fake-unmanaged', async () => REFUSED)).toBeNull();
      expect(await dedupRefresh('codex', '', async () => REFUSED)).toBeNull();
    });
  });
  it('carries both generations through the combined refresh dispatch', async () => {
    const issuer = vi.fn(async url => ({ ok: true, json: async () => String(url).includes('copilot')
      ? { token: 'fake-copilot', expires_at: 1900000000 }
      : { access_token: 'fake-oauth', refresh_token: 'fake-rotated', expires_in: 3600 } }));
    vi.doMock('undici', async () => ({ ...await vi.importActual('undici'), fetch: issuer }));
    const { refreshGitHubAndCopilotTokens, updateProviderCredentials } = await import('@/sse/services/tokenRefresh.js');
    const result = await refreshGitHubAndCopilotTokens({ refreshToken: 'fake-old' });
    expect(result.refreshGenerations).toEqual({ oauth: 5, copilot: 6 });
    await updateProviderCredentials('fake-id', result);
    expect(issuer).toHaveBeenCalledTimes(2);
  });
  it('re-reads persisted credentials through proactive dispatch before further refreshes', async () => {
    const { updateProviderConnection, getProviderConnectionById } = await import('@/lib/db/repos/connectionsRepo.js');
    await updateProviderConnection('fake-id', { accessToken: 'fake-current', refreshToken: 'fake-current-refresh',
      expiresAt: '2030-01-01T00:00:00.000Z', providerSpecificData: { copilotToken: 'fake-expired', copilotTokenExpiresAt: 1 } },
      { oauth: 1, copilot: 2 });
    const issuer = vi.fn(async () => ({ ok: true, json: async () => ({ token: 'fake-new-copilot', expires_at: 1900000000 }) }));
    vi.doMock('undici', async () => ({ ...await vi.importActual('undici'), fetch: issuer }));
    const { checkAndRefreshToken } = await import('@/sse/services/tokenRefresh.js');
    const result = await checkAndRefreshToken('github', { connectionId: 'fake-id', accessToken: 'fake-stale', refreshToken: 'fake-stale-refresh' });
    expect(issuer).toHaveBeenCalledTimes(1);
    expect(issuer.mock.calls[0][1].headers.Authorization === 'token fake-current').toBe(true);
    expect(result.accessToken === 'fake-current').toBe(true);
    const row = await getProviderConnectionById('fake-id');
    expect(row.refreshGenerations).toEqual({ oauth: 1, copilot: 5 });
    expect(row.expiresAt).toBe('2030-01-01T00:00:00.000Z');
  });
  it('preserves family ownership through GitHub executor dispatch', async () => {
    const { GithubExecutor } = await import('../../open-sse/executors/github.js');
    const executor = new GithubExecutor();
    executor.refreshCopilotToken = vi.fn().mockResolvedValue({ token: 'fake-copilot', expiresAt: 1900000000, refreshGenerations: { copilot: 2 } });
    const onlyCopilot = await executor.refreshCredentials({ accessToken: 'fake-current', refreshToken: 'fake-old' });
    expect(onlyCopilot.accessToken).toBeUndefined();
    expect(onlyCopilot.refreshToken).toBeUndefined();
    expect(onlyCopilot.refreshGenerations).toEqual({ copilot: 2 });
    executor.refreshCopilotToken = vi.fn().mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ token: 'fake-copilot', expiresAt: 1900000000, refreshGenerations: { copilot: 2 } });
    executor.refreshGitHubToken = vi.fn().mockResolvedValue(oauth(1));
    const combined = await executor.refreshCredentials({ accessToken: 'fake-current', refreshToken: 'fake-old' });
    expect(combined.refreshGenerations).toEqual({ oauth: 1, copilot: 2 });
    const { updateProviderCredentials } = await import('@/sse/services/tokenRefresh.js');
    const { getRefreshWorkStatus } = await import('../../open-sse/services/tokenRefresh/dedup.js');
    const persistence = updateProviderCredentials('fake-id', combined);
    expect(getRefreshWorkStatus().activeRefreshOperations).toBeGreaterThan(0);
    await persistence;
    expect(getRefreshWorkStatus().activeRefreshOperations).toBe(0);
  });
  it('reads native stored settings strictly without changing legacy defaults', async () => {
    const { getManagedIngressSettings, getSettings } = await import('@/lib/db/repos/settingsRepo.js');
    expect(await getManagedIngressSettings()).toEqual({});
    for (const data of ['{bad', 'null', '[]', 'true', '3', '"text"']) {
      db.prepare('INSERT INTO settings(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(data);
      await expect(getManagedIngressSettings()).rejects.toThrow();
      expect((await getSettings()).tunnelEnabled).toBe(false);
    }
    db.prepare('UPDATE settings SET data=? WHERE id=1').run('{"tunnelEnabled":false,"tailscaleEnabled":false,"mitmEnabled":false}');
    expect(await getManagedIngressSettings()).toEqual({ tunnelEnabled: false, tailscaleEnabled: false, mitmEnabled: false });
    db.exec('DROP TABLE settings');
    await expect(getManagedIngressSettings()).rejects.toThrow();
  });
  it('refuses unsupported native runtime before fallback or migration', async () => {
    const fallback = vi.fn();
    const migration = vi.fn();
    vi.doMock('@/lib/db/adapters/sqljsAdapter.js', () => ({ createSqlJsAdapter: fallback }));
    vi.doMock('@/lib/db/migrate.js', () => ({ runMigrationOnce: migration }));
    Object.defineProperty(process.versions, 'bun', { value: 'test-only', configurable: true });
    try {
      const { getAdapter } = await import('@/lib/db/driver.js');
      await expect(getAdapter()).rejects.toThrow('requires node:sqlite');
      expect(fallback).not.toHaveBeenCalled();
      expect(migration).not.toHaveBeenCalled();
    } finally { delete process.versions.bun; }
  });
  it('refuses actual schema mutation before migration and native fallback', async () => {
    db.exec('ALTER TABLE settings ADD COLUMN incompatible TEXT');
    const fallback = vi.fn();
    vi.doMock('@/lib/db/adapters/sqljsAdapter.js', () => ({ createSqlJsAdapter: fallback }));
    const { getAdapter } = await import('@/lib/db/driver.js');
    await expect(getAdapter()).rejects.toThrow('layout mismatch');
    expect(fallback).not.toHaveBeenCalled();
  });
});
