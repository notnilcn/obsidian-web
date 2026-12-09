'use strict';

const assert = require('assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const {
  isBinaryFile,
  shouldExcludeEntry,
  discoverBundledPlugins,
  buildBundledPlugins,
} = require('../../../scripts/build-bundled-plugins');

const {
  isBinaryFilename,
  arrayBufferToBase64,
  base64ToUint8Array,
  normalizeBundledManifestText,
  extractBundledRelFromResourceUrl,
  createBundledPluginsOverlay,
} = require('../bundled-plugins');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const REAL_BUNDLED_DIR = path.join(REPO_ROOT, 'src', 'bundled-plugins');

const EXPECTED_PLUGIN_IDS = [
  'advanced-canvas',
  'local-html-embed',
  'obsidian-custom-frames',
  'obsidian-web-layout',
  'office-suite',
  'sync-embeds',
  'vscode-editor',
];

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

// Builds a fake Capacitor-like backend with vault-relative paths (already stripped by fullPath).
function makeFakeVaultBackend(initialFiles, options) {
  const opts0 = options || {};
  const files = new Map();
  for (const [k, v] of Object.entries(initialFiles || {})) {
    files.set(k, typeof v === 'string' ? new TextEncoder().encode(v) : new Uint8Array(v));
  }
  const calls = [];

  function enoent(msg) {
    const e = new Error(msg);
    e.code = 'ENOENT';
    return e;
  }

  function hasDirPrefix(dirRel) {
    if (!dirRel) return true;
    const prefix = dirRel + '/';
    for (const k of files.keys()) {
      if (k.startsWith(prefix)) return true;
    }
    return false;
  }

  return {
    files,
    calls,
    async stat(rel) {
      calls.push({ op: 'stat', rel });
      if (files.has(rel)) {
        const bytes = files.get(rel);
        return { type: 'file', size: bytes.byteLength, mtime: 100, ctime: 100, uri: '' };
      }
      if (hasDirPrefix(rel)) {
        return { type: 'directory', size: 0, mtime: 100, ctime: 100, uri: '' };
      }
      throw enoent('stat: not found: ' + rel);
    },
    async readdir(rel) {
      calls.push({ op: 'readdir', rel });
      if (rel && !hasDirPrefix(rel)) {
        throw enoent('readdir: not found: ' + rel);
      }
      const prefix = rel ? rel + '/' : '';
      const seen = new Map();
      for (const [k, bytes] of files.entries()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (!rest) continue;
        const slash = rest.indexOf('/');
        if (slash === -1) {
          seen.set(rest, { name: rest, type: 'file', size: bytes.byteLength, mtime: 100, ctime: 100, uri: '' });
        } else {
          const dirName = rest.slice(0, slash);
          if (!seen.has(dirName)) {
            seen.set(dirName, { name: dirName, type: 'directory', size: 0, mtime: 100, ctime: 100, uri: '' });
          }
        }
      }
      return { files: Array.from(seen.values()) };
    },
    async readFile(rel, readOpts) {
      calls.push({ op: 'readFile', rel, encoding: readOpts && readOpts.encoding });
      if (!files.has(rel)) throw enoent('readFile: not found: ' + rel);
      const bytes = files.get(rel);
      if (readOpts && readOpts.encoding) {
        return { data: new TextDecoder('utf-8').decode(bytes) };
      }
      return { data: arrayBufferToBase64(bytes) };
    },
    async writeFile(rel, writeOpts) {
      calls.push({ op: 'writeFile', rel, encoding: writeOpts && writeOpts.encoding });
      if (opts0.readOnly) {
        const err = new Error('Permission denied (read-only)');
        err.code = 'EACCES';
        throw err;
      }
      const bytes = writeOpts && writeOpts.encoding
        ? new TextEncoder().encode(String(writeOpts.data))
        : base64ToUint8Array((writeOpts && writeOpts.data) || '');
      files.set(rel, bytes);
      return { uri: '' };
    },
    async mkdir(rel) {
      calls.push({ op: 'mkdir', rel });
      return {};
    },
  };
}

