'use strict';

/**
 * Unit tests for local-vault-registry.js's create(name, opts) — extended
 * (docs/plans/seed-demo.md §3א, §6 risk) to accept a fixed `opts.id` (used
 * by the lazy Demo vault, boot.js ensureDemo) while falling back to uuid()
 * when omitted (existing callers — create-vault interceptor, folder-vault
 * flow — must see zero behavior change).
 *
 * No DOM available under node:test/bun test — polyfills a fake
 * `localStorage` on `global` before requiring the module (same "no window.
 * qualifier" pattern documented at the top of local-vault-registry.js).
 * Full-browser verification (registry persists across reload, etc.) is out
 * of scope here — covered by calev-heavy.
 */

const assert = require('assert/strict');
const test = require('node:test');

function makeFakeLocalStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

function freshRegistry() {
  global.localStorage = makeFakeLocalStorage();
  delete require.cache[require.resolve('../local-vault-registry')];
  return require('../local-vault-registry');
}

test('create() with no opts.id mints a uuid — unchanged behavior for existing callers (brief §6 risk)', () => {
  const registry = freshRegistry();
  const v1 = registry.create('My Vault');
  const v2 = registry.create('Another Vault');
  assert.ok(v1.id, 'id is truthy');
  assert.ok(v2.id, 'id is truthy');
  assert.notEqual(v1.id, v2.id, 'two create() calls without opts.id get different ids');
  assert.equal(v1.name, 'My Vault');
  assert.equal(registry.get(v1.id).name, 'My Vault');
});

test('create() with opts.id uses the fixed id instead of minting a uuid (brief §3א, core of ensureDemo)', () => {
  const registry = freshRegistry();
  const v = registry.create('Demo', { id: '0000demo0000demo' });
  assert.equal(v.id, '0000demo0000demo');
  assert.equal(registry.get('0000demo0000demo').name, 'Demo');
});

test('create() with opts.id twice overwrites the same entry (idempotent id) rather than creating a duplicate', () => {
  const registry = freshRegistry();
  registry.create('Demo', { id: 'fixed-id' });
  registry.create('Demo', { id: 'fixed-id' });
  const all = registry.list();
  assert.equal(all.filter((v) => v.id === 'fixed-id').length, 1);
});

test('create() default type is "local"; opts.type is respected', () => {
  const registry = freshRegistry();
  const v1 = registry.create('A');
  assert.equal(v1.type, 'local');
  const v2 = registry.create('B', { type: 'folder' });
  assert.equal(v2.type, 'folder');
});

// ── storage — WHERE the bytes live, as opposed to `type` (what the vault is)
// The two used to be one field, because every combination that existed had a
// single answer; a GitHub repository cloned into a picked directory
// ('github' + 'folder') is the case that needs both.

test('storage defaults to "opfs", and to "folder" for a type:"folder" vault — derived, so a registry written before the field existed needs no migration', () => {
  const registry = freshRegistry();
  assert.equal(registry.create('A').storage, 'opfs');
  assert.equal(registry.create('B', { type: 'github' }).storage, 'opfs');
  assert.equal(registry.create('C', { type: 'folder' }).storage, 'folder');
});

test('opts.storage is respected and survives a reload — a "github" vault can live in a picked folder', () => {
  const registry = freshRegistry();
  const v = registry.create('repo', { type: 'github', storage: 'folder' });
  assert.equal(v.type, 'github');
  assert.equal(v.storage, 'folder');
  // get()/list() must agree with create()'s return value, and with each other
  assert.equal(registry.get(v.id).storage, 'folder');
  assert.equal(registry.list().find((e) => e.id === v.id).storage, 'folder');
});

test('a pre-existing entry with no storage key (the on-disk shape before this field) still reads back correctly', () => {
  const registry = freshRegistry();
  global.localStorage.setItem('obsidian-web:local-vaults', JSON.stringify({
    old1: { name: 'Old OPFS', createdAt: 1, type: 'local' },
    old2: { name: 'Old folder', createdAt: 2, type: 'folder' },
    old3: { name: 'Old github', createdAt: 3, type: 'github' },
  }));
  assert.equal(registry.get('old1').storage, 'opfs');
  assert.equal(registry.get('old2').storage, 'folder');
  assert.equal(registry.get('old3').storage, 'opfs');
});

test('has()/get() reflect create() with a fixed id', () => {
  const registry = freshRegistry();
  assert.equal(registry.has('0000demo0000demo'), false);
  registry.create('Demo', { id: '0000demo0000demo' });
  assert.equal(registry.has('0000demo0000demo'), true);
});

