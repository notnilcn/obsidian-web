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

test('downloadItem uses direct CDN without hitting /api/onedrive/download when CORS succeeds', async () => {
  const treeDef = {
    name: 'Direct CDN Vault',
    folders: {
      'root-folder-id': [
        { id: 'f1', driveId: 'drive-001', name: 'A.md', isFolder: false, size: 7, eTag: 'e1', downloadUrl: 'https://cdn.example.test/file-1' },
        { id: 'f2', driveId: 'drive-001', name: 'B.md', isFolder: false, size: 7, eTag: 'e2', downloadUrl: 'https://cdn.example.test/file-2' },
      ],
    },
    contents: {
      'f1': 'hello 1',
      'f2': 'hello 2',
    },
  };
  let proxyDlCalls = 0;
  let directDlCalls = 0;
  const baseFetch = makeMockProxyFetch(treeDef);
  const fetchImpl = async (url, init) => {
    if (url === 'https://cdn.example.test/file-1') {
      directDlCalls++;
      return new Response('hello 1', { status: 200 });
    }
    if (url === 'https://cdn.example.test/file-2') {
      directDlCalls++;
      return new Response('hello 2', { status: 200 });
    }
    if (url === '/api/onedrive/download') proxyDlCalls++;
    return baseFetch(url, init);
  };

  global.localStorage = makeFakeLocalStorage();
  od.setVaultState('v-od-direct', { shareUrl: 'https://1drv.ms/f/c/0123456789abcdef/DirectTest?e=AbC123', files: {} });

  const store = makeFakeStore();
  let writeBytesCalls = 0;
  store.writeFileBytes = async (relPath, bytes) => {
    writeBytesCalls++;
    store.files.set(relPath, new Uint8Array(bytes));
    return { uri: '' };
  };

  const res = await od.syncVault(store, 'v-od-direct', { fetchImpl });
  assert.equal(res.written, 2);
  assert.equal(directDlCalls, 2);
  assert.equal(proxyDlCalls, 0);
  assert.equal(writeBytesCalls, 2);
  assert.equal(res.transportStats.directDownloads, 2);
  assert.equal(res.transportStats.proxyDownloads, 0);
  assert.equal(new TextDecoder().decode(store.files.get('A.md')), 'hello 1');
});

test('downloadItem falls back to proxy on CORS/network errors and disables direct after 3 consecutive errors, while 401/403 fallback keeps direct enabled', async () => {
  const baseFetch = makeMockProxyFetch({
    name: 'Fallback Vault',
    folders: {
      'root-folder-id': [
        { id: 'f1', driveId: 'drive-001', name: '1.md', isFolder: false, size: 2, eTag: 'e1', downloadUrl: 'https://cdn.example.test/f1' },
        { id: 'f2', driveId: 'drive-001', name: '2.md', isFolder: false, size: 2, eTag: 'e2', downloadUrl: 'https://cdn.example.test/f2' },
        { id: 'f3', driveId: 'drive-001', name: '3.md', isFolder: false, size: 2, eTag: 'e3', downloadUrl: 'https://cdn.example.test/f3' },
        { id: 'f4', driveId: 'drive-001', name: '4.md', isFolder: false, size: 2, eTag: 'e4', downloadUrl: 'https://cdn.example.test/f4' },
      ],
    },
    contents: { 'f1': 'c1', 'f2': 'c2', 'f3': 'c3', 'f4': 'c4' },
  });

  let directAttempts = 0;
  let proxyAttempts = 0;
  const corsFetch = async (url, init) => {
    if (String(url).startsWith('https://cdn.example.test/')) {
      directAttempts++;
      throw new TypeError('Failed to fetch (CORS)');
    }
    if (url === '/api/onedrive/download') proxyAttempts++;
    return baseFetch(url, init);
  };

  global.localStorage = makeFakeLocalStorage();
  od.setVaultState('v-od-cors', { shareUrl: 'https://1drv.ms/f/c/0123456789abcdef/CorsTest?e=AbC123', files: {} });
  const store = makeFakeStore();
  // Run with concurrency 1 so sequential 3-strike disable is deterministic
  const transport = { directDisabled: false, directSuccesses: 0, directConsecNetErrors: 0, directDownloads: 0, proxyDownloads: 0 };
  const meta = { apiBase: 'https://my.microsoftpersonalcontent.com/_api/v2.0', driveId: 'drive-001', id: 'root-folder-id', mode: 'spo-badger', shareToken: 'u!fake' };
  for (let i = 1; i <= 4; i++) {
    const bytes = await od.downloadItem(
      { id: 'f' + i, path: i + '.md', downloadUrl: 'https://cdn.example.test/f' + i },
      meta,
      { fetchImpl: corsFetch, transport },
    );
    assert.equal(new TextDecoder().decode(bytes), 'c' + i);
  }
  assert.equal(directAttempts, 3);
  assert.equal(proxyAttempts, 4);
  assert.equal(transport.directDisabled, true);

  // 401/403 expired tempauth falls back to proxy WITHOUT disabling direct CDN
  let expiredDirectCalls = 0;
  let freshDirectCalls = 0;
  let expiredProxyCalls = 0;
  const authFetch = async (url, init) => {
    if (url === 'https://cdn.example.test/expired') {
      expiredDirectCalls++;
      return new Response('expired', { status: 401 });
    }
    if (url === 'https://cdn.example.test/fresh') {
      freshDirectCalls++;
      return new Response('c2', { status: 200 });
    }
    if (url === '/api/onedrive/download') expiredProxyCalls++;
    return baseFetch(url, init);
  };
  const authTransport = { directDisabled: false, directSuccesses: 0, directConsecNetErrors: 0, directDownloads: 0, proxyDownloads: 0 };
  const b1 = await od.downloadItem({ id: 'f1', path: '1.md', downloadUrl: 'https://cdn.example.test/expired' }, meta, { fetchImpl: authFetch, transport: authTransport });
  const b2 = await od.downloadItem({ id: 'f2', path: '2.md', downloadUrl: 'https://cdn.example.test/fresh' }, meta, { fetchImpl: authFetch, transport: authTransport });
  assert.equal(new TextDecoder().decode(b1), 'c1');
  assert.equal(new TextDecoder().decode(b2), 'c2');
  assert.equal(expiredDirectCalls, 1);
  assert.equal(expiredProxyCalls, 1);
  assert.equal(freshDirectCalls, 1);
  assert.equal(authTransport.directDisabled, false);
});