function makeFakeFetchForManifestAndFiles(manifest, fileByteMap) {
  const calls = [];
  return {
    calls,
    fetch: async function (url) {
      calls.push(url);
      if (url === '/bundled-plugins/manifest.json') {
        return { ok: true, json: async () => manifest };
      }
      const m = /^\/bundled-plugins\/([^/]+)\/(.+)$/.exec(url);
      if (m) {
        const id = decodeURIComponent(m[1]);
        const sub = m[2].split('/').map(decodeURIComponent).join('/');
        const key = id + '/' + sub;
        if (fileByteMap.has(key)) {
          const bytes = fileByteMap.get(key);
          return {
            ok: true,
            arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          };
        }
      }
      return { ok: false, status: 404 };
    },
  };
}

// ── Build script discovery & packaging tests ───────────────────────────────

test('discoverBundledPlugins finds all 6 real bundled plugins with zero data.json/.gitignore and accurate binary flags', () => {
  const plugins = discoverBundledPlugins(REAL_BUNDLED_DIR, {});
  assert.deepEqual(plugins.map((p) => p.id), EXPECTED_PLUGIN_IDS);

  for (const p of plugins) {
    assert.equal(p.enabled, true);
    const names = p.files.map((f) => f.name);
    assert.ok(names.includes('manifest.json'), `${p.id} includes manifest.json`);
    assert.ok(names.includes('main.js'), `${p.id} includes main.js`);
    assert.ok(!names.includes('data.json'), `${p.id} must not ship data.json`);
    assert.ok(!names.some((n) => n.split('/').some((seg) => seg.startsWith('.'))), `${p.id} must not ship dotfiles`);
  }

  const vscode = plugins.find((p) => p.id === 'vscode-editor');
  for (const wasmName of ['tree-sitter-c_sharp.wasm', 'tree-sitter-rust.wasm', 'web-tree-sitter.wasm']) {
    const entry = vscode.files.find((f) => f.name === wasmName);
    assert.ok(entry, `vscode-editor lists ${wasmName}`);
    assert.equal(entry.binary, true, `${wasmName} flagged binary`);
    assert.ok(entry.size > 0);
  }
  assert.equal(vscode.files.find((f) => f.name === 'main.js').binary, false);
});

test('buildBundledPlugins copies .wasm files bit-exact and obeys exclusions/overrides', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-bp-build-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const outReal = path.join(tmp, 'out-real');
  const manifest = buildBundledPlugins({
    srcDir: REAL_BUNDLED_DIR,
    outDir: outReal,
    config: { bundledPlugins: { enabled: true, overrides: { 'sync-embeds': { enabled: false } } } },
  });

  assert.equal(manifest.plugins.length, EXPECTED_PLUGIN_IDS.length);
  assert.equal(manifest.plugins.find((p) => p.id === 'sync-embeds').enabled, false);
  for (const wasmName of ['tree-sitter-c_sharp.wasm', 'tree-sitter-rust.wasm', 'web-tree-sitter.wasm']) {
    const srcWasm = path.join(REAL_BUNDLED_DIR, 'vscode-editor', wasmName);
    const outWasm = path.join(outReal, 'vscode-editor', wasmName);
    assert.equal(sha256(outWasm), sha256(srcWasm), `${wasmName} SHA-256 preserved`);
  }

  // Disabled globally via config
  const outDisabled = path.join(tmp, 'out-disabled');
  const manDisabled = buildBundledPlugins({
    srcDir: REAL_BUNDLED_DIR,
    outDir: outDisabled,
    config: { bundledPlugins: { enabled: false } },
  });
  assert.deepEqual(manDisabled.plugins, []);

  // Synthetic fixture testing exclusions, mismatched ID, nested subdir, and install:false override
  const synthSrc = path.join(tmp, 'synth-src');
  const validDir = path.join(synthSrc, 'alpha-plugin');
  fs.mkdirSync(path.join(validDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(validDir, 'manifest.json'), JSON.stringify({ id: 'alpha-plugin', version: '1.2.3' }));
  fs.writeFileSync(path.join(validDir, 'main.js'), 'module.exports = class {};');
  fs.writeFileSync(path.join(validDir, 'data.json'), '{"secret":"no"}');
  fs.writeFileSync(path.join(validDir, '.gitignore'), '*');
  const binSample = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0xff, 0xfe, 0x80]);
  fs.writeFileSync(path.join(validDir, 'assets', 'parser.wasm'), binSample);

  const skipDir = path.join(synthSrc, 'beta-plugin');
  fs.mkdirSync(skipDir, { recursive: true });
  fs.writeFileSync(path.join(skipDir, 'manifest.json'), JSON.stringify({ id: 'beta-plugin', version: '0.1.0' }));
  fs.writeFileSync(path.join(skipDir, 'main.js'), '// beta');

  const badDir = path.join(synthSrc, 'wrong-folder');
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(path.join(badDir, 'manifest.json'), JSON.stringify({ id: 'different-id', version: '0.1.0' }));
  fs.writeFileSync(path.join(badDir, 'main.js'), '// bad');

  const synthOut = path.join(tmp, 'synth-out');
  const synthMan = buildBundledPlugins({
    srcDir: synthSrc,
    outDir: synthOut,
    config: { bundledPlugins: { enabled: true, overrides: { 'beta-plugin': { install: false } } } },
  });
  assert.equal(synthMan.plugins.length, 1);
  assert.equal(synthMan.plugins[0].id, 'alpha-plugin');
  assert.deepEqual(synthMan.plugins[0].files.map((f) => f.name), ['assets/parser.wasm', 'main.js', 'manifest.json']);
  assert.equal(synthMan.plugins[0].files[0].binary, true);
  assert.equal(fs.existsSync(path.join(synthOut, 'alpha-plugin', 'data.json')), false);
  assert.equal(fs.existsSync(path.join(synthOut, 'alpha-plugin', '.gitignore')), false);
  assert.deepEqual(fs.readFileSync(path.join(synthOut, 'alpha-plugin', 'assets', 'parser.wasm')), binSample);
  assert.equal(isBinaryFile('foo.wasm'), true);
  assert.equal(isBinaryFile('foo.js'), false);
  assert.equal(shouldExcludeEntry('data.json'), true);
  assert.equal(shouldExcludeEntry('.gitignore'), true);
});