// ── vaultPath(id, name) — docs/plans/electron-shim-foundation.md §3.4 ──

test('vaultPath(id, name) builds "/ow/<id>/<name>"', () => {
  const registry = freshRegistry();
  assert.equal(registry.vaultPath('abc123', 'My Vault'), '/ow/abc123/My Vault');
});

test('vaultPath(id) with no/empty name falls back to the id itself — two-arg signature is deliberate: get(id) does not return id, so vaultPath(get(id)) would otherwise silently produce "/ow/undefined/<name>"', () => {
  const registry = freshRegistry();
  assert.equal(registry.vaultPath('abc123'), '/ow/abc123/abc123');
  assert.equal(registry.vaultPath('abc123', ''), '/ow/abc123/abc123');
  assert.equal(registry.vaultPath('abc123', undefined), '/ow/abc123/abc123');
});

// ── devicePath, setDevicePath, findByDevicePath (/on-this-device/) ─────────

test('create() persists optional devicePath and omits it when absent (backwards-compatible)', () => {
  const registry = freshRegistry();
  const plain = registry.create('Plain', { type: 'folder' });
  assert.equal('devicePath' in plain, false);
  assert.equal('devicePath' in registry.get(plain.id), false);

  const linked = registry.create('Team Notes', {
    type: 'folder',
    devicePath: '\\\\fileserver\\vaults\\team-notes',
  });
  assert.equal(linked.devicePath, '\\\\fileserver\\vaults\\team-notes');
  assert.equal(registry.get(linked.id).devicePath, '\\\\fileserver\\vaults\\team-notes');
  assert.equal(registry.list().find((e) => e.id === linked.id).devicePath, '\\\\fileserver\\vaults\\team-notes');
});

test('setDevicePath() updates and clears devicePath, returning false for unknown ids', () => {
  const registry = freshRegistry();
  assert.equal(registry.setDevicePath('missing', '/Users/alice/vault'), false);

  const v = registry.create('Notes', { type: 'folder' });
  assert.equal(registry.setDevicePath(v.id, 'C:\\Users\\alice\\Notes'), true);
  assert.equal(registry.get(v.id).devicePath, 'C:\\Users\\alice\\Notes');

  assert.equal(registry.setDevicePath(v.id, ''), true);
  assert.equal('devicePath' in registry.get(v.id), false);
});

test('findByDevicePath() matches UNC & Windows paths across slash direction, trailing slashes, and case', () => {
  const registry = freshRegistry();
  const unc = registry.create('Team Notes', {
    type: 'folder',
    devicePath: '\\\\FileServer\\Vaults\\Team-Notes\\',
  });
  const win = registry.create('Local Notes', {
    type: 'folder',
    devicePath: 'C:/Users/Alice/Vault/',
  });
  const posix = registry.create('Mac Notes', {
    type: 'folder',
    devicePath: '/Users/alice/Vault/',
  });

  assert.equal(registry.findByDevicePath('//fileserver/vaults/team-notes').id, unc.id);
  assert.equal(registry.findByDevicePath('\\\\FILESERVER\\vaults\\TEAM-NOTES').id, unc.id);
  assert.equal(registry.findByDevicePath('c:\\users\\alice\\vault').id, win.id);
  assert.equal(registry.findByDevicePath('/Users/alice/Vault').id, posix.id);
  assert.equal(registry.findByDevicePath('/users/alice/vault'), null);
  assert.equal(registry.findByDevicePath(''), null);
  assert.equal(registry.findByDevicePath('\\\\other\\share\\vault'), null);
});

test('findByDevicePath() prefers folder-backed entries over non-folder entries', () => {
  const registry = freshRegistry();
  registry.create('OPFS Copy', {
    type: 'local',
    devicePath: '\\\\fileserver\\vaults\\shared',
  });
  const folderEntry = registry.create('Folder Copy', {
    type: 'folder',
    devicePath: '\\\\fileserver\\vaults\\shared',
  });

  const found = registry.findByDevicePath('//fileserver/vaults/shared');
  assert.equal(found.id, folderEntry.id);
  assert.equal(found.storage, 'folder');
});