test('syncVault fastStart lists only root + .obsidian + targetNote ancestors, caches resolveShare, and continueBackgroundSync pipelines pendingDirs', async () => {
  const treeDef = {
    name: 'FastStart Vault',
    folders: {
      'root-folder-id': [
        { id: 'dir-obs', driveId: 'drive-001', name: '.obsidian', isFolder: true, childCount: 1, size: 20 },
        { id: 'dir-notes', driveId: 'drive-001', name: 'Nested', isFolder: true, childCount: 2, size: 50 },
        { id: 'dir-archive', driveId: 'drive-001', name: 'Archive', isFolder: true, childCount: 2, size: 5000 },
        { id: 'f-root', driveId: 'drive-001', name: 'Home.md', isFolder: false, size: 8, eTag: 'er', downloadUrl: 'https://cdn.example.test/home' },
      ],
      'dir-obs': [
        { id: 'f-app', driveId: 'drive-001', name: 'app.json', isFolder: false, size: 15, eTag: 'ea', downloadUrl: 'https://cdn.example.test/app' },
      ],
      'dir-notes': [
        { id: 'dir-sub', driveId: 'drive-001', name: 'Sub', isFolder: true, childCount: 1, size: 20 },
        { id: 'f-sib', driveId: 'drive-001', name: 'Sibling.md', isFolder: false, size: 10, eTag: 'es', downloadUrl: 'https://cdn.example.test/sib' },
      ],
      'dir-sub': [
        { id: 'f-target', driveId: 'drive-001', name: 'Target.md', isFolder: false, size: 12, eTag: 'et', downloadUrl: 'https://cdn.example.test/target' },
      ],
      'dir-archive': [
        { id: 'f-arch1', driveId: 'drive-001', name: 'Old1.md', isFolder: false, size: 10, eTag: 'eo1', downloadUrl: 'https://cdn.example.test/old1' },
        { id: 'f-arch2', driveId: 'drive-001', name: 'Old2.md', isFolder: false, size: 10, eTag: 'eo2', downloadUrl: 'https://cdn.example.test/old2' },
      ],
    },
    contents: {
      'f-root': '# Home\n\n',
      'f-app': '{"vimMode":true}',
      'f-sib': '# Sibling ',
      'f-target': '# TargetBody',
      'f-arch1': '# Arch 1  ',
      'f-arch2': '# Arch 2  ',
    },
  };

  let resolveCalls = 0;
  const listedIds = [];
  const baseFetch = makeMockProxyFetch(treeDef);
  const fetchImpl = async (url, init) => {
    if (String(url).startsWith('https://cdn.example.test/')) {
      const slug = String(url).split('/').pop();
      const map = { home: 'f-root', app: 'f-app', sib: 'f-sib', target: 'f-target', old1: 'f-arch1', old2: 'f-arch2' };
      return new Response(treeDef.contents[map[slug]], { status: 200 });
    }
    if (url === '/api/onedrive/resolve') resolveCalls++;
    if (url === '/api/onedrive/list') listedIds.push(JSON.parse(init.body).itemId);
    return baseFetch(url, init);
  };

  global.localStorage = makeFakeLocalStorage();
  // Seed freshly resolved metadata (should skip /api/onedrive/resolve!)
  od.setVaultState('v-od-fast', {
    shareUrl: 'https://1drv.ms/f/c/0123456789abcdef/FastVault?e=AbC123',
    folderKey: 'drive-001:root-folder-id',
    name: 'FastStart Vault',
    driveId: 'drive-001',
    itemId: 'root-folder-id',
    apiBase: 'https://my.microsoftpersonalcontent.com/_api/v2.0',
    shareToken: 'u!fake',
    badgerToken: 'cached-badger-tok-123456',
    resolvedAt: Date.now(),
    mode: 'spo-badger',
    files: {},
  });

  const store = makeFakeStore();
  const res = await od.syncVault(store, 'v-od-fast', {
    fastStart: true,
    targetNote: 'Nested/Sub/Target',
    fetchImpl,
  });

  assert.equal(resolveCalls, 0, 'expected cached meta to skip /api/onedrive/resolve');
  assert.equal(listedIds.includes('dir-archive'), false, 'Archive must NOT be listed during fastStart');
  assert.equal(listedIds.includes('dir-obs'), true);
  assert.equal(listedIds.includes('dir-notes'), true);
  assert.equal(listedIds.includes('dir-sub'), true);

  assert.equal(store.files.has('.obsidian/app.json'), true);
  assert.equal(store.files.has('Nested/Sub/Target.md'), true);
  assert.equal(store.files.has('Archive/Old1.md'), false);
  assert.equal(res.complete, false);
  assert.equal(res.pendingDirs.length, 1);
  assert.equal(res.pendingDirs[0].id, 'dir-archive');

  const bgRes = await od.continueBackgroundSync(store, 'v-od-fast', res.deferred, res.meta, {
    pendingDirs: res.pendingDirs,
    listedDirIds: res.listedDirIds,
    targetNote: 'Nested/Sub/Target',
    fetchImpl,
  });

  assert.equal(bgRes.complete, true);
  assert.equal(bgRes.failures.length, 0);
  assert.equal(listedIds.includes('dir-archive'), true);
  assert.equal(store.files.has('Archive/Old1.md'), true);
  assert.equal(store.files.has('Archive/Old2.md'), true);
  assert.equal(store.files.size, 6);
  assert.equal(od.getVaultState('v-od-fast').complete, true);
});