// ── Client overlay pure helper & virtual FS tests ──────────────────────────

test('pure helpers: isBinaryFilename, normalizeBundledManifestText, extractBundledRelFromResourceUrl', () => {
  assert.equal(isBinaryFilename('tree-sitter-c_sharp.wasm'), true);
  assert.equal(isBinaryFilename('no-extension'), true);
  assert.equal(isBinaryFilename('main.js'), false);
  assert.equal(isBinaryFilename('styles.css'), false);

  const normalized = normalizeBundledManifestText(JSON.stringify({ id: 'local-html-embed', isDesktopOnly: true }));
  assert.equal(JSON.parse(normalized).isDesktopOnly, false);

  const untouched = '{"id":"sync-embeds","isDesktopOnly":false}';
  assert.equal(normalizeBundledManifestText(untouched), untouched);

  assert.equal(
    extractBundledRelFromResourceUrl(
      'https://app.test/_owres/v1/v1/.obsidian/plugins/vscode-editor/tree-sitter-c_sharp.wasm',
      'https://app.test',
    ),
    '.obsidian/plugins/vscode-editor/tree-sitter-c_sharp.wasm',
  );
  assert.equal(
    extractBundledRelFromResourceUrl(
      '/_owres/v1/.obsidian/plugins/vscode-editor/web-tree-sitter.wasm',
      'https://app.test',
    ),
    '.obsidian/plugins/vscode-editor/web-tree-sitter.wasm',
  );
  assert.equal(
    extractBundledRelFromResourceUrl(
      '/api/fs/read?vault=v1&path=%2Fv1%2F.obsidian%2Fplugins%2Fvscode-editor%2Ftree-sitter-c_sharp.wasm',
      'https://app.test',
    ),
    '.obsidian/plugins/vscode-editor/tree-sitter-c_sharp.wasm',
  );
  assert.equal(
    extractBundledRelFromResourceUrl('https://evil.example/_owres/v1/.obsidian/plugins/vscode-editor/a.wasm', 'https://app.test'),
    null,
  );
});