test('findByDevicePathPrefix() resolves deep document paths to the longest matching vault and relative notePath', () => {
  const registry = freshRegistry();
  const rootUnc = registry.create('Docs', {
    type: 'folder',
    devicePath: '\\\\fileserver\\common\\docs',
  });
  const nestedUnc = registry.create('Project', {
    type: 'folder',
    devicePath: '\\\\fileserver\\common\\docs\\project-alpha',
  });
  const winVault = registry.create('TestVault', {
    type: 'folder',
    devicePath: 'C:\\Users\\alice\\Downloads\\testvault',
  });
  const posixVault = registry.create('MacVault', {
    type: 'folder',
    devicePath: '/Users/alice/Vault',
  });

  // Exact vault root match -> empty notePath
  const exact = registry.findByDevicePathPrefix('\\\\FILESERVER\\common\\docs');
  assert.equal(exact.vault.id, rootUnc.id);
  assert.equal(exact.notePath, '');

  // Deep document inside rootUnc (not under nestedUnc)
  const inRoot = registry.findByDevicePathPrefix('\\\\fileserver\\common\\docs\\guides\\Intro.md');
  assert.equal(inRoot.vault.id, rootUnc.id);
  assert.equal(inRoot.notePath, 'guides/Intro.md');

  // Longest prefix wins when nested vault is also registered
  const inNested = registry.findByDevicePathPrefix(
    '\\\\FILESERVER\\Common\\Docs\\Project-Alpha\\stage-1\\notes\\edges.md'
  );
  assert.equal(inNested.vault.id, nestedUnc.id);
  assert.equal(inNested.notePath, 'stage-1/notes/edges.md');

  // Segment-boundary safety: \\fileserver\common\docs2 must NOT match \\fileserver\common\docs
  assert.equal(registry.findByDevicePathPrefix('\\\\fileserver\\common\\docs2\\edges.md'), null);

  // Windows path: case-insensitive prefix match, preserves original casing in notePath
  const inWin = registry.findByDevicePathPrefix('c:\\users\\ALICE\\downloads\\testvault\\Notes\\My File.md');
  assert.equal(inWin.vault.id, winVault.id);
  assert.equal(inWin.notePath, 'Notes/My File.md');

  // POSIX path: case-sensitive
  const inPosix = registry.findByDevicePathPrefix('/Users/alice/Vault/Notes/Welcome.md');
  assert.equal(inPosix.vault.id, posixVault.id);
  assert.equal(inPosix.notePath, 'Notes/Welcome.md');
  assert.equal(registry.findByDevicePathPrefix('/users/alice/vault/Notes/Welcome.md'), null);
});

// ── onedriveUrl, onedriveKey, setOneDriveMeta, findByOneDrive ───────────────

test('create() persists optional onedriveUrl/onedriveKey and omits them when absent', () => {
  const registry = freshRegistry();
  const plain = registry.create('Plain');
  assert.equal('onedriveUrl' in plain, false);
  assert.equal('onedriveKey' in plain, false);

  const odVault = registry.create('Study Notes', {
    type: 'onedrive',
    storage: 'opfs',
    onedriveUrl: 'https://1drv.ms/f/c/0123456789abcdef/FakeShareId?e=AbC123',
    onedriveKey: 'drive-1:item-1',
  });
  assert.equal(odVault.type, 'onedrive');
  assert.equal(odVault.storage, 'opfs');
  assert.equal(odVault.onedriveUrl, 'https://1drv.ms/f/c/0123456789abcdef/FakeShareId?e=AbC123');
  assert.equal(odVault.onedriveKey, 'drive-1:item-1');
  assert.equal(registry.get(odVault.id).onedriveKey, 'drive-1:item-1');
  assert.equal(registry.list().find((e) => e.id === odVault.id).onedriveUrl, odVault.onedriveUrl);
});

test('setOneDriveMeta() and findByOneDrive() match share URLs and folder keys cleanly', () => {
  const registry = freshRegistry();
  assert.equal(registry.setOneDriveMeta('missing', { url: 'https://1drv.ms/f/c/0123/Abc' }), false);

  const v = registry.create('OneDrive Vault', { type: 'onedrive' });
  assert.equal(registry.setOneDriveMeta(v.id, {
    url: 'https://1drv.ms/f/c/0123456789abcdef/FakeShareId?e=AbC123',
    key: 'drive-1:item-1',
  }), true);

  assert.equal(registry.findByOneDrive('1drv.ms/f/c/0123456789abcdef/FakeShareId?e=AbC123').id, v.id);
  assert.equal(registry.findByOneDrive('https:/1DRV.MS/f/c/0123456789abcdef/FakeShareId?e=AbC123').id, v.id);
  assert.equal(registry.findByOneDrive('drive-1:item-1').id, v.id);
  assert.equal(registry.findByOneDrive('drive-1:other-item'), null);
});
