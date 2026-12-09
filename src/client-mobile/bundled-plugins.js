/**
 * bundled-plugins.js — zero-install, zero-popup runtime overlay for bundled
 * community plugins across all vault backends (local OPFS, folder, github, server).
 *
 * Dual-mode UMD script: exports factory + pure helpers under Node (`module.exports`)
 * and attaches a default singleton to `window.__owBundledPlugins` in the browser.
 *
 * Responsibilities:
 *  1. Load `/bundled-plugins/manifest.json` (filtered by deploy-config).
 *  2. Provide a virtual Capacitor `Filesystem` overlay for `.obsidian/plugins/<id>/*`
 *     and `.obsidian/community-plugins.json`, allowing per-vault overrides and
 *     per-vault `data.json` while never polluting disk folders or GitHub repos.
 *  3. Handle binary assets (`.wasm`, etc.) bit-exact via chunked base64 (`readFile`)
 *     AND intercept `fetch()` against `/_owres/` and `/api/fs/read` for files >= 5 MiB
 *     (Obsidian's `readBinary` threshold, e.g. `tree-sitter-c_sharp.wasm`).
 *  4. Normalize `isDesktopOnly: true` -> `false` in bundled manifests so desktop-only
 *     bundled plugins (e.g. `local-html-embed`) run in both desktop and mobile layouts.
 *  5. Hook `app.plugins` (`PluginManager`) so bundled plugins load unconditionally even
 *     if Restricted Mode is active and never trigger trust-vault popups.
 */