test('overlay synthesizes .obsidian/plugins + community-plugins.json on fresh vault, handles binary .wasm + isDesktopOnly, and skips polluting disk writes', async () => {
  const invalidUtf8Wasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28]);
  const bigBinary = new Uint8Array(70000);
  for (let i = 0; i < bigBinary.length; i++) bigBinary[i] = (i * 31 + 7) & 0xff;

  const manifest = {
    plugins: [
      {
        id: 'local-html-embed',
        version: '0.0.1',
        enabled: true,
        files: [
          { name: 'manifest.json', size: 58, binary: false },
          { name: 'main.js', size: 15, binary: false },
        ],
      },
      {
        id: 'vscode-editor',
        version: '1.0.5',
        enabled: true,
        files: [
          { name: 'manifest.json', size: 42, binary: false },
          { name: 'main.js', size: 14, binary: false },
          { name: 'web-tree-sitter.wasm', size: invalidUtf8Wasm.length, binary: true },
          { name: 'tree-sitter-c_sharp.wasm', size: bigBinary.length, binary: true },
        ],
      },
    ],
  };

  const fileBytes = new Map([
    ['local-html-embed/manifest.json', new TextEncoder().encode(JSON.stringify({ id: 'local-html-embed', isDesktopOnly: true }))],
    ['local-html-embed/main.js', new TextEncoder().encode('// local-html')],
    ['vscode-editor/manifest.json', new TextEncoder().encode(JSON.stringify({ id: 'vscode-editor', isDesktopOnly: false }))],
    ['vscode-editor/main.js', new TextEncoder().encode('// vscode-ed')],
    ['vscode-editor/web-tree-sitter.wasm', invalidUtf8Wasm],
    ['vscode-editor/tree-sitter-c_sharp.wasm', bigBinary],
  ]);

  const fakeFetch = makeFakeFetchForManifestAndFiles(manifest, fileBytes);
  const storage = makeMemoryStorage();
  const overlay = createBundledPluginsOverlay({
    fetchImpl: fakeFetch.fetch,
    storage,
    origin: 'https://ow.test',
  });

  await overlay.loadManifest({ vaultId: 'vault1', config: { bundledPlugins: { enabled: true } } });
  const backend = makeFakeVaultBackend({ 'Notes/Hello.md': '# Hello' });

  // Empty vault has no .obsidian on disk yet, but overlay synthesizes it cleanly
  const obsStat = await overlay.stat('.obsidian', {}, () => backend.stat('.obsidian'));
  assert.equal(obsStat.type, 'directory');
  const obsDir = await overlay.readdir('.obsidian', {}, () => backend.readdir('.obsidian'));
  assert.ok(obsDir.files.some((f) => f.name === 'plugins' && f.type === 'directory'));
  assert.ok(obsDir.files.some((f) => f.name === 'community-plugins.json' && f.type === 'file'));

  const pluginsDir = await overlay.readdir('.obsidian/plugins', {}, () => backend.readdir('.obsidian/plugins'));
  assert.deepEqual(pluginsDir.files.map((f) => f.name).sort(), ['local-html-embed', 'vscode-editor']);

  // local-html-embed manifest normalizes isDesktopOnly: true -> false
  const localManifest = await overlay.readFile(
    '.obsidian/plugins/local-html-embed/manifest.json',
    { encoding: 'utf8' },
    () => backend.readFile('.obsidian/plugins/local-html-embed/manifest.json', { encoding: 'utf8' }),
  );
  assert.equal(JSON.parse(localManifest.data).isDesktopOnly, false);

  // Binary .wasm read returns exact chunked base64 with zero UTF-8 corruption
  const wasmRead = await overlay.readFile(
    '.obsidian/plugins/vscode-editor/web-tree-sitter.wasm',
    {},
    () => backend.readFile('.obsidian/plugins/vscode-editor/web-tree-sitter.wasm', {}),
  );
  assert.deepEqual(base64ToUint8Array(wasmRead.data), invalidUtf8Wasm);

  const bigWasmRead = await overlay.readFile(
    '.obsidian/plugins/vscode-editor/tree-sitter-c_sharp.wasm',
    {},
    () => backend.readFile('.obsidian/plugins/vscode-editor/tree-sitter-c_sharp.wasm', {}),
  );
  assert.deepEqual(base64ToUint8Array(bigWasmRead.data), bigBinary);

  // community-plugins.json read merges bundled plugins
  const cpRead = await overlay.readFile(
    '.obsidian/community-plugins.json',
    { encoding: 'utf8' },
    () => backend.readFile('.obsidian/community-plugins.json', { encoding: 'utf8' }),
  );
  assert.deepEqual(JSON.parse(cpRead.data), ['local-html-embed', 'vscode-editor']);

  // Obsidian writes community-plugins.json back unchanged -> ZERO disk writes (zero vault pollution)
  await overlay.writeFile(
    '.obsidian/community-plugins.json',
    { data: JSON.stringify(['local-html-embed', 'vscode-editor']), encoding: 'utf8' },
    (o) => backend.writeFile('.obsidian/community-plugins.json', o),
  );
  assert.equal(backend.files.has('.obsidian/community-plugins.json'), false);
  assert.equal(backend.calls.filter((c) => c.op === 'writeFile').length, 0);

  // Per-vault data.json passes straight through to vault storage
  await overlay.writeFile(
    '.obsidian/plugins/vscode-editor/data.json',
    { data: '{"fontSize":16}', encoding: 'utf8' },
    (o) => backend.writeFile('.obsidian/plugins/vscode-editor/data.json', o),
  );
  assert.equal(
    new TextDecoder().decode(backend.files.get('.obsidian/plugins/vscode-editor/data.json')),
    '{"fontSize":16}',
  );
});

