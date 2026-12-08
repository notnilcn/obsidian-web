'use strict';

/**
 * Unit tests for src/client-mobile/storage/site-reset.js.
 * Uses pure in-memory mocks via dependency injection (no browser DOM required).
 */

const assert = require('assert/strict');
const test = require('node:test');

const siteReset = require('../storage/site-reset');

function makeFakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  let cleared = false;
  return {
    map,
    get cleared() { return cleared; },
    get length() { return map.size; },
    key(i) {
      return Array.from(map.keys())[i] || null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      cleared = true;
      map.clear();
    },
  };
}

function makeFakeOpfsRoot(tree, { useKeysOnly = false } = {}) {
  // tree is Map<string, Map|Uint8Array> at top-level; supports nested 'vaults' Map
  const removed = [];
  function wrapDir(map, prefix) {
    return {
      async getDirectoryHandle(name, opts) {
        const entry = map.get(name);
        if (entry instanceof Map) return wrapDir(entry, prefix + name + '/');
        if (opts && opts.create) {
          const next = new Map();
          map.set(name, next);
          return wrapDir(next, prefix + name + '/');
        }
        const err = new Error('Not found: ' + prefix + name);
        err.name = 'NotFoundError';
        throw err;
      },
      async removeEntry(name) {
        if (!map.has(name)) {
          const err = new Error('Not found: ' + prefix + name);
          err.name = 'NotFoundError';
          throw err;
        }
        removed.push(prefix + name);
        map.delete(name);
      },
      entries: useKeysOnly ? undefined : function () {
        const items = Array.from(map.entries()).map(([k, v]) => [k, { kind: v instanceof Map ? 'directory' : 'file' }]);
        let idx = 0;
        return {
          async next() {
            if (idx >= items.length) return { done: true, value: undefined };
            return { done: false, value: items[idx++] };
          },
        };
      },
      keys: function () {
        const items = Array.from(map.keys());
        let idx = 0;
        return {
          async next() {
            if (idx >= items.length) return { done: true, value: undefined };
            return { done: false, value: items[idx++] };
          },
        };
      },
    };
  }
  const root = wrapDir(tree, '');
  return { root, removed };
}

function makeFakeIndexedDb({ dbs = [], failDatabases = false, blockedNames = new Set(), errorNames = new Set(), hangNames = new Set() } = {}) {
  const deleted = [];
  const attempted = [];
  return {
    deleted,
    attempted,
    databases: failDatabases
      ? async () => { throw new Error('databases() unsupported'); }
      : (dbs ? async () => dbs.map((name) => ({ name, version: 1 })) : undefined),
    deleteDatabase(name) {
      attempted.push(name);
      const req = { onsuccess: null, onerror: null, onblocked: null, error: null };
      if (!hangNames.has(name)) {
        setImmediate(() => {
          if (errorNames.has(name)) {
            req.error = new Error('delete failed for ' + name);
            if (typeof req.onerror === 'function') req.onerror();
          } else if (blockedNames.has(name)) {
            if (typeof req.onblocked === 'function') req.onblocked();
          } else {
            deleted.push(name);
            if (typeof req.onsuccess === 'function') req.onsuccess();
          }
        });
      }
      return req;
    },
  };
}

test('wipeAllSiteData clears OPFS root entries, localStorage, sessionStorage, IndexedDB, Cache Storage, and Service Workers', async () => {
  const vaultsMap = new Map([
    ['v-one', new Map([['README.md', new Uint8Array([1, 2])]])],
    ['v-two', new Map()],
  ]);
  const rootTree = new Map([
    ['vaults', vaultsMap],
    ['orphan-file.txt', new Uint8Array([3])],
  ]);
  const opfs = makeFakeOpfsRoot(rootTree);

  const ls = makeFakeStorage({
    'obsidian-web:local-vaults': JSON.stringify({ 'v-one': { name: 'One', type: 'onedrive' } }),
    'obsidian-web:lastVaultId': 'v-one',
    'ow-onedrive:v-one': '{"shareUrl":"https://1drv.ms/f/c/0123/Abc"}',
  });
  const ss = makeFakeStorage({
    'ow-force-refresh:v-one': '1',
  });

  const idb = makeFakeIndexedDb({
    dbs: ['ow-folder-vaults', 'v-one-cache', 'custom-db'],
  });

  const deletedCaches = [];
  const cachesMock = {
    async keys() { return ['ow-sw-100', 'ow-sw-101']; },
    async delete(k) { deletedCaches.push(k); return true; },
  };

  let unregisteredCount = 0;
  const nav = {
    storage: {
      async getDirectory() { return opfs.root; },
    },
    serviceWorker: {
      async getRegistrations() {
        return [
          { async unregister() { unregisteredCount++; return true; } },
          { async unregister() { unregisteredCount++; return true; } },
        ];
      },
    },
  };

  const res = await siteReset.wipeAllSiteData({
    navigator: nav,
    localStorage: ls,
    sessionStorage: ss,
    indexedDB: idb,
    caches: cachesMock,
  });

  assert.deepEqual(res.opfsRemoved.sort(), ['orphan-file.txt', 'vaults']);
  assert.equal(rootTree.size, 0);
  assert.equal(res.localStorageCleared, true);
  assert.equal(ls.length, 0);
  assert.equal(res.sessionStorageCleared, true);
  assert.equal(ss.length, 0);
  assert.ok(idb.deleted.includes('ow-folder-vaults'));
  assert.ok(idb.deleted.includes('v-one-cache'));
  assert.ok(idb.deleted.includes('custom-db'));
  assert.ok(idb.deleted.includes('ow-sync:v-one'));
  assert.ok(idb.deleted.includes('0000demo0000demo-cache'));
  assert.deepEqual(res.cachesDeleted, ['ow-sw-100', 'ow-sw-101']);
  assert.deepEqual(deletedCaches, ['ow-sw-100', 'ow-sw-101']);
  assert.equal(res.serviceWorkersUnregistered, 2);
  assert.equal(unregisteredCount, 2);
  assert.deepEqual(res.errors, []);
});

