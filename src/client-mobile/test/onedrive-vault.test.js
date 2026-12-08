'use strict';

/**
 * Unit tests for src/client-mobile/storage/onedrive-vault.js.
 * Uses synthetic share URLs and an in-memory OPFS store mock (no live personal
 * data committed, no browser DOM required).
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

function makeFakeStore(initialFiles = {}) {
  const files = new Map();
  const notifications = [];
  for (const [k, v] of Object.entries(initialFiles)) {
    const bytes = typeof v === 'string' ? new TextEncoder().encode(v) : new Uint8Array(v);
    files.set(k, bytes);
  }
  return {
    files,
    notifications,
    async readdir({ path }) {
      const p = String(path || '').replace(/^\/+|\/+$/g, '');
      const seenDirs = new Set();
      const entries = [];
      for (const key of files.keys()) {
        if (p && !key.startsWith(p + '/')) continue;
        const rest = p ? key.slice(p.length + 1) : key;
        const slash = rest.indexOf('/');
        if (slash === -1) {
          entries.push({ name: rest, type: 'file', size: files.get(key).length });
        } else {
          const dirName = rest.slice(0, slash);
          if (!seenDirs.has(dirName)) {
            seenDirs.add(dirName);
            entries.push({ name: dirName, type: 'directory', size: 0 });
          }
        }
      }
      return { files: entries };
    },
    async readFile({ path, encoding }) {
      if (!files.has(path)) {
        const e = new Error('ENOENT: ' + path);
        e.code = 'ENOENT';
        throw e;
      }
      const bytes = files.get(path);
      if (encoding) {
        return { data: new TextDecoder('utf-8').decode(bytes) };
      }
      return { data: Buffer.from(bytes).toString('base64') };
    },
    async writeFile({ path, data, encoding }) {
      const bytes = encoding
        ? new TextEncoder().encode(String(data))
        : new Uint8Array(Buffer.from(data || '', 'base64'));
      files.set(path, bytes);
      return { uri: '' };
    },
    async deleteFile({ path }) {
      if (!files.has(path)) {
        const e = new Error('ENOENT: ' + path);
        e.code = 'ENOENT';
        throw e;
      }
      files.delete(path);
      return {};
    },
    async watchAndStatAll() {
      const children = [];
      for (const [name, bytes] of files.entries()) {
        children.push({ name, type: 'file', size: bytes.length, mtime: 1 });
      }
      return { children };
    },
    notifyChange(relPath) {
      notifications.push(relPath);
    },
  };
}

global.localStorage = makeFakeLocalStorage();
const od = require('../storage/onedrive-vault');

// ── isOneDriveRoute ─────────────────────────────────────────────────────────

test('isOneDriveRoute matches /onedrive and /onedrive/* only', () => {
  for (const r of ['/onedrive', '/onedrive/', '/onedrive/https://1drv.ms/f/c/0123/Abc']) {
    assert.equal(od.isOneDriveRoute(r), true);
  }
  for (const r of ['', '/', '/starter', '/vault/123', '/onedrive-extra', '/x/onedrive/a', null]) {
    assert.equal(od.isOneDriveRoute(r), false);
  }
});

// ── parseOneDriveUrl ────────────────────────────────────────────────────────

test('parseOneDriveUrl accepts 1drv.ms and onedrive.live.com links, repairs collapsed https:/ and missing scheme', () => {
  const expectedShort = 'https://1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123';
  for (const input of [
    'https://1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123',
    'https:/1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123',
    'http://1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123',
    'http:/1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123',
    '1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123',
    '  "https://1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123#frag"  ',
  ]) {
    const parsed = od.parseOneDriveUrl(input);
    assert.ok(parsed, `expected parse for: ${input}`);
    assert.equal(parsed.shareUrl, expectedShort);
    assert.equal(parsed.host, '1drv.ms');
  }

  const live = od.parseOneDriveUrl('https://OneDrive.Live.com/?id=12345%21999&cid=12345&redeem=abc');
  assert.ok(live);
  assert.equal(live.shareUrl, 'https://onedrive.live.com/?id=12345%21999&cid=12345&redeem=abc');
  assert.equal(live.host, 'onedrive.live.com');
});

test('parseOneDriveUrl rejects non-OneDrive hosts, spoofs, bare roots, credentials, and control chars', () => {
  for (const bad of [
    '',
    '   ',
    null,
    'https://evil.com/f/c/123',
    'https://1drv.ms.evil.com/f/c/123',
    'https://fakeonedrive.live.com/x',
    'https://1drv.ms/',
    'https://onedrive.live.com/',
    'https://user:pass@1drv.ms/f/c/123',
    'https://1drv.ms:8443/f/c/123',
    'javascript:alert(1)',
    'https://1drv.ms/f/c/123\0',
    'https://1drv.ms/f/c/123\n456',
  ]) {
    assert.equal(od.parseOneDriveUrl(bad), null, `should reject: ${JSON.stringify(bad)}`);
  }
});

// ── parseOneDriveLink ───────────────────────────────────────────────────────

test('parseOneDriveLink handles full URLs, collapsed https:/, schemeless, percent-encoded, and ?url= query form', () => {
  const expected = 'https://1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123';

  const variants = [
    ['/onedrive/https://1drv.ms/f/c/0123456789abcdef/FakeShareId123', '?e=AbC123'],
    ['/onedrive/https:/1drv.ms/f/c/0123456789abcdef/FakeShareId123', '?e=AbC123'],
    ['/onedrive/1drv.ms/f/c/0123456789abcdef/FakeShareId123', '?e=AbC123'],
    ['/onedrive//1drv.ms/f/c/0123456789abcdef/FakeShareId123', '?e=AbC123'],
    ['/onedrive/' + encodeURIComponent(expected), ''],
    ['/onedrive/' + encodeURIComponent('1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123'), ''],
    ['/onedrive', '?url=' + encodeURIComponent(expected)],
    ['/onedrive/', '?url=' + expected],
  ];

  for (const [pathname, search] of variants) {
    const res = od.parseOneDriveLink(pathname, search);
    assert.ok(res, `expected result for ${pathname}${search}`);
    assert.equal(res.shareUrl, expected, `mismatch for ${pathname}${search}`);
    assert.equal(res.note, '');
    assert.equal(res.encodedNote, '');
    assert.equal(res.refreshMode, null);
  }
});

test('parseOneDriveLink preserves OneDrive query params while stripping and encoding ?note=', () => {
  const r1 = od.parseOneDriveLink(
    '/onedrive/https://1drv.ms/f/c/0123456789abcdef/FakeShareId123',
    '?e=AbC123&redeem=xyz&note=Docs/Getting%20Started',
  );
  assert.equal(r1.shareUrl, 'https://1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123&redeem=xyz');
  assert.equal(r1.note, 'Docs/Getting Started');
  assert.equal(r1.encodedNote, 'Docs/Getting%20Started');
  assert.equal(r1.refreshMode, null);

  // Unencoded ?url=https://onedrive.live.com/?id=123&cid=456&redeem=abc&note=Welcome
  const r2 = od.parseOneDriveLink(
    '/onedrive',
    '?url=https://onedrive.live.com/?id=123&cid=456&redeem=abc&note=/Folder//Intro/',
  );
  assert.equal(r2.shareUrl, 'https://onedrive.live.com/?id=123&cid=456&redeem=abc');
  assert.equal(r2.note, 'Folder/Intro');
  assert.equal(r2.encodedNote, 'Folder/Intro');
  assert.equal(r2.refreshMode, null);
});

test('parseOneDriveLink supports path & query refresh and refresh-all/reset modes while preserving OneDrive params', () => {
  const baseShare = 'https://1drv.ms/f/c/0123456789abcdef/FakeShareId123';
  const expectedShare = baseShare + '?e=AbC123';

  const refreshCases = [
    ['/onedrive/refresh/' + baseShare, '?e=AbC123'],
    ['/onedrive/refresh/https:/1drv.ms/f/c/0123456789abcdef/FakeShareId123', '?e=AbC123&note=Docs/Note'],
    ['/onedrive/refresh/' + encodeURIComponent(expectedShare), ''],
    ['/onedrive/refresh', '?url=' + encodeURIComponent(expectedShare)],
    ['/onedrive/' + baseShare, '?e=AbC123&refresh'],
    ['/onedrive/' + baseShare, '?e=AbC123&refresh=1'],
    ['/onedrive/' + baseShare, '?refresh=true&e=AbC123'],
    ['/onedrive/' + encodeURIComponent(baseShare + '?e=AbC123&refresh=1'), ''],
  ];

  for (const [pathname, search] of refreshCases) {
    const parsed = od.parseOneDriveLink(pathname, search);
    assert.ok(parsed, `expected refresh parse for ${pathname}${search}`);
    assert.equal(parsed.refreshMode, 'refresh', `expected refreshMode=refresh for ${pathname}${search}`);
    assert.equal(parsed.shareUrl, expectedShare, `expected clean shareUrl for ${pathname}${search}`);
    assert.equal(parsed.normalizedUrl, expectedShare);
  }

  const resetCases = [
    ['/onedrive/refresh-all/' + baseShare, '?e=AbC123'],
    ['/onedrive/reset/' + baseShare, '?e=AbC123&note=Welcome'],
    ['/onedrive/reset/' + encodeURIComponent(expectedShare), ''],
    ['/onedrive/refresh-all', '?url=' + encodeURIComponent(expectedShare)],
    ['/onedrive/' + baseShare, '?e=AbC123&refresh=all'],
    ['/onedrive/' + baseShare, '?e=AbC123&refresh=reset'],
    ['/onedrive/' + baseShare, '?e=AbC123&reset'],
    ['/onedrive/' + baseShare, '?e=AbC123&reset=1'],
    ['/onedrive/' + baseShare, '?e=AbC123&reset=true'],
    ['/onedrive/' + encodeURIComponent(baseShare + '?e=AbC123&reset=true'), ''],
  ];

  for (const [pathname, search] of resetCases) {
    const parsed = od.parseOneDriveLink(pathname, search);
    assert.ok(parsed, `expected reset parse for ${pathname}${search}`);
    assert.equal(parsed.refreshMode, 'reset', `expected refreshMode=reset for ${pathname}${search}`);
    assert.equal(parsed.shareUrl, expectedShare, `expected clean shareUrl for ${pathname}${search}`);
    assert.equal(parsed.normalizedUrl, expectedShare);
  }

  // Sole ?refresh without OneDrive query params leaves clean shareUrl without '?'
  const bareRefresh = od.parseOneDriveLink('/onedrive/' + baseShare, '?refresh');
  assert.equal(bareRefresh.shareUrl, baseShare);
  assert.equal(bareRefresh.refreshMode, 'refresh');

  // Explicit falsy control params do not trigger refresh/reset
  const disabled = od.parseOneDriveLink('/onedrive/' + baseShare, '?e=AbC123&refresh=0&reset=false');
  assert.equal(disabled.shareUrl, expectedShare);
  assert.equal(disabled.refreshMode, null);

  // Bare directive path without share URL returns null (never triggers wipe)
  for (const badPath of ['/onedrive/refresh', '/onedrive/refresh/', '/onedrive/reset', '/onedrive/refresh-all/']) {
    assert.equal(od.parseOneDriveLink(badPath, ''), null, `expected null for bare ${badPath}`);
  }
});

test('buildOneDriveShareUrl round-trips through parseOneDriveLink', () => {
  const built = od.buildOneDriveShareUrl('https://1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123', 'Docs/My Note');
  assert.equal(built, '/onedrive/https://1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123&note=Docs/My%20Note');
  const qIdx = built.indexOf('?');
  const parsed = od.parseOneDriveLink(built.slice(0, qIdx), built.slice(qIdx));
  assert.equal(parsed.shareUrl, 'https://1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123');
  assert.equal(parsed.note, 'Docs/My Note');
  assert.equal(parsed.refreshMode, null);
});

// ── priorityScore & planSync ────────────────────────────────────────────────

test('priorityScore prioritizes .obsidian/ and targetNote before shallow notes and large attachments', () => {
  const list = [
    { path: 'raw/large.pdf', size: 10 * 1024 * 1024 },
    { path: 'raw/page.html', size: 5000 },
    { path: 'deep/sub/folder/note.md', size: 1000 },
    { path: 'README.md', size: 500 },
    { path: 'Topics/Target Note.md', size: 2000 },
    { path: '.obsidian/app.json', size: 100 },
  ];
  list.sort((a, b) => {
    const pa = od.priorityScore(a.path, a.size, 'Topics/Target Note');
    const pb = od.priorityScore(b.path, b.size, 'Topics/Target Note');
    return (pa.tier - pb.tier) || (pa.depth - pb.depth) || (pa.size - pb.size);
  });
  assert.deepEqual(list.map((x) => x.path), [
    '.obsidian/app.json',
    'Topics/Target Note.md',
    'README.md',
    'deep/sub/folder/note.md',
    'raw/page.html',
    'raw/large.pdf',
  ]);
});

test('planSync handles first sync, unchanged rev, clean update, local conflict, deletions, and device-local workspace', () => {
  const plan = od.planSync({
    remote: {
      'new.md': { rev: 'r1', size: 10 },
      'same.md': { rev: 'r1', size: 10 },
      'updated.md': { rev: 'r2', size: 10 },
      'conflict.md': { rev: 'r2', size: 10 },
      '.obsidian/workspace.json': { rev: 'rw2', size: 10 },
    },
    synced: {
      'same.md': { rev: 'r1', localSha1: 'sha-same' },
      'updated.md': { rev: 'r1', localSha1: 'sha-old' },
      'conflict.md': { rev: 'r1', localSha1: 'sha-old' },
      'deleted-upstream.md': { rev: 'r1', localSha1: 'sha-del' },
      'deleted-but-edited.md': { rev: 'r1', localSha1: 'sha-orig' },
      '.obsidian/workspace.json': { rev: 'rw1', localSha1: 'sha-w1' },
    },
    local: {
      'new.md': null,
      'same.md': 'sha-same',
      'updated.md': 'sha-old',
      'conflict.md': 'sha-edited',
      'deleted-upstream.md': 'sha-del',
      'deleted-but-edited.md': 'sha-mine',
      '.obsidian/workspace.json': 'sha-live',
    },
  });

  assert.deepEqual(plan.write.sort(), ['new.md', 'updated.md']);
  assert.deepEqual(plan.unchanged.sort(), ['.obsidian/workspace.json', 'same.md']);
  assert.deepEqual(plan.delete, ['deleted-upstream.md']);
  assert.deepEqual(plan.conflict.sort(), ['conflict.md', 'deleted-but-edited.md']);
});

// ── syncVault & continueBackgroundSync (mocked proxy fetch) ─────────────────

function makeMockProxyFetch(treeDef) {
  return async (url, init) => {
    const body = JSON.parse(init.body || '{}');
    if (url === '/api/onedrive/resolve') {
      return new Response(JSON.stringify({
        ok: true,
        id: 'root-folder-id',
        driveId: 'drive-001',
        name: treeDef.name || 'MockVault',
        childCount: 2,
        size: 1000,
        apiBase: 'https://my.microsoftpersonalcontent.com/_api/v2.0',
        shareToken: 'u!fake',
        mode: 'spo-badger',
        webUrl: 'https://onedrive.live.com/?id=root-folder-id',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === '/api/onedrive/list') {
      const items = treeDef.folders[body.itemId] || [];
      return new Response(JSON.stringify({ ok: true, items, nextLink: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === '/api/onedrive/download') {
      const payload = treeDef.contents[body.itemId];
      if (payload === undefined) {
        return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
      }
      return new Response(payload, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
    }
    throw new Error('Unexpected fetch: ' + url);
  };
}

test('syncVault clones nested folders, .obsidian config, UTF-8 markdown and binary bytes, skipping .git and >25MB files', async () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
  const treeDef = {
    name: 'Study Vault',
    folders: {
      'root-folder-id': [
        { id: 'dir-git', driveId: 'drive-001', name: '.git', isFolder: true, childCount: 1, size: 100 },
        { id: 'dir-obs', driveId: 'drive-001', name: '.obsidian', isFolder: true, childCount: 1, size: 30 },
        { id: 'dir-notes', driveId: 'drive-001', name: 'Notes', isFolder: true, childCount: 2, size: 200 },
        { id: 'file-readme', driveId: 'drive-001', name: 'README.md', isFolder: false, size: 12, eTag: 'e1', downloadUrl: 'https://my.microsoftpersonalcontent.com/dl/readme' },
        { id: 'file-huge', driveId: 'drive-001', name: 'huge.pdf', isFolder: false, size: od.MAX_FILE_BYTES + 1, eTag: 'e2', downloadUrl: 'https://my.microsoftpersonalcontent.com/dl/huge' },
      ],
      'dir-git': [
        { id: 'file-git', driveId: 'drive-001', name: 'HEAD', isFolder: false, size: 10, eTag: 'eg', downloadUrl: 'https://my.microsoftpersonalcontent.com/dl/head' },
      ],
      'dir-obs': [
        { id: 'file-app', driveId: 'drive-001', name: 'app.json', isFolder: false, size: 22, eTag: 'eo', downloadUrl: 'https://my.microsoftpersonalcontent.com/dl/app' },
      ],
      'dir-notes': [
        { id: 'file-note', driveId: 'drive-001', name: 'Calculus.md', isFolder: false, size: 19, eTag: 'en', downloadUrl: 'https://my.microsoftpersonalcontent.com/dl/note' },
        { id: 'file-img', driveId: 'drive-001', name: 'diagram.png', isFolder: false, size: pngBytes.length, eTag: 'ei', downloadUrl: 'https://my.microsoftpersonalcontent.com/dl/img' },
      ],
    },
    contents: {
      'file-readme': '# Study Home',
      'file-app': '{"vimMode":false}',
      'file-note': '# Calculus\n\nשלום',
      'file-img': pngBytes,
    },
  };

  global.localStorage = makeFakeLocalStorage();
  od.setVaultState('v-od-1', { shareUrl: 'https://1drv.ms/f/c/0123456789abcdef/FakeShareId123?e=AbC123', files: {} });

  const store = makeFakeStore();
  const res = await od.syncVault(store, 'v-od-1', { fetchImpl: makeMockProxyFetch(treeDef) });

  assert.equal(res.complete, true);
  assert.equal(res.written, 4);
  assert.deepEqual(res.skipped, ['huge.pdf']);
  assert.equal(res.failures.length, 0);

  assert.equal(new TextDecoder().decode(store.files.get('README.md')), '# Study Home');
  assert.equal(new TextDecoder().decode(store.files.get('.obsidian/app.json')), '{"vimMode":false}');
  assert.equal(new TextDecoder().decode(store.files.get('Notes/Calculus.md')), '# Calculus\n\nשלום');
  assert.deepEqual(Array.from(store.files.get('Notes/diagram.png')), Array.from(pngBytes));
  assert.equal(store.files.has('.git/HEAD'), false);
  assert.equal(store.files.has('huge.pdf'), false);

  const saved = od.getVaultState('v-od-1');
  assert.equal(saved.complete, true);
  assert.equal(saved.folderKey, 'drive-001:root-folder-id');
  assert.ok(saved.files['Notes/Calculus.md'].localSha1);
});

test('syncVault splits large vaults into blocking + deferred batches and continueBackgroundSync finishes with notifyChange', async () => {
  const rootItems = [
    { id: 'dir-obs', driveId: 'drive-001', name: '.obsidian', isFolder: true, childCount: 1, size: 10 },
  ];
  const contents = {
    'file-obs': '{"readableLineLength":false}',
  };
  for (let i = 0; i < 260; i++) {
    const id = 'f-' + i;
    const name = `Note-${String(i).padStart(3, '0')}.md`;
    rootItems.push({
      id,
      driveId: 'drive-001',
      name,
      isFolder: false,
      size: 100,
      eTag: 'e-' + i,
      downloadUrl: 'https://my.microsoftpersonalcontent.com/dl/' + id,
    });
    contents[id] = 'content ' + i;
  }

  const treeDef = {
    name: 'Big Vault',
    folders: {
      'root-folder-id': rootItems,
      'dir-obs': [
        { id: 'file-obs', driveId: 'drive-001', name: 'app.json', isFolder: false, size: 28, eTag: 'eo', downloadUrl: 'https://my.microsoftpersonalcontent.com/dl/obs' },
      ],
    },
    contents,
  };

  global.localStorage = makeFakeLocalStorage();
  od.setVaultState('v-od-big', { shareUrl: 'https://1drv.ms/f/c/0123456789abcdef/FakeBigVault?e=AbC123', files: {} });

  const store = makeFakeStore();
  const fetchImpl = makeMockProxyFetch(treeDef);
  const res = await od.syncVault(store, 'v-od-big', { fetchImpl });

  assert.equal(res.complete, false);
  assert.equal(res.written, 120);
  assert.equal(res.deferred.length, 141);
  assert.equal(store.files.has('.obsidian/app.json'), true);

  const bgRes = await od.continueBackgroundSync(store, 'v-od-big', res.deferred, res.meta, { fetchImpl });
  assert.equal(bgRes.complete, true);
  assert.equal(bgRes.written, 141);
  assert.equal(bgRes.failures.length, 0);
  assert.equal(store.files.size, 261);
  assert.equal(store.notifications.length, 141);
  assert.equal(od.getVaultState('v-od-big').complete, true);
});

test('planSync({force:true}) overwrites all remote files and deletes extra local/synced files', () => {
  const plan = od.planSync({
    force: true,
    remote: {
      'README.md': { rev: 'r1', size: 10 },
      '.obsidian/workspace.json': { rev: 'rw1', size: 10 },
    },
    synced: {
      'README.md': { rev: 'r1', localSha1: 'sha1' },
      'removed.md': { rev: 'r1', localSha1: 'sha-old' },
    },
    local: {
      'README.md': 'sha-edited',
      '.obsidian/workspace.json': 'sha-live',
      'removed.md': 'sha-edited-local',
      'extra-untracked.md': 'present',
    },
  });

  assert.deepEqual(plan.write.sort(), ['.obsidian/workspace.json', 'README.md']);
  assert.deepEqual(plan.delete.sort(), ['extra-untracked.md', 'removed.md']);
  assert.deepEqual(plan.conflict, []);
  assert.deepEqual(plan.unchanged, []);
});

test('syncVault({force:true}) re-fetches unchanged/locally-edited files and deletes stale files', async () => {
  const treeDef = {
    name: 'Refresh Vault',
    folders: {
      'root-folder-id': [
        { id: 'f-readme', driveId: 'drive-001', name: 'README.md', isFolder: false, size: 12, eTag: 'e-same', downloadUrl: 'https://my.microsoftpersonalcontent.com/dl/readme' },
      ],
    },
    contents: {
      'f-readme': '# Fresh Remote',
    },
  };

  global.localStorage = makeFakeLocalStorage();
  od.setVaultState('v-od-force', {
    shareUrl: 'https://1drv.ms/f/c/0123456789abcdef/FakeForce?e=AbC123',
    syncedAt: Date.now() - 10000,
    complete: true,
    files: {
      'README.md': { rev: 'e-same', localSha1: 'old-sha' },
      'stale-synced.md': { rev: 'e-stale', localSha1: 'stale-sha' },
    },
  });

  const store = makeFakeStore({
    'README.md': '# Stale Local Edit',
    'stale-synced.md': 'stale synced content',
    'stale-untracked.md': 'stale untracked content',
  });

  const res = await od.syncVault(store, 'v-od-force', {
    force: true,
    fetchImpl: makeMockProxyFetch(treeDef),
  });

  assert.equal(res.written, 1);
  assert.equal(res.deleted, 2);
  assert.equal(res.unchanged, 0);
  assert.equal(res.conflicts.length, 0);
  assert.equal(new TextDecoder().decode(store.files.get('README.md')), '# Fresh Remote');
  assert.equal(store.files.has('stale-synced.md'), false);
  assert.equal(store.files.has('stale-untracked.md'), false);
});