test('overlay preserves existing vault plugins, normalizes vault-local manifest overrides, and handles read-only community-plugins toggle', async () => {
  const manifest = {
    plugins: [
      {
        id: 'local-html-embed',
        version: '0.0.1',
        enabled: true,
        files: [
          { name: 'manifest.json', size: 60, binary: false },
          { name: 'main.js', size: 15, binary: false },
        ],
      },
      {
        id: 'sync-embeds',
        version: '2.0.3',
        enabled: true,
        files: [
          { name: 'manifest.json', size: 40, binary: false },
          { name: 'main.js', size: 15, binary: false },
        ],
      },
    ],
  };

  const fileBytes = new Map([
    ['local-html-embed/manifest.json', new TextEncoder().encode(JSON.stringify({ id: 'local-html-embed', isDesktopOnly: true }))],
    ['local-html-embed/main.js', new TextEncoder().encode('// bundled local-html')],
    ['sync-embeds/manifest.json', new TextEncoder().encode(JSON.stringify({ id: 'sync-embeds', isDesktopOnly: false }))],
    ['sync-embeds/main.js', new TextEncoder().encode('// bundled sync')],
  ]);

  const fakeFetch = makeFakeFetchForManifestAndFiles(manifest, fileBytes);
  const storage = makeMemoryStorage();
  const overlay = createBundledPluginsOverlay({
    fetchImpl: fakeFetch.fetch,
    storage,
  });
  await overlay.loadManifest({ vaultId: 'folder1' });

  const backend = makeFakeVaultBackend({
    '.obsidian/community-plugins.json': JSON.stringify(['custom-user-plugin']),
    '.obsidian/plugins/custom-user-plugin/manifest.json': '{"id":"custom-user-plugin"}',
    '.obsidian/plugins/local-html-embed/manifest.json': JSON.stringify({ id: 'local-html-embed', isDesktopOnly: true }),
    '.obsidian/plugins/local-html-embed/main.js': '// vault override main.js',
  });

  const dirs = await overlay.readdir('.obsidian/plugins', {}, () => backend.readdir('.obsidian/plugins'));
  assert.deepEqual(dirs.files.map((f) => f.name).sort(), ['custom-user-plugin', 'local-html-embed', 'sync-embeds']);

  // Vault override main.js wins over bundled copy, while vault override manifest.json still gets isDesktopOnly:false
  const mainRead = await overlay.readFile(
    '.obsidian/plugins/local-html-embed/main.js',
    { encoding: 'utf8' },
    () => backend.readFile('.obsidian/plugins/local-html-embed/main.js', { encoding: 'utf8' }),
  );
  assert.equal(mainRead.data, '// vault override main.js');

  const manRead = await overlay.readFile(
    '.obsidian/plugins/local-html-embed/manifest.json',
    { encoding: 'utf8' },
    () => backend.readFile('.obsidian/plugins/local-html-embed/manifest.json', { encoding: 'utf8' }),
  );
  assert.equal(JSON.parse(manRead.data).isDesktopOnly, false);

  const cpRead = await overlay.readFile(
    '.obsidian/community-plugins.json',
    { encoding: 'utf8' },
    () => backend.readFile('.obsidian/community-plugins.json', { encoding: 'utf8' }),
  );
  assert.deepEqual(JSON.parse(cpRead.data), ['custom-user-plugin', 'local-html-embed', 'sync-embeds']);

  // User adds another non-bundled plugin AND disables sync-embeds -> only non-bundled IDs written to disk; sync-embeds disabled per-vault
  await overlay.writeFile(
    '.obsidian/community-plugins.json',
    { data: JSON.stringify(['custom-user-plugin', 'another-user-plugin', 'local-html-embed']), encoding: 'utf8' },
    (o) => backend.writeFile('.obsidian/community-plugins.json', o),
  );
  assert.deepEqual(
    JSON.parse(new TextDecoder().decode(backend.files.get('.obsidian/community-plugins.json'))),
    ['custom-user-plugin', 'another-user-plugin'],
  );
  assert.deepEqual(overlay.getAutoEnabledIds('folder1'), ['local-html-embed']);

  // Read-only vault should not crash when Obsidian persists unchanged community-plugins.json
  const roBackend = makeFakeVaultBackend({}, { readOnly: true });
  const roOverlay = createBundledPluginsOverlay({ fetchImpl: fakeFetch.fetch, storage: makeMemoryStorage() });
  await roOverlay.loadManifest({ vaultId: 'ro-vault' });
  await assert.doesNotReject(
    roOverlay.writeFile(
      '.obsidian/community-plugins.json',
      { data: JSON.stringify(['local-html-embed', 'sync-embeds']), encoding: 'utf8' },
      (o) => roBackend.writeFile('.obsidian/community-plugins.json', o),
    ),
  );
});