test('wipeAllSiteData falls back to localStorage vault IDs when indexedDB.databases() is unavailable or rejects', async () => {
  const ls = makeFakeStorage({
    'obsidian-web:local-vaults': JSON.stringify({ abc123: { name: 'Repo', type: 'github' } }),
    'ow-known-vault-ids': JSON.stringify(['xyz789']),
    'mobile-selected-vault': 'sel456/MyVault',
    'ow-github:gh999': '{"owner":"o","repo":"r"}',
  });
  const idb = makeFakeIndexedDb({ dbs: null, failDatabases: false });
  delete idb.databases;

  const res = await siteReset.wipeAllSiteData({
    navigator: undefined,
    localStorage: ls,
    sessionStorage: undefined,
    indexedDB: idb,
    caches: undefined,
  });

  assert.equal(ls.length, 0);
  for (const expectedDb of [
    'ow-folder-vaults',
    'obsidian-cache',
    'obsidian',
    'ow-sync:abc123',
    'abc123-cache',
    'xyz789-sync',
    'sel456-webview',
    'gh999-backup',
    '0000demo0000demo-cache',
  ]) {
    assert.ok(res.indexedDbDeleted.includes(expectedDb), 'expected fallback deletion of ' + expectedDb);
  }
});

test('wipeAllSiteData handles missing, rejecting, blocked, and hanging APIs gracefully without throwing', async () => {
  const rootTree = new Map([['vaults', new Map()]]);
  const opfs = makeFakeOpfsRoot(rootTree, { useKeysOnly: true });
  const idb = makeFakeIndexedDb({
    dbs: ['blocked-db', 'error-db', 'hang-db', 'ok-db'],
    failDatabases: false,
    blockedNames: new Set(['blocked-db']),
    errorNames: new Set(['error-db']),
    hangNames: new Set(['hang-db']),
  });

  const nav = {
    storage: {
      async getDirectory() { return opfs.root; },
    },
    serviceWorker: {
      async getRegistrations() { throw new Error('SW disabled'); },
    },
  };

  const res = await siteReset.wipeAllSiteData({
    navigator: nav,
    localStorage: { clear() { throw new Error('storage locked'); } },
    sessionStorage: undefined,
    indexedDB: idb,
    caches: { async keys() { throw new Error('caches disabled'); }, async delete() { return true; } },
    dbDeleteTimeoutMs: 25,
  });

  assert.deepEqual(res.opfsRemoved, ['vaults']);
  assert.equal(res.localStorageCleared, false);
  assert.equal(res.sessionStorageCleared, false);
  assert.ok(res.indexedDbDeleted.includes('ok-db'));
  assert.equal(res.indexedDbDeleted.includes('blocked-db'), false);
  assert.ok(res.errors.length >= 4);

  // Also works when every browser API is completely absent
  const emptyRes = await siteReset.wipeAllSiteData({
    navigator: undefined,
    localStorage: undefined,
    sessionStorage: undefined,
    indexedDB: undefined,
    caches: undefined,
  });
  assert.deepEqual(emptyRes, {
    opfsRemoved: [],
    localStorageCleared: false,
    sessionStorageCleared: false,
    indexedDbDeleted: [],
    cachesDeleted: [],
    serviceWorkersUnregistered: 0,
    errors: [],
  });
});

test('clearVaultOpfs deletes only vaults/<id> and ignores missing vault directories', async () => {
  const vaultsMap = new Map([
    ['v-target', new Map([['Note.md', new Uint8Array([1])]])],
    ['v-other', new Map([['Keep.md', new Uint8Array([2])]])],
  ]);
  const rootTree = new Map([['vaults', vaultsMap]]);
  const opfs = makeFakeOpfsRoot(rootTree);
  const nav = { storage: { async getDirectory() { return opfs.root; } } };

  const removed = await siteReset.clearVaultOpfs('v-target', { navigator: nav });
  assert.equal(removed.removed, true);
  assert.equal(vaultsMap.has('v-target'), false);
  assert.equal(vaultsMap.has('v-other'), true);

  const missing = await siteReset.clearVaultOpfs('v-nonexistent', { navigator: nav });
  assert.equal(missing.removed, false);
  assert.equal(missing.error, undefined);

  const noApi = await siteReset.clearVaultOpfs('v-other', { navigator: undefined });
  assert.equal(noApi.removed, false);
});

test('deleteVaultIndexedDbs deletes all known per-vault IndexedDB databases', async () => {
  const idb = makeFakeIndexedDb();
  const res = await siteReset.deleteVaultIndexedDbs('v42', { indexedDB: idb });
  assert.deepEqual(res.deleted.sort(), [
    'ow-sync:v42',
    'v42-backup',
    'v42-cache',
    'v42-sync',
    'v42-webview',
  ]);
});
