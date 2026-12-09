'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { makeStore, shouldSkipWalkDir, isSkippedChangePath } = require('../storage/opfs-store');

function makeFakeFileHandle(name, content, mtime = 1000) {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  let getFileCalls = 0;
  return {
    kind: 'file',
    name,
    get getFileCalls() { return getFileCalls; },
    async getFile() {
      getFileCalls++;
      return {
        size: bytes.byteLength,
        lastModified: mtime,
        async text() { return new TextDecoder('utf-8').decode(bytes); },
        async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
      };
    },
  };
}

function makeFakeDirHandle(name, map) {
  let entriesCalls = 0;
  return {
    kind: 'directory',
    name,
    _map: map,
    get entriesCalls() { return entriesCalls; },
    async *entries() {
      entriesCalls++;
      for (const [k, v] of map.entries()) {
        yield [k, v];
      }
    },
    async getDirectoryHandle(child) {
      const h = map.get(child);
      if (!h || h.kind !== 'directory') throw Object.assign(new Error('NotFoundError'), { name: 'NotFoundError' });
      return h;
    },
    async getFileHandle(child) {
      const h = map.get(child);
      if (!h || h.kind !== 'file') throw Object.assign(new Error('NotFoundError'), { name: 'NotFoundError' });
      return h;
    },
    async removeEntry(child) {
      if (!map.has(child)) throw Object.assign(new Error('NotFoundError'), { name: 'NotFoundError' });
      map.delete(child);
    },
  };
}

test('shouldSkipWalkDir and isSkippedChangePath skip dot-directories everywhere except root .obsidian', () => {
  assert.equal(shouldSkipWalkDir('.obsidian', ''), false);
  assert.equal(shouldSkipWalkDir('.git', ''), true);
  assert.equal(shouldSkipWalkDir('.opencode', ''), true);
  assert.equal(shouldSkipWalkDir('.file-snapshot', 'a/b'), true);
  assert.equal(shouldSkipWalkDir('.obsidian', 'nested-project'), true);
  assert.equal(shouldSkipWalkDir('Planning', ''), false);

  assert.equal(isSkippedChangePath('.obsidian/app.json'), false);
  assert.equal(isSkippedChangePath('.git/HEAD'), true);
  assert.equal(isSkippedChangePath('a/b/.file-snapshot/x.txt'), true);
  assert.equal(isSkippedChangePath('Notes/hello.md'), false);
});

test('watchAndStatAll walks concurrently, skips hidden dot-dirs, caches handles, and prewarmWatchAndStatAll avoids double walk', async () => {
  const helloHandle = makeFakeFileHandle('hello.md', '# Hello', 2000);
  const obsidianAppHandle = makeFakeFileHandle('app.json', '{}', 1500);
  const gitHeadHandle = makeFakeFileHandle('HEAD', 'ref: main', 1000);
  const snapFileHandle = makeFakeFileHandle('snap.bin', '1234', 1000);

  const root = makeFakeDirHandle('vault', new Map([
    ['.git', makeFakeDirHandle('.git', new Map([['HEAD', gitHeadHandle]]))],
    ['.obsidian', makeFakeDirHandle('.obsidian', new Map([['app.json', obsidianAppHandle]]))],
    ['Notes', makeFakeDirHandle('Notes', new Map([
      ['hello.md', helloHandle],
      ['.file-snapshot', makeFakeDirHandle('.file-snapshot', new Map([['snap.bin', snapFileHandle]]))],
    ]))],
  ]));

  const store = makeStore('test-vault', {
    getRoot: async () => root,
    isFolder: true,
  });

  // Prewarm starts the walk early; watchAndStatAll consumes the same promise once
  const prewarmP = store.prewarmWatchAndStatAll();
  const res = await store.watchAndStatAll();
  assert.equal(await prewarmP, res);
  assert.equal(root.entriesCalls, 1, 'prewarm + watchAndStatAll should walk root only once');

  const names = res.children.map((c) => c.name).sort();
  assert.deepEqual(names, ['.obsidian', '.obsidian/app.json', 'Notes', 'Notes/hello.md']);
  assert.equal(gitHeadHandle.getFileCalls, 0, '.git should never be walked');
  assert.equal(snapFileHandle.getFileCalls, 0, 'nested .file-snapshot should never be walked');

  // addListener('change', ...) must NOT trigger a second snapshotTree walk because rescanBaseline was seeded
  await store.addListener('change', () => {});
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(root.entriesCalls, 1, 'addListener should reuse watchAndStatAll baseline without re-walking');

  // readFile hits fileCache; deleteFile invalidates fileCache
  const r1 = await store.readFile({ path: 'Notes/hello.md', encoding: 'utf8' });
  assert.equal(r1.data, '# Hello');
  await store.deleteFile({ path: 'Notes/hello.md' });
  await assert.rejects(
    store.readFile({ path: 'Notes/hello.md', encoding: 'utf8' }),
    (err) => err && err.code === 'ENOENT',
  );
});