test('installResourceFetchFallback handles >=5MiB /_owres/ wasm fetch without SW and passes unrelated URLs through', async () => {
  const csharpBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0xaa, 0xbb, 0xcc, 0xdd]);
  const manifest = {
    plugins: [{
      id: 'vscode-editor',
      version: '1.0.5',
      enabled: true,
      files: [{ name: 'tree-sitter-c_sharp.wasm', size: 5350581, binary: true }],
    }],
  };

  const fetchedUrls = [];
  const fakeGlobal = {
    async fetch(url) {
      fetchedUrls.push(String(url));
      if (url === '/bundled-plugins/manifest.json') {
        return { ok: true, json: async () => manifest };
      }
      if (url === '/bundled-plugins/vscode-editor/tree-sitter-c_sharp.wasm') {
        return {
          ok: true,
          arrayBuffer: async () => csharpBytes.buffer.slice(0),
        };
      }
      if (url === '/other-asset.txt') {
        return { ok: true, text: async () => 'hello' };
      }
      return { ok: false, status: 404 };
    },
  };

  const overlay = createBundledPluginsOverlay({
    origin: 'https://ow.test',
    storage: makeMemoryStorage(),
  });
  overlay.installResourceFetchFallback(fakeGlobal);
  await overlay.loadManifest({ vaultId: 'v1' });

  const wasmRes = await fakeGlobal.fetch(
    'https://ow.test/_owres/v1/v1/.obsidian/plugins/vscode-editor/tree-sitter-c_sharp.wasm',
  );
  assert.equal(wasmRes.ok, true);
  assert.deepEqual(new Uint8Array(await wasmRes.arrayBuffer()), csharpBytes);
  assert.ok(fetchedUrls.includes('/bundled-plugins/vscode-editor/tree-sitter-c_sharp.wasm'));

  const otherRes = await fakeGlobal.fetch('/other-asset.txt');
  assert.equal(await otherRes.text(), 'hello');
});