test('syncVault retries resolveShare automatically when cached metadata returns 401/404', async () => {
  let resolveCalls = 0;
  let failOnce = true;
  const baseFetch = makeMockProxyFetch({
    name: 'StaleMetaVault',
    folders: {
      'root-folder-id': [
        { id: 'f1', driveId: 'drive-001', name: 'Note.md', isFolder: false, size: 4, eTag: 'e1' },
      ],
    },
    contents: { 'f1': 'body' },
  });
  const fetchImpl = async (url, init) => {
    if (url === '/api/onedrive/resolve') resolveCalls++;
    if (url === '/api/onedrive/list' && failOnce) {
      failOnce = false;
      return new Response(JSON.stringify({ error: 'expired' }), { status: 401 });
    }
    return baseFetch(url, init);
  };

  global.localStorage = makeFakeLocalStorage();
  od.setVaultState('v-od-stale', {
    shareUrl: 'https://1drv.ms/f/c/0123456789abcdef/StaleMeta?e=AbC123',
    folderKey: 'drive-001:stale-id',
    driveId: 'drive-001',
    itemId: 'stale-id',
    apiBase: 'https://my.microsoftpersonalcontent.com/_api/v2.0',
    resolvedAt: Date.now(),
    files: {},
  });

  const store = makeFakeStore();
  const res = await od.syncVault(store, 'v-od-stale', { fastStart: true, fetchImpl });
  assert.equal(resolveCalls, 1);
  assert.equal(res.written, 1);
  assert.equal(new TextDecoder().decode(store.files.get('Note.md')), 'body');
});

test('setVaultState falls back to compact {r, s} format on QuotaExceededError and getVaultState hydrates it', () => {
  const map = new Map();
  let throwFirstSet = true;
  global.localStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      if (throwFirstSet) {
        throwFirstSet = false;
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      map.set(k, String(v));
    },
    removeItem: (k) => map.delete(k),
  };

  const ok = od.setVaultState('v-compact', {
    shareUrl: 'https://1drv.ms/f/c/0123456789abcdef/Compact?e=AbC123',
    files: {
      'A.md': { rev: 'etag-a', localSha1: 'sha-a' },
    },
  });
  assert.equal(ok, true);
  const rawSaved = JSON.parse(map.get('ow-onedrive:v-compact'));
  assert.deepEqual(rawSaved.files['A.md'], { r: 'etag-a', s: 'sha-a' });

  const hydrated = od.getVaultState('v-compact');
  assert.deepEqual(hydrated.files['A.md'], { rev: 'etag-a', localSha1: 'sha-a' });
});