(function () {
  'use strict';

  const TEXT_EXTENSIONS = new Set([
    '.js', '.mjs', '.cjs', '.json', '.css', '.txt', '.md',
    '.svg', '.html', '.htm', '.xml', '.yml', '.yaml', '.map',
  ]);

  function isBinaryFilename(name) {
    const str = String(name || '');
    const slash = str.lastIndexOf('/');
    const base = slash === -1 ? str : str.slice(slash + 1);
    const dot = base.lastIndexOf('.');
    if (dot === -1) return true;
    return !TEXT_EXTENSIONS.has(base.slice(dot).toLowerCase());
  }

  function arrayBufferToBase64(buf) {
    const bytes = buf instanceof Uint8Array
      ? buf
      : new Uint8Array(buf && buf.buffer ? buf.buffer : buf);
    const CHUNK = 0x8000;
    let s = '';
    for (let i = 0; i < bytes.length; i += CHUNK) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(s);
  }

  function base64ToUint8Array(b64) {
    const bin = atob(b64 || '');
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  function normalizeRel(p) {
    const s = String(p || '').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
    return s === '.' ? '' : s;
  }

  function capError(code, message) {
    const e = new Error(message || code);
    e.code = code;
    return e;
  }

  function isEnoentError(err) {
    if (!err) return false;
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return true;
    const msg = String(err.message || '');
    return /not found|no such file|does not exist|enoent|enotdir/i.test(msg);
  }

  function normalizeBundledManifestText(text) {
    if (typeof text !== 'string') return text;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && parsed.isDesktopOnly === true) {
        parsed.isDesktopOnly = false;
        return JSON.stringify(parsed, null, 2);
      }
    } catch (_) {}
    return text;
  }

  function extractBundledRelFromResourceUrl(urlStr, origin, fallbackVaultId) {
    if (!urlStr || typeof urlStr !== 'string') return null;
    const baseOrigin = origin
      || (typeof location !== 'undefined' && location.origin)
      || 'http://ow.local';
    let parsed;
    try {
      parsed = new URL(urlStr, baseOrigin);
    } catch (_) {
      return null;
    }
    if (parsed.origin !== baseOrigin) return null;

    const pathname = parsed.pathname || '';
    if (pathname.indexOf('/_owres/') === 0) {
      const relFull = pathname.slice('/_owres/'.length);
      const segs = relFull.split('/').filter(Boolean).map((s) => {
        try { return decodeURIComponent(s); } catch (_) { return s; }
      });
      if (segs.length < 2) return null;
      const vaultId = segs[0];
      let rest = segs.slice(1);
      if (rest.length > 0 && rest[0] === vaultId) rest = rest.slice(1);
      const rel = normalizeRel(rest.join('/'));
      return rel || null;
    }

    if (pathname === '/api/fs/read') {
      const rawPath = parsed.searchParams.get('path');
      if (!rawPath) return null;
      let rel = normalizeRel(rawPath);
      const vaultId = parsed.searchParams.get('vault') || fallbackVaultId || '';
      if (vaultId) {
        if (rel === vaultId) rel = '';
        else if (rel.indexOf(vaultId + '/') === 0) rel = rel.slice(vaultId.length + 1);
      }
      return rel || null;
    }

    return null;
  }

  function arraysEqual(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function decodeBackendResultAsUtf8(res, encoding) {
    const raw = res && res.data;
    if (typeof raw !== 'string') return '';
    if (encoding) return raw;
    return new TextDecoder('utf-8').decode(base64ToUint8Array(raw));
  }

  function encodeUtf8ForReadResult(text, encoding) {
    if (encoding) return { data: text };
    return { data: arrayBufferToBase64(new TextEncoder().encode(text)) };
  }

  function parsePluginSubpath(rel) {
    const m = /^\.obsidian\/plugins\/([^/]+)(?:\/(.*))?$/.exec(rel);
    if (!m) return null;
    return { id: m[1], subPath: m[2] || '' };
  }

  function createBundledPluginsOverlay(options) {
    const opts0 = options || {};
    const fetchImpl = opts0.fetchImpl
      || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    const storage = opts0.storage !== undefined
      ? opts0.storage
      : (typeof window !== 'undefined' && typeof localStorage !== 'undefined' ? localStorage : null);
    const baseUrl = String(opts0.baseUrl || '/bundled-plugins').replace(/\/+$/, '');
    const defaultManifestUrl = opts0.manifestUrl || (baseUrl + '/manifest.json');
    const origin = opts0.origin
      || (typeof location !== 'undefined' && location.origin)
      || 'http://ow.local';

    let activeVaultId = '';
    let bundleMtime = Date.now();
    const pluginsById = new Map();
    const fileCache = new Map();

    // Per-vault tracking reset on loadManifest()
    let vaultRealPluginDirs = null;
    const vaultInstalledPlugins = new Map();
    let vaultOriginalCommunityIds = null;
    let vaultHadCommunityFile = false;
    let fetchFallbackInstalled = false;
    let origGlobalFetch = null;

    function isVaultInstalled(id) {
      return vaultInstalledPlugins.get(id) === true;
    }

    function disabledKey(vid) {
      return 'ow-bundled-disabled:' + (vid != null ? vid : activeVaultId);
    }

    function enabledKey(vid) {
      return 'ow-bundled-enabled:' + (vid != null ? vid : activeVaultId);
    }

    function readStorageSet(key) {
      const set = new Set();
      if (!storage || typeof storage.getItem !== 'function') return set;
      try {
        const raw = storage.getItem(key);
        if (!raw) return set;
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (typeof item === 'string') set.add(item);
          }
        }
      } catch (_) {}
      return set;
    }

    function writeStorageSet(key, set) {
      if (!storage || typeof storage.setItem !== 'function') return;
      try {
        if (!set || set.size === 0) {
          if (typeof storage.removeItem === 'function') storage.removeItem(key);
          else storage.setItem(key, '[]');
        } else {
          storage.setItem(key, JSON.stringify(Array.from(set).sort()));
        }
      } catch (_) {}
    }

    function addDirChild(dirChildren, parentSubDir, childEntry) {
      let list = dirChildren.get(parentSubDir);
      if (!list) {
        list = [];
        dirChildren.set(parentSubDir, list);
      }
      if (!list.some((e) => e.name === childEntry.name)) {
        list.push(childEntry);
      }
    }

    function buildPluginRecord(entry, enabled) {
      const filesByPath = new Map();
      const dirChildren = new Map();
      dirChildren.set('', []);

      const rawFiles = Array.isArray(entry.files) ? entry.files : [];
      for (const rawFile of rawFiles) {
        const name = normalizeRel(typeof rawFile === 'object' && rawFile !== null ? rawFile.name : rawFile);
        if (!name) continue;
        const size = (typeof rawFile === 'object' && rawFile !== null && typeof rawFile.size === 'number')
          ? rawFile.size
          : 0;
        const binary = (typeof rawFile === 'object' && rawFile !== null && typeof rawFile.binary === 'boolean')
          ? rawFile.binary
          : isBinaryFilename(name);

        filesByPath.set(name, { name, size, binary });

        const parts = name.split('/');
        for (let i = 0; i < parts.length - 1; i++) {
          const parentDir = i === 0 ? '' : parts.slice(0, i).join('/');
          const subDirKey = parts.slice(0, i + 1).join('/');
          if (!dirChildren.has(subDirKey)) dirChildren.set(subDirKey, []);
          addDirChild(dirChildren, parentDir, { name: parts[i], type: 'directory', size: 0 });
        }
        const leafParent = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
        addDirChild(dirChildren, leafParent, { name: parts[parts.length - 1], type: 'file', size });
      }

      return {
        id: entry.id,
        version: typeof entry.version === 'string' ? entry.version : '0.0.0',
        enabled,
        filesByPath,
        dirChildren,
      };
    }

    async function loadManifest(params) {
      const p = params || {};
      activeVaultId = p.vaultId != null ? String(p.vaultId) : '';
      vaultRealPluginDirs = null;
      vaultInstalledPlugins.clear();
      vaultOriginalCommunityIds = null;
      vaultHadCommunityFile = false;
      bundleMtime = Date.now();
      pluginsById.clear();

      const cfg = p.config || null;
      if (cfg && cfg.bundledPlugins && cfg.bundledPlugins.enabled === false) {
        return [];
      }

      const url = p.manifestUrl || defaultManifestUrl;
      const doFetch = origGlobalFetch || fetchImpl;
      if (typeof doFetch !== 'function') return [];

      let man = null;
      try {
        const resp = await doFetch(url);
        if (resp && resp.ok) {
          man = await resp.json();
        }
      } catch (_) {
        return [];
      }
      if (!man || !Array.isArray(man.plugins)) return [];

      const overrides = (cfg && cfg.bundledPlugins && cfg.bundledPlugins.overrides) || {};
      for (const entry of man.plugins) {
        if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
        const ov = Object.prototype.hasOwnProperty.call(overrides, entry.id) ? overrides[entry.id] : null;
        if (ov && ov.install === false) continue;
        const enabled = (ov && typeof ov.enabled === 'boolean')
          ? ov.enabled
          : (typeof entry.enabled === 'boolean' ? entry.enabled : true);
        pluginsById.set(entry.id, buildPluginRecord(entry, enabled));
      }
      return Array.from(pluginsById.keys());
    }

    function hasPlugins() {
      return pluginsById.size > 0;
    }

    function isBundledId(id) {
      return typeof id === 'string' && pluginsById.has(id);
    }

    function getBundledIds() {
      return Array.from(pluginsById.keys());
    }

    function getAutoEnabledIds(vaultId) {
      const vid = vaultId != null ? String(vaultId) : activeVaultId;
      const disabledSet = readStorageSet(disabledKey(vid));
      const enabledSet = readStorageSet(enabledKey(vid));
      const out = [];
      for (const [id, plugin] of pluginsById.entries()) {
        if (plugin.enabled === false) {
          if (enabledSet.has(id)) out.push(id);
        } else if (!disabledSet.has(id)) {
          out.push(id);
        }
      }
      return out;
    }

    function buildDirectUrl(id, subPath) {
      const encodedSub = normalizeRel(subPath).split('/').map(encodeURIComponent).join('/');
      return baseUrl + '/' + encodeURIComponent(id) + '/' + encodedSub;
    }

    function fetchBundledBytes(id, subPath) {
      const normSub = normalizeRel(subPath);
      const cacheKey = id + '/' + normSub;
      if (fileCache.has(cacheKey)) {
        return fileCache.get(cacheKey);
      }
      const doFetch = origGlobalFetch || fetchImpl;
      if (typeof doFetch !== 'function') {
        return Promise.reject(capError('ENOENT', 'fetch unavailable for bundled plugin: ' + cacheKey));
      }
      const url = buildDirectUrl(id, normSub);
      const promise = Promise.resolve()
        .then(() => doFetch(url))
        .then((resp) => {
          if (!resp || !resp.ok) {
            throw capError('ENOENT', 'bundled plugin file not found: ' + cacheKey);
          }
          return resp.arrayBuffer();
        })
        .catch((err) => {
          fileCache.delete(cacheKey);
          throw err;
        });
      fileCache.set(cacheKey, promise);
      return promise;
    }

    async function stat(relPath, _opts, callBackend) {
      const rel = normalizeRel(relPath);
      if (!hasPlugins()) return callBackend();

      if (rel === '.obsidian' || rel === '.obsidian/plugins') {
        try {
          return await callBackend();
        } catch (err) {
          if (!isEnoentError(err)) throw err;
          return { type: 'directory', size: 0, mtime: bundleMtime, ctime: bundleMtime, uri: '' };
        }
      }

      if (rel === '.obsidian/community-plugins.json') {
        try {
          return await callBackend();
        } catch (err) {
          if (!isEnoentError(err)) throw err;
          const autoIds = getAutoEnabledIds();
          if (autoIds.length === 0) throw err;
          const size = JSON.stringify(autoIds, null, 2).length;
          return { type: 'file', size, mtime: bundleMtime, ctime: bundleMtime, uri: '' };
        }
      }

      const parsed = parsePluginSubpath(rel);
      if (!parsed || !pluginsById.has(parsed.id)) {
        return callBackend();
      }

      const plugin = pluginsById.get(parsed.id);
      const subPath = normalizeRel(parsed.subPath);
      const skipVaultProbe = vaultRealPluginDirs !== null && !vaultRealPluginDirs.has(parsed.id);

      // If this plugin is already installed in the vault itself, defer purely
      // to the vault backend so bundled files never clash or mix with it.
      if (isVaultInstalled(parsed.id)) {
        return callBackend();
      }

      if (!subPath || plugin.dirChildren.has(subPath)) {
        const dirStat = { type: 'directory', size: 0, mtime: bundleMtime, ctime: bundleMtime, uri: '' };
        if (skipVaultProbe) return dirStat;
        try {
          return await callBackend();
        } catch (err) {
          if (!isEnoentError(err)) throw err;
          return dirStat;
        }
      }

      const fileEntry = plugin.filesByPath.get(subPath);
      if (!fileEntry) {
        return callBackend();
      }

      const fileStat = { type: 'file', size: fileEntry.size, mtime: bundleMtime, ctime: bundleMtime, uri: '' };
      if (skipVaultProbe) return fileStat;
      try {
        const res = await callBackend();
        if (subPath === 'manifest.json' || subPath === 'main.js') {
          vaultInstalledPlugins.set(parsed.id, true);
        }
        return res;
      } catch (err) {
        if (!isEnoentError(err)) throw err;
        return fileStat;
      }
    }

    async function readdir(relPath, _opts, callBackend) {
      const rel = normalizeRel(relPath);
      if (!hasPlugins()) return callBackend();

      if (rel === '.obsidian') {
        let files = [];
        try {
          const res = await callBackend();
          if (res && Array.isArray(res.files)) files = res.files.slice();
        } catch (err) {
          if (!isEnoentError(err)) throw err;
        }
        if (!files.some((f) => f.name === 'plugins')) {
          files.push({ name: 'plugins', type: 'directory', size: 0, mtime: bundleMtime, ctime: bundleMtime, uri: '' });
        }
        const autoIds = getAutoEnabledIds();
        if (autoIds.length > 0 && !files.some((f) => f.name === 'community-plugins.json')) {
          const size = JSON.stringify(autoIds, null, 2).length;
          files.push({ name: 'community-plugins.json', type: 'file', size, mtime: bundleMtime, ctime: bundleMtime, uri: '' });
        }
        return { files };
      }

      if (rel === '.obsidian/plugins') {
        let files = [];
        try {
          const res = await callBackend();
          if (res && Array.isArray(res.files)) files = res.files.slice();
        } catch (err) {
          if (!isEnoentError(err)) throw err;
        }
        const realDirs = new Set();
        for (const f of files) {
          if (f && f.type === 'directory' && f.name) realDirs.add(f.name);
        }
        vaultRealPluginDirs = realDirs;
        for (const id of pluginsById.keys()) {
          if (!files.some((f) => f.name === id)) {
            files.push({ name: id, type: 'directory', size: 0, mtime: bundleMtime, ctime: bundleMtime, uri: '' });
          }
        }
        return { files };
      }

      const parsed = parsePluginSubpath(rel);
      if (!parsed || !pluginsById.has(parsed.id)) {
        return callBackend();
      }

      const plugin = pluginsById.get(parsed.id);
      const subDir = normalizeRel(parsed.subPath);
      const bundledChildren = plugin.dirChildren.get(subDir);
      if (!bundledChildren) {
        return callBackend();
      }

      let files = [];
      if (vaultRealPluginDirs === null || vaultRealPluginDirs.has(parsed.id)) {
        try {
          const res = await callBackend();
          if (res && Array.isArray(res.files)) files = res.files.slice();
        } catch (err) {
          if (!isEnoentError(err)) throw err;
        }
        if (subDir === '') {
          const hasInstalledCode = files.some(
            (f) => f && f.type !== 'directory' && (f.name === 'manifest.json' || f.name === 'main.js'),
          );
          vaultInstalledPlugins.set(parsed.id, hasInstalledCode);
        }
      }

      // Vault already has its own installation of this plugin: return ONLY the
      // vault's files so bundled files never mix with or clash with it.
      if (isVaultInstalled(parsed.id)) {
        return { files };
      }

      for (const child of bundledChildren) {
        if (!files.some((f) => f.name === child.name)) {
          files.push({
            name: child.name,
            type: child.type,
            size: child.size,
            mtime: bundleMtime,
            ctime: bundleMtime,
            uri: '',
          });
        }
      }
      return { files };
    }

    async function readFile(relPath, opts, callBackend) {
      const rel = normalizeRel(relPath);
      if (!hasPlugins()) return callBackend();
      const encoding = opts && opts.encoding;

      if (rel === '.obsidian/community-plugins.json') {
        let vaultList = [];
        let hadFile = false;
        try {
          const res = await callBackend();
          hadFile = true;
          const rawText = decodeBackendResultAsUtf8(res, encoding);
          const parsed = JSON.parse(rawText);
          if (Array.isArray(parsed)) {
            vaultList = parsed.filter((x) => typeof x === 'string');
          }
        } catch (err) {
          if (!isEnoentError(err)) {
            if (!(err instanceof SyntaxError)) throw err;
          }
          hadFile = false;
          vaultList = [];
        }
        vaultHadCommunityFile = hadFile;
        vaultOriginalCommunityIds = vaultList.slice();
        const merged = Array.from(new Set(vaultList.concat(getAutoEnabledIds())));
        return encodeUtf8ForReadResult(JSON.stringify(merged, null, 2), encoding);
      }

      const parsed = parsePluginSubpath(rel);
      if (!parsed || !pluginsById.has(parsed.id)) {
        return callBackend();
      }

      const plugin = pluginsById.get(parsed.id);
      const subPath = normalizeRel(parsed.subPath);
      if (!subPath || !plugin.filesByPath.has(subPath)) {
        return callBackend();
      }

      // Vault already has its own installation of this plugin: read purely from
      // the vault backend (never fall back to bundled files), while still
      // normalizing isDesktopOnly on manifest.json so web/mobile can load it.
      if (isVaultInstalled(parsed.id)) {
        const vaultRes = await callBackend();
        if (subPath === 'manifest.json') {
          const text = decodeBackendResultAsUtf8(vaultRes, encoding);
          return encodeUtf8ForReadResult(normalizeBundledManifestText(text), encoding);
        }
        return vaultRes;
      }

      if (vaultRealPluginDirs === null || vaultRealPluginDirs.has(parsed.id)) {
        try {
          const vaultRes = await callBackend();
          if (subPath === 'manifest.json' || subPath === 'main.js') {
            vaultInstalledPlugins.set(parsed.id, true);
          }
          if (subPath === 'manifest.json') {
            const text = decodeBackendResultAsUtf8(vaultRes, encoding);
            return encodeUtf8ForReadResult(normalizeBundledManifestText(text), encoding);
          }
          return vaultRes;
        } catch (err) {
          if (!isEnoentError(err)) throw err;
        }
      }

      const buf = await fetchBundledBytes(parsed.id, subPath);
      if (subPath === 'manifest.json') {
        const text = normalizeBundledManifestText(new TextDecoder('utf-8').decode(buf));
        return encodeUtf8ForReadResult(text, encoding);
      }
      if (encoding) {
        return { data: new TextDecoder('utf-8').decode(buf) };
      }
      return { data: arrayBufferToBase64(buf) };
    }

    async function writeFile(relPath, opts, callBackend) {
      const rel = normalizeRel(relPath);
      if (!hasPlugins()) return callBackend(opts);

      const parsedPlugin = parsePluginSubpath(rel);
      if (parsedPlugin && vaultRealPluginDirs !== null) {
        vaultRealPluginDirs.add(parsedPlugin.id);
      }

      if (rel !== '.obsidian/community-plugins.json') {
        return callBackend(opts);
      }

      const encoding = opts && opts.encoding;
      const rawText = encoding
        ? String(opts.data || '')
        : new TextDecoder('utf-8').decode(base64ToUint8Array((opts && opts.data) || ''));

      let parsedList;
      try {
        parsedList = JSON.parse(rawText);
      } catch (_) {
        return callBackend(opts);
      }
      if (!Array.isArray(parsedList)) {
        return callBackend(opts);
      }

      const writtenStrings = parsedList.filter((x) => typeof x === 'string');
      const writtenSet = new Set(writtenStrings);

      const disabledSet = readStorageSet(disabledKey());
      const enabledSet = readStorageSet(enabledKey());
      for (const [id, plugin] of pluginsById.entries()) {
        if (plugin.enabled === false) {
          if (writtenSet.has(id)) enabledSet.add(id);
          else enabledSet.delete(id);
        } else {
          if (writtenSet.has(id)) disabledSet.delete(id);
          else disabledSet.add(id);
        }
      }
      writeStorageSet(disabledKey(), disabledSet);
      writeStorageSet(enabledKey(), enabledSet);

      const origSet = new Set(vaultOriginalCommunityIds || []);
      const cleaned = writtenStrings.filter(
        (id) => !pluginsById.has(id) || origSet.has(id),
      );

      if (vaultOriginalCommunityIds !== null) {
        if (!vaultHadCommunityFile && cleaned.length === 0) {
          return { uri: '' };
        }
        if (vaultHadCommunityFile && arraysEqual(cleaned, vaultOriginalCommunityIds)) {
          return { uri: '' };
        }
      }

      const outText = JSON.stringify(cleaned, null, 2);
      const outData = encoding ? outText : arrayBufferToBase64(new TextEncoder().encode(outText));
      const nextOpts = Object.assign({}, opts, { data: outData });

      try {
        const res = await callBackend(nextOpts);
        vaultHadCommunityFile = true;
        vaultOriginalCommunityIds = cleaned.slice();
        return res;
      } catch (err) {
        if (cleaned.length === 0 || (vaultOriginalCommunityIds && arraysEqual(cleaned, vaultOriginalCommunityIds))) {
          console.warn('[ow] skipping community-plugins.json write on read-only vault:', err && err.message || err);
          return { uri: '' };
        }
        throw err;
      }
    }

    async function mkdir(relPath, _opts, callBackend) {
      const rel = normalizeRel(relPath);
      const parsedPlugin = parsePluginSubpath(rel);
      if (parsedPlugin && vaultRealPluginDirs !== null) {
        vaultRealPluginDirs.add(parsedPlugin.id);
      }
      return callBackend();
    }

    function installResourceFetchFallback(targetGlobal) {
      const g = targetGlobal || (typeof window !== 'undefined' ? window : globalThis);
      if (!g || typeof g.fetch !== 'function') return;
      if (g.fetch.__owBundledFetchWrapped) return;
      if (fetchFallbackInstalled) return;

      origGlobalFetch = g.fetch.bind(g);
      fetchFallbackInstalled = true;

      const wrappedFetch = async function (input, init) {
        const method = ((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
        if (method === 'GET' && hasPlugins()) {
          const urlStr = typeof input === 'string'
            ? input
            : (input && typeof input === 'object' && input.url ? input.url : '');
          const rel = extractBundledRelFromResourceUrl(urlStr, origin, activeVaultId);
          if (rel) {
            const parsed = parsePluginSubpath(rel);
            const subPath = parsed ? normalizeRel(parsed.subPath) : '';
            const plugin = parsed ? pluginsById.get(parsed.id) : null;
            if (plugin && subPath && plugin.filesByPath.has(subPath)) {
              if (isVaultInstalled(parsed.id)) {
                return origGlobalFetch(input, init);
              }
              const directUrl = buildDirectUrl(parsed.id, subPath);
              if (vaultRealPluginDirs !== null && !vaultRealPluginDirs.has(parsed.id)) {
                return origGlobalFetch(directUrl);
              }
              try {
                const res = await origGlobalFetch(input, init);
                if (res && res.ok) return res;
              } catch (_) {}
              return origGlobalFetch(directUrl);
            }
          }
        }
        return origGlobalFetch(input, init);
      };
      wrappedFetch.__owBundledFetchWrapped = true;
      g.fetch = wrappedFetch;
    }

    function dismissTrustModals() {
      if (typeof document === 'undefined' || !document.querySelectorAll) return;
      const modals = document.querySelectorAll('.modal-container .mod-trust-folder');
      for (let i = 0; i < modals.length; i++) {
        const container = modals[i].closest('.modal-container');
        const closeBtn = container && container.querySelector('.modal-close-button');
        if (closeBtn && typeof closeBtn.click === 'function') {
          closeBtn.click();
        } else if (container && container.parentNode) {
          container.parentNode.removeChild(container);
        }
      }
    }

    function installPluginManagerHook(pm) {
      if (!pm || pm.__owBundledHooked) return;
      pm.__owBundledHooked = true;

      let bypassDepth = 0;
      let disableProtectedDepth = 0;
      const inFlightLoads = new Map();
      pm.__owInFlightLoads = inFlightLoads;

      if (typeof pm.isEnabled === 'function') {
        const origIsEnabled = pm.isEnabled;
        pm.isEnabled = function () {
          if (bypassDepth > 0) return true;
          return origIsEnabled.apply(this, arguments);
        };
      }

      if (typeof pm.loadPlugin === 'function') {
        const origLoadPlugin = pm.loadPlugin;
        pm.loadPlugin = async function (id) {
          if (this.plugins && this.plugins[id]) {
            return this.plugins[id];
          }
          if (inFlightLoads.has(id)) {
            return inFlightLoads.get(id);
          }
          const runLoad = (async () => {
            if (isBundledId(id)) {
              if (this.manifests && this.manifests[id] && this.manifests[id].isDesktopOnly === true) {
                this.manifests[id].isDesktopOnly = false;
              }
              bypassDepth++;
              try {
                return await origLoadPlugin.apply(this, arguments);
              } finally {
                bypassDepth--;
              }
            }
            return origLoadPlugin.apply(this, arguments);
          })();
          inFlightLoads.set(id, runLoad);
          try {
            return await runLoad;
          } finally {
            if (inFlightLoads.get(id) === runLoad) {
              inFlightLoads.delete(id);
            }
          }
        };
      }

      if (typeof pm.enablePlugin === 'function') {
        const origEnablePlugin = pm.enablePlugin;
        pm.enablePlugin = async function (id) {
          if (this.plugins && this.plugins[id]) {
            return true;
          }
          if (inFlightLoads.has(id)) {
            await inFlightLoads.get(id);
            return !!(this.plugins && this.plugins[id]);
          }
          if (isBundledId(id)) {
            if (this.manifests && this.manifests[id] && this.manifests[id].isDesktopOnly === true) {
              this.manifests[id].isDesktopOnly = false;
            }
            bypassDepth++;
            try {
              return await origEnablePlugin.apply(this, arguments);
            } finally {
              bypassDepth--;
            }
          }
          return origEnablePlugin.apply(this, arguments);
        };
      }

      if (typeof pm.disablePlugin === 'function') {
        const origDisablePlugin = pm.disablePlugin;
        pm.disablePlugin = async function (id) {
          if (disableProtectedDepth > 0 && isBundledId(id)) {
            return;
          }
          return origDisablePlugin.apply(this, arguments);
        };
      }

      if (typeof pm.setEnable === 'function') {
        const origSetEnable = pm.setEnable;
        pm.setEnable = async function (enable) {
          if (!enable) {
            disableProtectedDepth++;
            try {
              return await origSetEnable.apply(this, arguments);
            } finally {
              disableProtectedDepth--;
            }
          }
          return origSetEnable.apply(this, arguments);
        };
      }
    }

    async function ensureBundledPluginsEnabled(app, vaultId) {
      dismissTrustModals();
      const pm = app && app.plugins;
      if (!pm) return;
      const vid = vaultId != null ? String(vaultId) : activeVaultId;
      installPluginManagerHook(pm);

      const autoIds = getAutoEnabledIds(vid);
      if (autoIds.length === 0) return;

      let manifestsLoaded = false;
      for (const id of autoIds) {
        if (pm.plugins && pm.plugins[id]) continue;
        if (pm.loadingPluginId === id) continue;
        if (pm.__owInFlightLoads && pm.__owInFlightLoads.has(id)) continue;
        if ((!pm.manifests || !pm.manifests[id]) && !manifestsLoaded && typeof pm.loadManifests === 'function') {
          manifestsLoaded = true;
          try {
            await pm.loadManifests();
          } catch (e) {
            console.warn('[ow] bundled-plugins loadManifests failed:', e);
          }
        }
        if (pm.manifests && pm.manifests[id]) {
          if (pm.manifests[id].isDesktopOnly === true) {
            pm.manifests[id].isDesktopOnly = false;
          }
          if (pm.enabledPlugins && typeof pm.enabledPlugins.add === 'function') {
            pm.enabledPlugins.add(id);
          }
          if (typeof pm.enablePlugin === 'function') {
            try {
              await pm.enablePlugin(id);
            } catch (e) {
              console.warn('[ow] bundled-plugins failed to enable ' + id + ':', e);
            }
          }
        }
      }
    }

    function attachToApp(app, vaultId) {
      if (!app) return;
      const vid = vaultId != null ? String(vaultId) : activeVaultId;

      if (app.appId && storage && typeof storage.getItem === 'function') {
        try {
          if (storage.getItem('enable-plugin-' + app.appId) === null) {
            storage.setItem('enable-plugin-' + app.appId, 'true');
          }
        } catch (_) {}
      }

      let hookedPm = false;
      function pollPluginManager(tries) {
        if (hookedPm) return;
        if (app.plugins) {
          hookedPm = true;
          installPluginManagerHook(app.plugins);
          dismissTrustModals();
          return;
        }
        if ((tries || 0) >= 160) return;
        setTimeout(() => pollPluginManager((tries || 0) + 1), 25);
      }
      pollPluginManager(0);

      let hookedWs = false;
      function pollWorkspace(tries) {
        if (hookedWs) return;
        if (app.workspace && typeof app.workspace.onLayoutReady === 'function') {
          hookedWs = true;
          app.workspace.onLayoutReady(() => {
            ensureBundledPluginsEnabled(app, vid).catch((e) => {
              console.warn('[ow] bundled-plugins ensure error:', e);
            });
          });
          return;
        }
        if ((tries || 0) >= 160) return;
        setTimeout(() => pollWorkspace((tries || 0) + 1), 50);
      }
      pollWorkspace(0);
    }

    return {
      loadManifest,
      hasPlugins,
      isBundledId,
      getBundledIds,
      getAutoEnabledIds,
      fetchBundledBytes,
      stat,
      readdir,
      readFile,
      writeFile,
      mkdir,
      installResourceFetchFallback,
      installPluginManagerHook,
      ensureBundledPluginsEnabled,
      attachToApp,
    };
  }

  const defaultOverlay = createBundledPluginsOverlay();

  const api = {
    TEXT_EXTENSIONS,
    isBinaryFilename,
    arrayBufferToBase64,
    base64ToUint8Array,
    normalizeRel,
    normalizeBundledManifestText,
    extractBundledRelFromResourceUrl,
    createBundledPluginsOverlay,
    loadManifest: defaultOverlay.loadManifest,
    hasPlugins: defaultOverlay.hasPlugins,
    isBundledId: defaultOverlay.isBundledId,
    getBundledIds: defaultOverlay.getBundledIds,
    getAutoEnabledIds: defaultOverlay.getAutoEnabledIds,
    fetchBundledBytes: defaultOverlay.fetchBundledBytes,
    stat: defaultOverlay.stat,
    readdir: defaultOverlay.readdir,
    readFile: defaultOverlay.readFile,
    writeFile: defaultOverlay.writeFile,
    mkdir: defaultOverlay.mkdir,
    installResourceFetchFallback: defaultOverlay.installResourceFetchFallback,
    installPluginManagerHook: defaultOverlay.installPluginManagerHook,
    ensureBundledPluginsEnabled: defaultOverlay.ensureBundledPluginsEnabled,
    attachToApp: defaultOverlay.attachToApp,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (typeof window !== 'undefined') {
    window.__owBundledPlugins = api;
  }
})();