test('installPluginManagerHook & ensureBundledPluginsEnabled bypass Restricted Mode, clear isDesktopOnly, and protect bundled plugins on setEnable(false)', async () => {
  const manifest = {
    plugins: [
      { id: 'local-html-embed', version: '0.0.1', enabled: true, files: ['manifest.json', 'main.js'] },
      { id: 'vscode-editor', version: '1.0.5', enabled: true, files: ['manifest.json', 'main.js'] },
    ],
  };
  const fakeFetch = makeFakeFetchForManifestAndFiles(manifest, new Map());
  const overlay = createBundledPluginsOverlay({
    fetchImpl: fakeFetch.fetch,
    storage: makeMemoryStorage(),
  });
  await overlay.loadManifest({ vaultId: 'v1' });

  let restrictedModeOn = true;
  const loadedPlugins = {};
  const disabledCalls = [];

  const pm = {
    manifests: {
      'local-html-embed': { id: 'local-html-embed', isDesktopOnly: true },
      'vscode-editor': { id: 'vscode-editor', isDesktopOnly: false },
      'third-party-plugin': { id: 'third-party-plugin', isDesktopOnly: false },
    },
    plugins: loadedPlugins,
    enabledPlugins: new Set(['third-party-plugin']),
    isEnabled() {
      return !restrictedModeOn;
    },
    async loadPlugin(id) {
      if (!this.isEnabled()) return null;
      loadedPlugins[id] = { id };
      return loadedPlugins[id];
    },
    async enablePlugin(id) {
      if (!this.manifests[id]) return false;
      // Mirror Obsidian's !Platform.isDesktopApp && manifest.isDesktopOnly check
      if (this.manifests[id].isDesktopOnly) return false;
      const loaded = await this.loadPlugin(id);
      return !!loaded;
    },
    async disablePlugin(id) {
      disabledCalls.push(id);
      delete loadedPlugins[id];
    },
    async setEnable(enable) {
      restrictedModeOn = !enable;
      if (!enable) {
        for (const id of Object.keys(this.plugins)) {
          await this.disablePlugin(id);
        }
      }
    },
  };

  // Even while restrictedModeOn === true and local-html-embed has isDesktopOnly: true:
  await overlay.ensureBundledPluginsEnabled({ plugins: pm }, 'v1');
  assert.ok(loadedPlugins['local-html-embed'], 'local-html-embed loaded despite Restricted Mode & isDesktopOnly');
  assert.ok(loadedPlugins['vscode-editor'], 'vscode-editor loaded despite Restricted Mode');
  assert.equal(pm.manifests['local-html-embed'].isDesktopOnly, false);

  // Non-bundled plugin remains blocked under Restricted Mode
  const thirdPartyResult = await pm.enablePlugin('third-party-plugin');
  assert.equal(thirdPartyResult, false);
  assert.equal(loadedPlugins['third-party-plugin'], undefined);

  // Turning on Restricted Mode disables non-bundled plugins, keeps bundled plugins running
  loadedPlugins['third-party-plugin'] = { id: 'third-party-plugin' };
  await pm.setEnable(false);
  assert.deepEqual(disabledCalls, ['third-party-plugin']);
  assert.ok(loadedPlugins['local-html-embed']);
  assert.ok(loadedPlugins['vscode-editor']);
  assert.equal(loadedPlugins['third-party-plugin'], undefined);
});

test('vault-installed plugin isolation prevents bundled files from mixing/clashing, while data.json-only dirs still use bundled files', async () => {
  const manifest = {
    plugins: [
      {
        id: 'vscode-editor',
        version: '1.0.5',
        enabled: true,
        files: [
          { name: 'manifest.json', size: 40, binary: false },
          { name: 'main.js', size: 20, binary: false },
          { name: 'styles.css', size: 10, binary: false },
          { name: 'extra-bundled.wasm', size: 8, binary: true },
        ],
      },
      {
        id: 'office-suite',
        version: '1.4.1',
        enabled: true,
        files: [
          { name: 'manifest.json', size: 40, binary: false },
          { name: 'main.js', size: 20, binary: false },
        ],
      },
    ],
  };

  const fileBytes = new Map([
    ['vscode-editor/manifest.json', new TextEncoder().encode(JSON.stringify({ id: 'vscode-editor', version: '1.0.5' }))],
    ['vscode-editor/main.js', new TextEncoder().encode('// bundled vscode')],
    ['vscode-editor/styles.css', new TextEncoder().encode('/* bundled */')],
    ['vscode-editor/extra-bundled.wasm', new Uint8Array([0x00, 0x61, 0x73, 0x6d])],
    ['office-suite/manifest.json', new TextEncoder().encode(JSON.stringify({ id: 'office-suite', version: '1.4.1' }))],
    ['office-suite/main.js', new TextEncoder().encode('// bundled office')],
  ]);

  const fakeFetch = makeFakeFetchForManifestAndFiles(manifest, fileBytes);
  const overlay = createBundledPluginsOverlay({
    fetchImpl: fakeFetch.fetch,
    storage: makeMemoryStorage(),
  });
  await overlay.loadManifest({ vaultId: 'docs-vault' });

  // Vault already has vscode-editor installed (its own manifest.json + main.js, NO extra-bundled.wasm),
  // and only has data.json for office-suite (settings only, NOT installed in vault).
  const backend = makeFakeVaultBackend({
    '.obsidian/plugins/vscode-editor/manifest.json': JSON.stringify({ id: 'vscode-editor', version: '2.0.0-custom' }),
    '.obsidian/plugins/vscode-editor/main.js': '// vault vscode 2.0',
    '.obsidian/plugins/vscode-editor/data.json': '{"theme":"dark"}',
    '.obsidian/plugins/office-suite/data.json': '{"zoom":1}',
  });

  await overlay.readdir('.obsidian/plugins', {}, () => backend.readdir('.obsidian/plugins'));

  // 1. Vault-installed vscode-editor: readdir must NOT inject bundled styles.css or extra-bundled.wasm
  const vsDir = await overlay.readdir(
    '.obsidian/plugins/vscode-editor',
    {},
    () => backend.readdir('.obsidian/plugins/vscode-editor'),
  );
  assert.deepEqual(
    vsDir.files.map((f) => f.name).sort(),
    ['data.json', 'main.js', 'manifest.json'],
  );

  // stat/readFile for a file that exists only in the bundle must NOT fall back for a vault-installed plugin
  await assert.rejects(
    overlay.stat(
      '.obsidian/plugins/vscode-editor/extra-bundled.wasm',
      {},
      () => backend.stat('.obsidian/plugins/vscode-editor/extra-bundled.wasm'),
    ),
    (err) => err && err.code === 'ENOENT',
  );
  await assert.rejects(
    overlay.readFile(
      '.obsidian/plugins/vscode-editor/extra-bundled.wasm',
      {},
      () => backend.readFile('.obsidian/plugins/vscode-editor/extra-bundled.wasm', {}),
    ),
    (err) => err && err.code === 'ENOENT',
  );

  // 2. data.json-only office-suite: NOT vault-installed, so bundled manifest.json & main.js ARE overlaid
  const osDir = await overlay.readdir(
    '.obsidian/plugins/office-suite',
    {},
    () => backend.readdir('.obsidian/plugins/office-suite'),
  );
  assert.deepEqual(
    osDir.files.map((f) => f.name).sort(),
    ['data.json', 'main.js', 'manifest.json'],
  );
  const osMain = await overlay.readFile(
    '.obsidian/plugins/office-suite/main.js',
    { encoding: 'utf8' },
    () => backend.readFile('.obsidian/plugins/office-suite/main.js', { encoding: 'utf8' }),
  );
  assert.equal(osMain.data, '// bundled office');
});

test('installPluginManagerHook & ensureBundledPluginsEnabled deduplicate concurrent loadPlugin calls (no double-load clash)', async () => {
  const manifest = {
    plugins: [
      { id: 'vscode-editor', version: '1.0.5', enabled: true, files: ['manifest.json', 'main.js'] },
    ],
  };
  const fakeFetch = makeFakeFetchForManifestAndFiles(manifest, new Map());
  const overlay = createBundledPluginsOverlay({
    fetchImpl: fakeFetch.fetch,
    storage: makeMemoryStorage(),
  });
  await overlay.loadManifest({ vaultId: 'docs-vault' });

  let loadCount = 0;
  let releaseFirstLoad;
  const firstLoadGate = new Promise((r) => { releaseFirstLoad = r; });

  const pm = {
    manifests: {
      'vscode-editor': { id: 'vscode-editor', isDesktopOnly: false },
    },
    plugins: {},
    enabledPlugins: new Set(['vscode-editor']),
    isEnabled() { return true; },
    async loadPlugin(id) {
      loadCount++;
      await firstLoadGate;
      this.plugins[id] = { id, instance: loadCount };
      return this.plugins[id];
    },
    async enablePlugin(id) {
      const loaded = await this.loadPlugin(id);
      return !!loaded;
    },
  };

  overlay.installPluginManagerHook(pm);

  // Simulate Obsidian's own startup starting loadPlugin('vscode-editor') (slow async read)
  const p1 = pm.loadPlugin('vscode-editor');
  // While p1 is still in flight, ensureBundledPluginsEnabled AND a second enablePlugin fire
  const p2 = overlay.ensureBundledPluginsEnabled({ plugins: pm }, 'docs-vault');
  const p3 = pm.enablePlugin('vscode-editor');

  releaseFirstLoad();
  await Promise.all([p1, p2, p3]);

  assert.equal(loadCount, 1, 'plugin must only be instantiated once even under concurrent startup + ensureBundledPluginsEnabled');
  assert.equal(pm.plugins['vscode-editor'].instance, 1);
});
