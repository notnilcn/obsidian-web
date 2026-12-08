/**
 * onedrive-vault.js — "open a shared OneDrive folder as an OPFS vault".
 *
 * Mirrors storage/github-repo.js: an `onedrive` vault is an ordinary OPFS-backed
 * vault whose contents are cloned from a public ("Anyone with the link can
 * view") OneDrive share link via our server-side CORS proxy endpoints
 * (`/api/onedrive/resolve`, `/api/onedrive/list`, `/api/onedrive/download`).
 *
 * No OS directory picker (`showDirectoryPicker`), no Microsoft login required.
 *
 * Browser-attached IIFE (`window.__owOneDriveVault`) with CommonJS export for
 * `node:test` (`module.exports`).
 * Style follows the rest of client-mobile: ES5-compatible where possible, no `?.`, no `??`.
 */
(function () {
  'use strict';

  var ROUTE_PREFIX = '/onedrive';
  var MAX_FILE_BYTES = 25 * 1024 * 1024;
  var LIST_CONCURRENCY = 16;
  var CONCURRENCY = 24;
  var BG_CONCURRENCY = 24;
  var PROXY_CONCURRENCY = 6;
  var FULL_SYNC_MAX_FILES = 250;
  var FULL_SYNC_MAX_BYTES = 25 * 1024 * 1024;
  var INITIAL_SYNC_MAX_FILES = 120;
  var INITIAL_SYNC_MAX_BYTES = 15 * 1024 * 1024;
  var FAST_START_MAX_FILES = 32;
  var FAST_START_MAX_BYTES = 5 * 1024 * 1024;
  var FAST_START_OBSIDIAN_MAX_FILES = 200;
  var FAST_START_OBSIDIAN_MAX_BYTES = 15 * 1024 * 1024;
  var META_CACHE_TTL_MS = 5 * 60 * 1000;
  var CHECKPOINT_INTERVAL_MS = 4000;
  var PROGRESS_INTERVAL_MS = 150;
  var NOTIFY_BATCH_SIZE = 20;
  var NOTIFY_INTERVAL_MS = 80;

  var VAULT_SKIP_AT_ROOT = { '.git': true };
  var DEVICE_LOCAL_PATHS = {
    '.obsidian/workspace.json': true,
    '.obsidian/workspace-mobile.json': true,
  };

  // ── Pure URL, routing & validation helpers ──────────────────────────────

  function isOneDriveRoute(pathname) {
    if (typeof pathname !== 'string') return false;
    return pathname === ROUTE_PREFIX || pathname.indexOf(ROUTE_PREFIX + '/') === 0;
  }

  function isAllowedShareHost(hostname) {
    if (typeof hostname !== 'string' || !hostname) return false;
    var h = hostname.toLowerCase();
    if (h === '1drv.ms' || h === 'onedrive.live.com' || h === 'onedrive.com' || h === 'www.onedrive.com') {
      return true;
    }
    return h.length > '.onedrive.live.com'.length &&
      h.slice(-'.onedrive.live.com'.length) === '.onedrive.live.com';
  }

  function encodeNotePath(note) {
    var segs = String(note || '').split('/');
    var out = [];
    for (var i = 0; i < segs.length; i++) {
      if (segs[i]) out.push(encodeURIComponent(segs[i]));
    }
    return out.join('/');
  }

  function normalizeNoteParam(rawNote) {
    if (!rawNote) return { note: '', encodedNote: '' };
    var parts = String(rawNote).split('/');
    var segs = [];
    for (var i = 0; i < parts.length; i++) {
      if (parts[i]) segs.push(parts[i]);
    }
    var note = segs.join('/');
    return { note: note, encodedNote: encodeNotePath(note) };
  }

  function sanitizeEntryName(name) {
    if (typeof name !== 'string' || !name) return false;
    if (name === '.' || name === '..') return false;
    if (/[\\/\x00-\x1f]/.test(name)) return false;
    return true;
  }

  function parseOneDriveUrl(input) {
    if (typeof input !== 'string') return null;
    var s = input.trim();
    if (!s) return null;

    if ((s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') ||
        (s.charAt(0) === '\'' && s.charAt(s.length - 1) === '\'')) {
      s = s.slice(1, -1).trim();
      if (!s) return null;
    }

    if (/[\x00-\x1f]/.test(s)) return null;

    // Repair scheme slashes collapsed by proxies/browsers (https:/ -> https://)
    // and upgrade plain http:// to https://.
    if (/^https:\/(?!\/)/i.test(s)) {
      s = 'https://' + s.slice(7);
    } else if (/^http:\/(?!\/)/i.test(s)) {
      s = 'https://' + s.slice(6);
    } else if (/^http:\/\//i.test(s)) {
      s = 'https://' + s.slice(7);
    } else if (/^https:\/\//i.test(s)) {
      s = 'https://' + s.slice(8);
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
      return null;
    } else if (/^(?:1drv\.ms|onedrive\.live\.com|(?:www\.)?onedrive\.com|[a-z0-9-]+\.onedrive\.live\.com)(?:\/|\?|#|$)/i.test(s)) {
      s = 'https://' + s;
    } else {
      return null;
    }

    var parsed;
    try {
      parsed = new URL(s);
    } catch (_) {
      return null;
    }

    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '443') return null;

    var host = parsed.hostname.toLowerCase();
    if (!isAllowedShareHost(host)) return null;

    var cleanPath = parsed.pathname.replace(/^\/+/, '');
    if (host === '1drv.ms') {
      if (!cleanPath) return null;
    } else {
      var hasQueryId = false;
      try {
        var sp = parsed.searchParams;
        hasQueryId = !!(sp.get('id') || sp.get('resid') || sp.get('redeem') || sp.get('authkey') || sp.get('e'));
      } catch (_) {}
      if (!cleanPath && !hasQueryId) return null;
    }

    var shareUrl = 'https://' + host + parsed.pathname + parsed.search;
    return {
      shareUrl: shareUrl,
      normalizedUrl: shareUrl,
      host: host,
    };
  }

  function splitRawQueryPairs(search) {
    var raw = String(search || '').replace(/^\?/, '');
    if (!raw) return [];
    var segs = raw.split('&');
    var out = [];
    for (var i = 0; i < segs.length; i++) {
      if (!segs[i]) continue;
      var eq = segs[i].indexOf('=');
      var rawKey = eq === -1 ? segs[i] : segs[i].slice(0, eq);
      var rawVal = eq === -1 ? '' : segs[i].slice(eq + 1);
      var decodedKey;
      var decodedVal;
      try {
        decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      } catch (_) {
        decodedKey = rawKey;
      }
      try {
        decodedVal = decodeURIComponent(rawVal.replace(/\+/g, ' '));
      } catch (_) {
        decodedVal = rawVal;
      }
      out.push({ key: decodedKey, val: decodedVal, raw: segs[i] });
    }
    return out;
  }

  function isControlParamKey(key) {
    var k = String(key || '').toLowerCase();
    return k === 'refresh' || k === 'reset';
  }

  function combineRefreshModes(a, b) {
    if (a === 'reset' || b === 'reset') return 'reset';
    return a || b || null;
  }

  function parseControlModeFromPairs(pairs) {
    var mode = null;
    for (var i = 0; i < pairs.length; i++) {
      var k = String(pairs[i].key || '').toLowerCase();
      var v = String(pairs[i].val || '').trim().toLowerCase();
      if (k === 'reset') {
        if (v === '' || v === '1' || v === 'true' || v === 'yes' || v === 'all') {
          mode = 'reset';
        }
      } else if (k === 'refresh') {
        if (v === 'all' || v === 'reset') {
          mode = 'reset';
        } else if ((v === '' || v === '1' || v === 'true' || v === 'yes' || v === 'vault') && mode !== 'reset') {
          mode = 'refresh';
        }
      }
    }
    return mode;
  }

  function stripControlParamsFromUrl(urlStr) {
    var s = String(urlStr || '');
    var hashIdx = s.indexOf('#');
    var hash = hashIdx === -1 ? '' : s.slice(hashIdx);
    var withoutHash = hashIdx === -1 ? s : s.slice(0, hashIdx);
    var qIdx = withoutHash.indexOf('?');
    if (qIdx === -1) return { url: s, mode: null };

    var base = withoutHash.slice(0, qIdx);
    var pairs = splitRawQueryPairs(withoutHash.slice(qIdx + 1));
    var embeddedMode = parseControlModeFromPairs(pairs);
    var kept = [];
    for (var i = 0; i < pairs.length; i++) {
      if (!isControlParamKey(pairs[i].key)) {
        kept.push(pairs[i].raw);
      }
    }
    var rebuilt = base + (kept.length ? '?' + kept.join('&') : '') + hash;
    return { url: rebuilt, mode: embeddedMode };
  }

  function appendMissingQueryPairs(baseUrl, pairs) {
    if (!pairs.length) return baseUrl;
    var existingKeys = {};
    try {
      var u = new URL(baseUrl);
      u.searchParams.forEach(function (_v, k) {
        existingKeys[k] = true;
      });
    } catch (_) {
      var q = baseUrl.indexOf('?');
      if (q !== -1) {
        var existingPairs = splitRawQueryPairs(baseUrl.slice(q));
        for (var j = 0; j < existingPairs.length; j++) {
          existingKeys[existingPairs[j].key] = true;
        }
      }
    }
    var toAdd = [];
    for (var i = 0; i < pairs.length; i++) {
      if (!existingKeys[pairs[i].key]) {
        toAdd.push(pairs[i].raw);
        existingKeys[pairs[i].key] = true;
      }
    }
    if (!toAdd.length) return baseUrl;
    return baseUrl + (baseUrl.indexOf('?') === -1 ? '?' : '&') + toAdd.join('&');
  }

  function parseOneDriveLink(pathname, search) {
    if (!isOneDriveRoute(pathname)) return null;

    var rawSearch = String(search || '');
    var rawNote = '';
    var queryUrl = '';
    try {
      var params = new URLSearchParams(rawSearch);
      rawNote = params.get('note') || '';
      queryUrl = params.get('url') || '';
    } catch (_) { /* ignore malformed query */ }

    var noteInfo = normalizeNoteParam(rawNote);
    var rawPairs = splitRawQueryPairs(rawSearch);
    var queryMode = parseControlModeFromPairs(rawPairs);
    var passthroughPairs = [];

    var rest = pathname.slice(ROUTE_PREFIX.length);
    var rawTarget = rest.replace(/^\/+/, '');
    var pathMode = null;

    if (rawTarget) {
      var firstSlash = rawTarget.indexOf('/');
      var firstSeg = firstSlash === -1 ? rawTarget : rawTarget.slice(0, firstSlash);
      var firstLower = firstSeg.toLowerCase();
      if (firstLower === 'refresh') {
        pathMode = 'refresh';
        rawTarget = firstSlash === -1 ? '' : rawTarget.slice(firstSlash + 1).replace(/^\/+/, '');
      } else if (firstLower === 'refresh-all' || firstLower === 'reset') {
        pathMode = 'reset';
        rawTarget = firstSlash === -1 ? '' : rawTarget.slice(firstSlash + 1).replace(/^\/+/, '');
      }
    }

    var embeddedMode = null;
    var candidateUrl = '';

    if (!rawTarget) {
      if (!queryUrl) return null;
      var strippedQuery = stripControlParamsFromUrl(queryUrl);
      embeddedMode = strippedQuery.mode;
      for (var i = 0; i < rawPairs.length; i++) {
        if (rawPairs[i].key !== 'note' && rawPairs[i].key !== 'url' && !isControlParamKey(rawPairs[i].key)) {
          passthroughPairs.push(rawPairs[i]);
        }
      }
      candidateUrl = appendMissingQueryPairs(strippedQuery.url, passthroughPairs);
    } else {
      if (/^https?%3A%2F/i.test(rawTarget) ||
          /^(?:1drv\.ms|onedrive\.live\.com|(?:www\.)?onedrive\.com|[a-z0-9-]+\.onedrive\.live\.com)%2F/i.test(rawTarget) ||
          rawTarget.indexOf('%3F') !== -1 || rawTarget.indexOf('%3f') !== -1) {
        try {
          rawTarget = decodeURIComponent(rawTarget);
        } catch (_) {
          return null;
        }
      }

      var strippedTarget = stripControlParamsFromUrl(rawTarget);
      embeddedMode = strippedTarget.mode;
      for (var j = 0; j < rawPairs.length; j++) {
        if (rawPairs[j].key !== 'note' && !isControlParamKey(rawPairs[j].key)) {
          passthroughPairs.push(rawPairs[j]);
        }
      }
      candidateUrl = appendMissingQueryPairs(strippedTarget.url, passthroughPairs);
    }

    var parsed = parseOneDriveUrl(candidateUrl);
    if (!parsed) return null;

    return {
      shareUrl: parsed.shareUrl,
      normalizedUrl: parsed.normalizedUrl,
      host: parsed.host,
      note: noteInfo.note,
      encodedNote: noteInfo.encodedNote,
      refreshMode: combineRefreshModes(pathMode, combineRefreshModes(queryMode, embeddedMode)),
    };
  }

  function buildOneDriveShareUrl(shareUrl, note) {
    var parsed = parseOneDriveUrl(shareUrl);
    if (!parsed) return null;
    var url = ROUTE_PREFIX + '/' + parsed.shareUrl;
    if (note) {
      var encNote = encodeNotePath(note);
      if (encNote) {
        url += (url.indexOf('?') === -1 ? '?note=' : '&note=') + encNote;
      }
    }
    return url;
  }

  function normalizeLookupKey(val) {
    if (typeof val !== 'string') return null;
    var parsed = parseOneDriveUrl(val);
    if (parsed) return parsed.normalizedUrl;
    var s = val.trim();
    return s || null;
  }

  // ── Sync planning & priority helpers ────────────────────────────────────

  function sha1Hex(bytes) {
    var body = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return crypto.subtle.digest('SHA-1', body).then(function (buf) {
      var view = new Uint8Array(buf);
      var hex = '';
      for (var i = 0; i < view.length; i++) {
        hex += view[i].toString(16).padStart(2, '0');
      }
      return hex;
    });
  }

  function normalizeNoteTarget(notePath) {
    return String(notePath || '').replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '').toLowerCase();
  }

  function priorityScore(relPath, size, targetNote) {
    var lower = String(relPath || '').toLowerCase();
    var tier = 4;
    var target = normalizeNoteTarget(targetNote);
    var lowerNoExt = lower.replace(/\.md$/i, '');

    if (lower.indexOf('.obsidian/') === 0) {
      tier = 0;
    } else if (target && (lower === target || lowerNoExt === target)) {
      tier = 0;
    } else {
      var depth = relPath.split('/').length - 1;
      var isMarkdownLike = /\.(md|canvas|base)$/i.test(lower);
      var isHtml = /\.(html|htm)$/i.test(lower);
      if (depth === 0) {
        tier = 1;
      } else if (isMarkdownLike && depth <= 2) {
        tier = 1;
      } else if (isMarkdownLike) {
        tier = 2;
      } else if (!isHtml && (size || 0) <= 2 * 1024 * 1024) {
        tier = 3;
      } else {
        tier = 4;
      }
    }

    return {
      tier: tier,
      depth: String(relPath || '').split('/').length - 1,
      size: size || 0,
      path: String(relPath || ''),
    };
  }

  function comparePriority(a, b, targetNote) {
    var pa = priorityScore(a.path, a.size, targetNote);
    var pb = priorityScore(b.path, b.size, targetNote);
    if (pa.tier !== pb.tier) return pa.tier - pb.tier;
    if (pa.depth !== pb.depth) return pa.depth - pb.depth;
    if (pa.size !== pb.size) return pa.size - pb.size;
    return pa.path < pb.path ? -1 : (pa.path > pb.path ? 1 : 0);
  }

  function readSyncedEntry(entry) {
    if (!entry) return null;
    if (typeof entry === 'string') return { rev: entry, localSha1: null };
    return {
      rev: entry.rev || entry.r || '',
      localSha1: entry.localSha1 || entry.s || null,
    };
  }

  /**
   * planSync({ remote, synced, local, force }) -> { write, delete, conflict, unchanged }
   *
   *   remote — { path: { rev, size } }
   *   synced — { path: { rev, localSha1 } }
   *   local  — { path: sha1Hex | null }
   *   force  — boolean; overwrites every remote file and deletes extra local files
   */
  function planSync(state) {
    var remote = (state && state.remote) || {};
    var synced = (state && state.synced) || {};
    var local = (state && state.local) || {};
    var plan = { write: [], delete: [], conflict: [], unchanged: [] };

    if (state && state.force) {
      var deleteSeen = {};
      Object.keys(remote).forEach(function (path) {
        plan.write.push(path);
      });
      Object.keys(local).forEach(function (path) {
        if (local[path] && !Object.prototype.hasOwnProperty.call(remote, path) && !deleteSeen[path]) {
          deleteSeen[path] = true;
          plan.delete.push(path);
        }
      });
      Object.keys(synced).forEach(function (path) {
        if (!Object.prototype.hasOwnProperty.call(remote, path) && local[path] !== null && !deleteSeen[path]) {
          deleteSeen[path] = true;
          plan.delete.push(path);
        }
      });
      return plan;
    }

    Object.keys(remote).forEach(function (path) {
      var r = remote[path];
      var l = local[path];
      var s = readSyncedEntry(synced[path]);
      if (!l) {
        plan.write.push(path);
        return;
      }
      if (DEVICE_LOCAL_PATHS[path]) {
        plan.unchanged.push(path);
        return;
      }
      if (s && s.rev && r && s.rev === r.rev) {
        plan.unchanged.push(path);
        return;
      }
      if (s && s.localSha1 && l === s.localSha1) {
        plan.write.push(path);
        return;
      }
      plan.conflict.push(path);
    });

    Object.keys(synced).forEach(function (path) {
      if (Object.prototype.hasOwnProperty.call(remote, path)) return;
      var l = local[path];
      if (!l) return;
      if (DEVICE_LOCAL_PATHS[path]) return;
      var s = readSyncedEntry(synced[path]);
      if (s && s.localSha1 && l === s.localSha1) {
        plan.delete.push(path);
      } else {
        plan.conflict.push(path);
      }
    });

    return plan;
  }

  // ── Per-vault state (localStorage['ow-onedrive:' + vaultId]) ────────────

  function stateKeyFor(vaultId) { return 'ow-onedrive:' + vaultId; }

  function getVaultState(vaultId) {
    try {
      var raw = localStorage.getItem(stateKeyFor(vaultId));
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.shareUrl) return null;
      var files = parsed.files || {};
      var hydrated = {};
      var keys = Object.keys(files);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var entry = readSyncedEntry(files[k]);
        if (entry) hydrated[k] = entry;
      }
      parsed.files = hydrated;
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function compactFilesForStorage(files) {
    var out = {};
    if (!files) return out;
    var keys = Object.keys(files);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var e = readSyncedEntry(files[k]);
      if (!e) continue;
      out[k] = { r: e.rev || '', s: e.localSha1 || '' };
    }
    return out;
  }

  function buildBaseStateRecord(state, filesObj) {
    return {
      shareUrl: state.shareUrl,
      folderKey: state.folderKey || '',
      name: state.name || '',
      driveId: state.driveId || '',
      itemId: state.itemId || '',
      apiBase: state.apiBase || '',
      shareToken: state.shareToken || '',
      badgerToken: state.badgerToken || '',
      badgerExpiryMs: state.badgerExpiryMs || 0,
      resolvedAt: state.resolvedAt || 0,
      mode: state.mode || '',
      syncedAt: state.syncedAt || null,
      complete: !!state.complete,
      files: filesObj,
    };
  }

  function setVaultState(vaultId, state) {
    try {
      localStorage.setItem(stateKeyFor(vaultId), JSON.stringify(state));
      return true;
    } catch (e) {
      try {
        var compact = buildBaseStateRecord(state, compactFilesForStorage(state.files));
        localStorage.setItem(stateKeyFor(vaultId), JSON.stringify(compact));
        return true;
      } catch (_) {}
      console.warn('[ow-onedrive] could not persist sync manifest — next sync will be conservative', e);
      try {
        var slim = buildBaseStateRecord(state, {});
        localStorage.setItem(stateKeyFor(vaultId), JSON.stringify(slim));
      } catch (_) {}
      return false;
    }
  }

  function clearVaultState(vaultId) {
    try { localStorage.removeItem(stateKeyFor(vaultId)); } catch (_) {}
  }

  // ── Binary & concurrency helpers ────────────────────────────────────────

  function bytesToBase64(bytes) {
    var view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var CHUNK = 0x8000;
    var s = '';
    for (var i = 0; i < view.length; i += CHUNK) {
      s += String.fromCharCode.apply(null, view.subarray(i, i + CHUNK));
    }
    return btoa(s);
  }

  function base64ToBytes(b64) {
    var bin = atob(b64 || '');
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function pool(items, concurrency, worker) {
    if (!items.length) return;
    var index = 0;
    var width = Math.min(concurrency || CONCURRENCY, items.length);
    var runners = [];
    for (var i = 0; i < width; i++) {
      runners.push((async function () {
        while (index < items.length) {
          var mine = index++;
          await worker(items[mine], mine);
        }
      })());
    }
    await Promise.all(runners);
  }

  // ── Network calls via /api/onedrive/* proxy ─────────────────────────────

  function getFetch(opts) {
    if (opts && typeof opts.fetchImpl === 'function') return opts.fetchImpl;
    if (typeof fetch === 'function') return fetch.bind(globalThis);
    throw new Error('fetch is not available');
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function fetchWithRetry(url, init, opts) {
    var doFetch = getFetch(opts);
    var maxAttempts = 3;
    var backoffs = [500, 1500, 3000];
    var lastErr = null;
    for (var attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        var res = await doFetch(url, init);
        if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
          if (attempt < maxAttempts - 1) {
            var retryAfter = res.headers && typeof res.headers.get === 'function'
              ? parseInt(res.headers.get('Retry-After'), 10)
              : NaN;
            var waitMs = (!isNaN(retryAfter) && retryAfter > 0)
              ? Math.min(retryAfter * 1000, 10000)
              : backoffs[attempt];
            await sleep(waitMs);
            continue;
          }
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts - 1) {
          await sleep(backoffs[attempt]);
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error('Request failed');
  }

  async function readProxyError(res, fallback) {
    try {
      var json = await res.json();
      if (json && json.error) return String(json.error);
    } catch (_) {}
    return fallback + ' (HTTP ' + res.status + ')';
  }

  async function resolveShare(shareUrl, opts) {
    var parsed = parseOneDriveUrl(shareUrl);
    if (!parsed) throw new Error('Invalid OneDrive share URL.');
    var res = await fetchWithRetry('/api/onedrive/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: parsed.shareUrl }),
    }, opts);
    if (!res.ok) {
      throw new Error(await readProxyError(res, 'Could not resolve OneDrive folder'));
    }
    var data = await res.json();
    if (!data || !data.id || !data.apiBase) {
      throw new Error('Unexpected OneDrive resolve response.');
    }
    return {
      id: data.id,
      driveId: data.driveId || '',
      name: data.name || 'OneDrive Vault',
      childCount: data.childCount || 0,
      size: data.size || 0,
      apiBase: data.apiBase,
      shareToken: data.shareToken || '',
      badgerToken: data.badgerToken || '',
      badgerExpiryMs: data.badgerExpiryMs || 0,
      resolvedAt: Date.now(),
      mode: data.mode || 'spo-badger',
      webUrl: data.webUrl || '',
      folderKey: (data.driveId || '') + ':' + data.id,
    };
  }

  function getCachedMeta(state) {
    if (!state || !state.apiBase || !state.driveId || !state.itemId || !state.resolvedAt) {
      return null;
    }
    if ((Date.now() - state.resolvedAt) >= META_CACHE_TTL_MS) {
      return null;
    }
    return {
      id: state.itemId,
      driveId: state.driveId,
      name: state.name || 'OneDrive Vault',
      childCount: 0,
      size: 0,
      apiBase: state.apiBase,
      shareToken: state.shareToken || '',
      badgerToken: state.badgerToken || '',
      badgerExpiryMs: state.badgerExpiryMs || 0,
      resolvedAt: state.resolvedAt,
      mode: state.mode || 'spo-badger',
      webUrl: state.webUrl || '',
      folderKey: state.folderKey || ((state.driveId || '') + ':' + state.itemId),
    };
  }

  function parseListedItems(rawItems, fallbackDriveId, prefix) {
    var files = [];
    var dirs = [];
    for (var i = 0; i < rawItems.length; i++) {
      var item = rawItems[i];
      if (!item || !sanitizeEntryName(item.name)) continue;
      if (!prefix && VAULT_SKIP_AT_ROOT[item.name]) continue;
      var relPath = prefix ? (prefix + '/' + item.name) : item.name;
      var childDrive = item.driveId || fallbackDriveId;
      if (item.isFolder) {
        dirs.push({
          path: relPath,
          prefix: relPath,
          id: item.id,
          driveId: childDrive,
          childCount: item.childCount || 0,
          size: item.size || 0,
        });
      } else {
        var rev = String(item.eTag || item.cTag || item.quickXorHash || item.sha1Hash || (item.lastModifiedDateTime + ':' + (item.size || 0)));
        files.push({
          path: relPath,
          id: item.id,
          driveId: childDrive,
          size: item.size || 0,
          rev: rev,
          downloadUrl: item.downloadUrl || '',
        });
      }
    }
    return { files: files, dirs: dirs };
  }

  async function listFolderPages(meta, job, opts, onPage) {
    var nextLink = null;
    var first = true;
    while (first || nextLink) {
      first = false;
      var body = nextLink
        ? {
            nextLink: nextLink,
            mode: meta.mode,
            shareToken: meta.shareToken,
            badgerToken: meta.badgerToken || '',
          }
        : {
            apiBase: meta.apiBase,
            driveId: job.driveId || meta.driveId,
            itemId: job.id,
            mode: meta.mode,
            shareToken: meta.shareToken,
            badgerToken: meta.badgerToken || '',
          };
      var res = await fetchWithRetry('/api/onedrive/list', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, opts);
      if (!res.ok) {
        var listErr = new Error(await readProxyError(res, 'Failed to list OneDrive folder ' + (job.prefix || '/')));
        listErr.status = res.status;
        throw listErr;
      }
      var data = await res.json();
      if (data && data.badgerToken) {
        meta.badgerToken = data.badgerToken;
        if (data.badgerExpiryMs) meta.badgerExpiryMs = data.badgerExpiryMs;
      }
      var parsed = parseListedItems((data && data.items) || [], job.driveId || meta.driveId, job.prefix || '');
      if (typeof onPage === 'function') {
        onPage(parsed.files, parsed.dirs, job);
      }
      nextLink = (data && data.nextLink) || null;
    }
  }

  async function listTree(meta, opts) {
    opts = opts || {};
    var progress = opts.onProgress || function () {};
    var listConc = opts.listConcurrency || LIST_CONCURRENCY;
    var queue = [{ driveId: meta.driveId, id: meta.id, prefix: '' }];
    var files = [];
    var dirs = [];
    var active = 0;

    if (!queue.length) return { files: files, dirs: dirs };

    await new Promise(function (resolve, reject) {
      var settled = false;
      function fail(err) {
        if (settled) return;
        settled = true;
        reject(err);
      }
      function pump() {
        if (settled) return;
        if (active === 0 && queue.length === 0) {
          settled = true;
          resolve();
          return;
        }
        while (active < listConc && queue.length > 0) {
          var job = queue.shift();
          active++;
          listFolderPages(meta, job, opts, function (pageFiles, pageDirs, curJob) {
            for (var i = 0; i < pageDirs.length; i++) {
              dirs.push(pageDirs[i]);
              queue.push(pageDirs[i]);
            }
            for (var j = 0; j < pageFiles.length; j++) {
              files.push(pageFiles[j]);
            }
            progress({ phase: 'tree', dirs: dirs.length, files: files.length, path: curJob.prefix });
          }).then(function () {
            active--;
            pump();
          }, fail);
        }
      }
      pump();
    });

    return { files: files, dirs: dirs };
  }

  function createTransportState(opts) {
    return {
      directDisabled: !!(opts && opts.forceProxy),
      directSuccesses: 0,
      directConsecNetErrors: 0,
      directDownloads: 0,
      proxyDownloads: 0,
    };
  }

  function isDirectDownloadCandidate(urlStr) {
    return typeof urlStr === 'string' && urlStr.indexOf('https://') === 0;
  }

  async function downloadItem(item, meta, opts) {
    opts = opts || {};
    var doFetch = getFetch(opts);
    var transport = opts.transport || createTransportState(opts);

    if (!transport.directDisabled && isDirectDownloadCandidate(item.downloadUrl)) {
      var directBackoffs = [300, 1000];
      var retriedNetErr = false;
      for (var attempt = 0; attempt < 3; attempt++) {
        try {
          var directRes = await doFetch(item.downloadUrl, {
            method: 'GET',
            credentials: 'omit',
          });
          if (directRes && directRes.ok) {
            var directBytes = new Uint8Array(await directRes.arrayBuffer());
            transport.directSuccesses++;
            transport.directDownloads++;
            transport.directConsecNetErrors = 0;
            return directBytes;
          }
          if (directRes && directRes.body && typeof directRes.body.cancel === 'function') {
            directRes.body.cancel().catch(function () {});
          }
          if (directRes && (directRes.status === 401 || directRes.status === 403)) {
            // Expired or rejected tempauth: fall back to proxy (/content) without disabling direct CDN.
            break;
          }
          if (directRes && (directRes.status === 429 || directRes.status === 502 || directRes.status === 503 || directRes.status === 504)) {
            if (attempt < 2) {
              var retryAfter = directRes.headers && typeof directRes.headers.get === 'function'
                ? parseInt(directRes.headers.get('Retry-After'), 10)
                : NaN;
              var waitMs = (!isNaN(retryAfter) && retryAfter > 0)
                ? Math.min(retryAfter * 1000, 5000)
                : directBackoffs[attempt];
              await sleep(waitMs);
              continue;
            }
          }
          break;
        } catch (_) {
          if (transport.directSuccesses > 0 && !retriedNetErr) {
            retriedNetErr = true;
            await sleep(300);
            continue;
          }
          if (transport.directSuccesses === 0) {
            transport.directConsecNetErrors++;
            if (transport.directConsecNetErrors >= 3) {
              transport.directDisabled = true;
            }
          }
          break;
        }
      }
    }

    var res = await fetchWithRetry('/api/onedrive/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: item.downloadUrl || '',
        apiBase: meta.apiBase,
        driveId: item.driveId || meta.driveId,
        itemId: item.id,
        mode: meta.mode,
        shareToken: meta.shareToken,
        badgerToken: meta.badgerToken || '',
      }),
    }, opts);
    if (!res.ok) {
      throw new Error(await readProxyError(res, 'Failed to download ' + item.path));
    }
    transport.proxyDownloads++;
    return new Uint8Array(await res.arrayBuffer());
  }

  async function writeBytesToStore(store, relPath, bytes) {
    if (typeof store.writeFileBytes === 'function') {
      return store.writeFileBytes(relPath, bytes);
    }
    return store.writeFile({ path: relPath, data: bytesToBase64(bytes) });
  }

  // ── OPFS clone & progressive background sync ────────────────────────────

  function buildMetaSnapshot(meta) {
    return {
      id: meta.id,
      driveId: meta.driveId,
      name: meta.name,
      apiBase: meta.apiBase,
      shareToken: meta.shareToken,
      badgerToken: meta.badgerToken || '',
      badgerExpiryMs: meta.badgerExpiryMs || 0,
      resolvedAt: meta.resolvedAt || 0,
      mode: meta.mode,
      webUrl: meta.webUrl,
      folderKey: meta.folderKey,
    };
  }

  function partitionWrites(writePaths, itemByPath, opts) {
    var allItems = writePaths.map(function (p) { return itemByPath[p]; }).filter(Boolean);
    var totalBytes = 0;
    for (var i = 0; i < allItems.length; i++) totalBytes += allItems[i].size || 0;

    if (opts.fullSync || (allItems.length <= FULL_SYNC_MAX_FILES && totalBytes <= FULL_SYNC_MAX_BYTES)) {
      return { blocking: allItems, deferred: [] };
    }

    var sorted = allItems.slice().sort(function (a, b) {
      return comparePriority(a, b, opts.targetNote);
    });

    var blocking = [];
    var deferred = [];
    var blockingBytes = 0;

    for (var j = 0; j < sorted.length; j++) {
      var item = sorted[j];
      var p = priorityScore(item.path, item.size, opts.targetNote);
      if (p.tier === 0) {
        blocking.push(item);
        blockingBytes += item.size || 0;
        continue;
      }
      if (blocking.length < INITIAL_SYNC_MAX_FILES &&
          (blockingBytes + (item.size || 0)) <= INITIAL_SYNC_MAX_BYTES) {
        blocking.push(item);
        blockingBytes += item.size || 0;
      } else {
        deferred.push(item);
      }
    }

    return { blocking: blocking, deferred: deferred };
  }

  async function listFastStartTree(meta, opts) {
    opts = opts || {};
    var progress = opts.onProgress || function () {};
    var rootFiles = [];
    var rootDirs = [];
    var listedDirIds = {};
    listedDirIds[meta.id] = true;

    await listFolderPages(meta, { driveId: meta.driveId, id: meta.id, prefix: '' }, opts, function (files, dirs) {
      for (var i = 0; i < files.length; i++) rootFiles.push(files[i]);
      for (var j = 0; j < dirs.length; j++) rootDirs.push(dirs[j]);
      progress({ phase: 'tree', dirs: rootDirs.length, files: rootFiles.length, path: '' });
    });

    var skipped = [];
    var discoveredFiles = [];
    for (var rf = 0; rf < rootFiles.length; rf++) {
      if ((rootFiles[rf].size || 0) > MAX_FILE_BYTES) skipped.push(rootFiles[rf].path);
      else discoveredFiles.push(rootFiles[rf]);
    }

    var pendingDirs = [];
    var obsidianDir = null;
    var targetSegs = String(opts.targetNote || '').replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '').split('/').filter(Boolean);
    var firstTargetSeg = targetSegs.length > 1 ? targetSegs[0].toLowerCase() : '';
    var targetRootDir = null;

    for (var rd = 0; rd < rootDirs.length; rd++) {
      var d = rootDirs[rd];
      var lowerName = String(d.path || '').toLowerCase();
      if (lowerName === '.obsidian') {
        obsidianDir = d;
      } else if (firstTargetSeg && lowerName === firstTargetSeg) {
        targetRootDir = d;
      } else {
        pendingDirs.push(d);
      }
    }

    var essentialTasks = [];

    if (obsidianDir) {
      listedDirIds[obsidianDir.id] = true;
      essentialTasks.push((async function () {
        var obsQueue = [obsidianDir];
        var obsFilesCount = 0;
        var obsBytes = 0;
        var active = 0;
        await new Promise(function (resolve, reject) {
          var settled = false;
          function fail(err) {
            if (settled) return;
            settled = true;
            reject(err);
          }
          function pump() {
            if (settled) return;
            if (active === 0 && obsQueue.length === 0) {
              settled = true;
              resolve();
              return;
            }
            while (active < LIST_CONCURRENCY && obsQueue.length > 0) {
              var job = obsQueue.shift();
              if (obsFilesCount >= FAST_START_OBSIDIAN_MAX_FILES || obsBytes >= FAST_START_OBSIDIAN_MAX_BYTES) {
                pendingDirs.push(job);
                continue;
              }
              active++;
              listFolderPages(meta, job, opts, function (files, dirs) {
                for (var i = 0; i < files.length; i++) {
                  if ((files[i].size || 0) > MAX_FILE_BYTES) {
                    skipped.push(files[i].path);
                  } else {
                    discoveredFiles.push(files[i]);
                    obsFilesCount++;
                    obsBytes += (files[i].size || 0);
                  }
                }
                for (var j = 0; j < dirs.length; j++) {
                  if (listedDirIds[dirs[j].id]) continue;
                  listedDirIds[dirs[j].id] = true;
                  if (obsFilesCount >= FAST_START_OBSIDIAN_MAX_FILES || obsBytes >= FAST_START_OBSIDIAN_MAX_BYTES) {
                    pendingDirs.push(dirs[j]);
                  } else {
                    obsQueue.push(dirs[j]);
                  }
                }
                progress({ phase: 'tree', dirs: rootDirs.length + pendingDirs.length, files: discoveredFiles.length, path: job.prefix });
              }).then(function () {
                active--;
                pump();
              }, fail);
            }
          }
          pump();
        });
      })());
    }

    if (targetRootDir) {
      listedDirIds[targetRootDir.id] = true;
      essentialTasks.push((async function () {
        var curDir = targetRootDir;
        for (var segIdx = 1; segIdx < targetSegs.length && curDir; segIdx++) {
          var nextSegLower = segIdx < targetSegs.length - 1 ? targetSegs[segIdx].toLowerCase() : '';
          var matchedNext = null;
          await listFolderPages(meta, curDir, opts, function (files, dirs) {
            for (var i = 0; i < files.length; i++) {
              if ((files[i].size || 0) > MAX_FILE_BYTES) skipped.push(files[i].path);
              else discoveredFiles.push(files[i]);
            }
            for (var j = 0; j < dirs.length; j++) {
              var subName = dirs[j].path.split('/').pop().toLowerCase();
              if (nextSegLower && !matchedNext && subName === nextSegLower) {
                matchedNext = dirs[j];
                listedDirIds[dirs[j].id] = true;
              } else if (!listedDirIds[dirs[j].id]) {
                listedDirIds[dirs[j].id] = true;
                pendingDirs.push(dirs[j]);
              }
            }
          });
          curDir = matchedNext;
        }
      })());
    }

    if (essentialTasks.length) {
      await Promise.all(essentialTasks);
    }

    var sorted = discoveredFiles.slice().sort(function (a, b) {
      return comparePriority(a, b, opts.targetNote);
    });
    var blocking = [];
    var deferred = [];
    var blockingBytes = 0;

    for (var k = 0; k < sorted.length; k++) {
      var item = sorted[k];
      var p = priorityScore(item.path, item.size, opts.targetNote);
      if (p.tier === 0) {
        blocking.push(item);
        blockingBytes += item.size || 0;
        continue;
      }
      if (blocking.length < FAST_START_MAX_FILES &&
          (blockingBytes + (item.size || 0)) <= FAST_START_MAX_BYTES) {
        blocking.push(item);
        blockingBytes += item.size || 0;
      } else {
        deferred.push(item);
      }
    }

    return {
      blocking: blocking,
      deferred: deferred,
      pendingDirs: pendingDirs,
      skipped: skipped,
      listedDirIds: listedDirIds,
    };
  }

  async function syncVault(store, vaultId, opts) {
    opts = opts || {};
    var state = getVaultState(vaultId);
    if (!state || !state.shareUrl) {
      throw new Error('This vault has no OneDrive link configured.');
    }
    var progress = opts.onProgress || function () {};
    var transport = createTransportState(opts);
    var dlOpts = { fetchImpl: opts.fetchImpl, transport: transport, forceProxy: opts.forceProxy };

    var meta = opts.forceResolve ? null : getCachedMeta(state);
    var usedCachedMeta = !!meta;
    if (!meta) {
      progress({ phase: 'resolve', done: 0, total: 0 });
      meta = await resolveShare(state.shareUrl, opts);
    }

    var force = !!opts.force;
    var synced = state.files || {};
    var isFirstSync = !state.syncedAt && Object.keys(synced).length === 0;
    var vaultIsEmpty = false;
    if (isFirstSync) {
      try {
        var listing = await store.readdir({ path: '' });
        vaultIsEmpty = !listing || !listing.files || listing.files.length === 0;
      } catch (_) {}
    }

    if (opts.fastStart && vaultIsEmpty && !opts.fullSync && !opts.background) {
      progress({ phase: 'tree', dirs: 0, files: 0 });
      var fastTree;
      try {
        fastTree = await listFastStartTree(meta, {
          fetchImpl: opts.fetchImpl,
          targetNote: opts.targetNote,
          onProgress: progress,
        });
      } catch (err) {
        if (usedCachedMeta && (err.status === 401 || err.status === 403 || err.status === 404)) {
          progress({ phase: 'resolve', done: 0, total: 0 });
          meta = await resolveShare(state.shareUrl, opts);
          fastTree = await listFastStartTree(meta, {
            fetchImpl: opts.fetchImpl,
            targetNote: opts.targetNote,
            onProgress: progress,
          });
        } else {
          throw err;
        }
      }

      var fastBlocking = fastTree.blocking;
      var fastDeferred = fastTree.deferred;
      var fastPendingDirs = fastTree.pendingDirs;
      var fastSkipped = fastTree.skipped;
      var fastTotal = fastBlocking.length;
      var fastDone = 0;
      var fastFiles = {};
      var fastFailures = [];
      var fastWritten = 0;

      progress({ phase: 'download', done: 0, total: fastTotal, totalVaultFiles: fastBlocking.length + fastDeferred.length });

      await pool(fastBlocking, transport.directDisabled ? PROXY_CONCURRENCY : CONCURRENCY, async function (item) {
        try {
          var bytes = await downloadItem(item, meta, dlOpts);
          var pair = await Promise.all([sha1Hex(bytes), writeBytesToStore(store, item.path, bytes)]);
          fastFiles[item.path] = { rev: item.rev, localSha1: pair[0] };
          fastWritten++;
        } catch (err) {
          fastFailures.push({ path: item.path, error: (err && err.message) || String(err) });
        }
        fastDone++;
        progress({ phase: 'download', done: fastDone, total: fastTotal, path: item.path });
      });

      var fastComplete = fastDeferred.length === 0 && fastPendingDirs.length === 0 && fastFailures.length === 0;
      var fastState = {
        shareUrl: state.shareUrl,
        folderKey: meta.folderKey,
        name: meta.name,
        driveId: meta.driveId,
        itemId: meta.id,
        apiBase: meta.apiBase,
        shareToken: meta.shareToken,
        badgerToken: meta.badgerToken || '',
        badgerExpiryMs: meta.badgerExpiryMs || 0,
        resolvedAt: meta.resolvedAt || Date.now(),
        mode: meta.mode,
        syncedAt: Date.now(),
        complete: fastComplete,
        files: fastFiles,
      };
      setVaultState(vaultId, fastState);

      return {
        written: fastWritten,
        deleted: 0,
        unchanged: 0,
        conflicts: [],
        skipped: fastSkipped,
        failures: fastFailures,
        totalFiles: fastBlocking.length + fastDeferred.length,
        complete: fastComplete,
        deferred: fastDeferred,
        pendingDirs: fastPendingDirs,
        listedDirIds: fastTree.listedDirIds,
        meta: buildMetaSnapshot(meta),
        state: fastState,
        transportStats: transport,
      };
    }

    progress({ phase: 'tree', dirs: 0, files: 0 });
    var tree;
    try {
      tree = await listTree(meta, {
        fetchImpl: opts.fetchImpl,
        onProgress: progress,
      });
    } catch (treeErr) {
      if (usedCachedMeta && (treeErr.status === 401 || treeErr.status === 403 || treeErr.status === 404)) {
        progress({ phase: 'resolve', done: 0, total: 0 });
        meta = await resolveShare(state.shareUrl, opts);
        tree = await listTree(meta, {
          fetchImpl: opts.fetchImpl,
          onProgress: progress,
        });
      } else {
        throw treeErr;
      }
    }

    var skipped = [];
    var remote = {};
    var itemByPath = {};
    for (var i = 0; i < tree.files.length; i++) {
      var f = tree.files[i];
      if ((f.size || 0) > MAX_FILE_BYTES) {
        skipped.push(f.path);
        continue;
      }
      remote[f.path] = { rev: f.rev, size: f.size || 0 };
      itemByPath[f.path] = f;
    }

    progress({ phase: 'scan', done: 0, total: 0 });
    var local = {};

    if (!vaultIsEmpty) {
      var existingSet = null;
      if (typeof store.watchAndStatAll === 'function') {
        try {
          var snap = await store.watchAndStatAll();
          existingSet = {};
          var ch = (snap && snap.children) || [];
          for (var c = 0; c < ch.length; c++) {
            if (ch[c] && ch[c].type === 'file') existingSet[ch[c].name] = true;
          }
        } catch (_) {
          existingSet = null;
        }
      }

      if (force) {
        if (existingSet !== null) {
          Object.keys(existingSet).forEach(function (ep) {
            if (!Object.prototype.hasOwnProperty.call(remote, ep)) {
              local[ep] = 'present';
            }
          });
        }
        var forceSyncedPaths = Object.keys(synced);
        for (var fIdx = 0; fIdx < forceSyncedPaths.length; fIdx++) {
          var fsp = forceSyncedPaths[fIdx];
          if (!Object.prototype.hasOwnProperty.call(remote, fsp)) {
            if (existingSet === null || existingSet[fsp]) {
              local[fsp] = 'present';
            } else {
              local[fsp] = null;
            }
          }
        }
      } else {
        var toHash = [];
        var remotePaths = Object.keys(remote);
        for (var rIdx = 0; rIdx < remotePaths.length; rIdx++) {
          var rp = remotePaths[rIdx];
          var sEntry = readSyncedEntry(synced[rp]);
          if (existingSet !== null && !existingSet[rp]) {
            local[rp] = null;
          } else if (existingSet !== null && sEntry && sEntry.rev === remote[rp].rev && sEntry.localSha1 && !DEVICE_LOCAL_PATHS[rp]) {
            local[rp] = sEntry.localSha1;
          } else {
            toHash.push(rp);
          }
        }

        var syncedPaths = Object.keys(synced);
        for (var sIdx = 0; sIdx < syncedPaths.length; sIdx++) {
          var sp = syncedPaths[sIdx];
          if (!Object.prototype.hasOwnProperty.call(remote, sp)) {
            if (existingSet !== null && !existingSet[sp]) local[sp] = null;
            else toHash.push(sp);
          }
        }

        await pool(toHash, CONCURRENCY, async function (path) {
          try {
            var rf = await store.readFile({ path: path });
            local[path] = await sha1Hex(base64ToBytes(rf.data));
          } catch (_) {
            local[path] = null;
          }
        });
      }
    }

    var plan = planSync({ remote: remote, synced: synced, local: local, force: force });
    var partitioned = partitionWrites(plan.write, itemByPath, opts);
    var blocking = opts.background ? [] : partitioned.blocking;
    var deferred = opts.background
      ? plan.write.map(function (p) { return itemByPath[p]; }).filter(Boolean)
      : partitioned.deferred;

    var nextFiles = {};
    plan.unchanged.forEach(function (p) {
      var prev = readSyncedEntry(synced[p]);
      nextFiles[p] = {
        rev: remote[p].rev,
        localSha1: local[p] || (prev && prev.localSha1) || '',
      };
    });
    plan.conflict.forEach(function (p) {
      if (Object.prototype.hasOwnProperty.call(synced, p)) {
        nextFiles[p] = readSyncedEntry(synced[p]);
      }
    });

    var blockingTotal = blocking.length + plan.delete.length;
    var done = 0;
    progress({ phase: 'download', done: 0, total: blockingTotal, totalVaultFiles: Object.keys(remote).length });

    var failures = [];
    var written = 0;
    await pool(blocking, transport.directDisabled ? PROXY_CONCURRENCY : CONCURRENCY, async function (item) {
      try {
        var bytes = await downloadItem(item, meta, dlOpts);
        var pair = await Promise.all([sha1Hex(bytes), writeBytesToStore(store, item.path, bytes)]);
        nextFiles[item.path] = { rev: item.rev, localSha1: pair[0] };
        written++;
      } catch (err) {
        failures.push({ path: item.path, error: (err && err.message) || String(err) });
      }
      done++;
      progress({ phase: 'download', done: done, total: blockingTotal, path: item.path });
    });

    var deleted = 0;
    await pool(plan.delete, CONCURRENCY, async function (path) {
      try {
        await store.deleteFile({ path: path });
        deleted++;
      } catch (err) {
        var msg = (err && err.message) || '';
        if ((err && err.code) !== 'ENOENT' && !/not found|no such/i.test(msg)) {
          failures.push({ path: path, error: msg });
        }
      }
      done++;
      progress({ phase: 'download', done: done, total: blockingTotal, path: path });
    });

    var complete = deferred.length === 0 && failures.length === 0;
    var nextState = {
      shareUrl: state.shareUrl,
      folderKey: meta.folderKey,
      name: meta.name,
      driveId: meta.driveId,
      itemId: meta.id,
      apiBase: meta.apiBase,
      shareToken: meta.shareToken,
      badgerToken: meta.badgerToken || '',
      badgerExpiryMs: meta.badgerExpiryMs || 0,
      resolvedAt: meta.resolvedAt || Date.now(),
      mode: meta.mode,
      syncedAt: Date.now(),
      complete: complete,
      files: nextFiles,
    };
    setVaultState(vaultId, nextState);

    return {
      written: written,
      deleted: deleted,
      unchanged: plan.unchanged.length,
      conflicts: plan.conflict,
      skipped: skipped,
      failures: failures,
      totalFiles: Object.keys(remote).length,
      complete: complete,
      deferred: deferred,
      pendingDirs: [],
      meta: buildMetaSnapshot(meta),
      state: nextState,
      transportStats: transport,
    };
  }

  function createPacedNotifier(store) {
    var queue = [];
    var seen = {};
    var timer = null;
    function hasNotify() {
      return store && typeof store.notifyChange === 'function';
    }
    function drainTick() {
      timer = null;
      if (!hasNotify()) {
        queue.length = 0;
        seen = {};
        return;
      }
      var count = Math.min(NOTIFY_BATCH_SIZE, queue.length);
      for (var i = 0; i < count; i++) {
        var p = queue.shift();
        delete seen[p];
        try { store.notifyChange(p); } catch (_) {}
      }
      if (queue.length) {
        timer = setTimeout(drainTick, NOTIFY_INTERVAL_MS);
      }
    }
    return {
      enqueue: function (path) {
        if (!hasNotify() || !path || seen[path]) return;
        seen[path] = true;
        queue.push(path);
        if (!timer) {
          timer = setTimeout(drainTick, NOTIFY_INTERVAL_MS);
        }
      },
      flushAll: function () {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (!hasNotify()) {
          queue.length = 0;
          seen = {};
          return;
        }
        while (queue.length) {
          var p = queue.shift();
          delete seen[p];
          try { store.notifyChange(p); } catch (_) {}
        }
      },
    };
  }

  function popSmallestPendingDir(pendingDirs) {
    if (!pendingDirs.length) return null;
    var bestIdx = 0;
    var bestDepth = String(pendingDirs[0].prefix || pendingDirs[0].path || '').split('/').length;
    var bestSize = pendingDirs[0].size || 0;
    for (var i = 1; i < pendingDirs.length; i++) {
      var d = pendingDirs[i];
      var depth = String(d.prefix || d.path || '').split('/').length;
      var sz = d.size || 0;
      if (depth < bestDepth || (depth === bestDepth && sz < bestSize)) {
        bestIdx = i;
        bestDepth = depth;
        bestSize = sz;
      }
    }
    var picked = pendingDirs[bestIdx];
    pendingDirs.splice(bestIdx, 1);
    return picked;
  }

  async function continueBackgroundSync(store, vaultId, deferredItems, meta, opts) {
    opts = opts || {};
    var items = Array.isArray(deferredItems) ? deferredItems.slice() : [];
    var pendingDirs = Array.isArray(opts.pendingDirs) ? opts.pendingDirs.slice() : [];
    var progress = opts.onProgress || function () {};
    var state = getVaultState(vaultId) || { shareUrl: '', files: {} };
    var filesMap = Object.assign({}, state.files || {});
    var failures = [];
    var listFailures = [];
    var skipped = [];
    var written = 0;
    var done = 0;
    var discoveredCount = 0;
    var transport = createTransportState(opts);
    var metaCopy = Object.assign({}, meta || {});

    if (!items.length && !pendingDirs.length) {
      state.complete = true;
      state.files = filesMap;
      setVaultState(vaultId, state);
      return {
        written: 0,
        failures: [],
        skipped: [],
        totalDiscovered: 0,
        complete: true,
        transportStats: transport,
      };
    }

    var highQ = [];
    var medQ = [];
    var lowQ = [];
    var enqueuedPaths = {};
    var listedDirIds = Object.assign({}, opts.listedDirIds || {});

    function enqueueFile(item) {
      if (!item || !item.path || enqueuedPaths[item.path]) return;
      if ((item.size || 0) > MAX_FILE_BYTES) {
        skipped.push(item.path);
        return;
      }
      var existing = readSyncedEntry(filesMap[item.path]);
      if (existing && existing.rev && existing.rev === item.rev) {
        return;
      }
      enqueuedPaths[item.path] = true;
      discoveredCount++;
      var p = priorityScore(item.path, item.size, opts.targetNote);
      if (p.tier <= 2) highQ.push(item);
      else if (p.tier === 3) medQ.push(item);
      else lowQ.push(item);
    }

    for (var ii = 0; ii < items.length; ii++) {
      enqueueFile(items[ii]);
    }
    for (var di = 0; di < pendingDirs.length; di++) {
      if (pendingDirs[di] && pendingDirs[di].id) {
        listedDirIds[pendingDirs[di].id] = true;
      }
    }

    var activeListWorkers = 0;
    var listingDone = (pendingDirs.length === 0);
    var consumerWaiters = [];
    function wakeConsumers() {
      while (consumerWaiters.length) {
        var r = consumerWaiters.shift();
        r();
      }
    }
    function popNextDownload() {
      if (highQ.length) return highQ.shift();
      if (medQ.length) return medQ.shift();
      if (lowQ.length) return lowQ.shift();
      return null;
    }

    var lastProgressAt = 0;
    function emitProgress(forceEmit, curPath) {
      var now = Date.now();
      if (!forceEmit && (now - lastProgressAt) < PROGRESS_INTERVAL_MS) return;
      lastProgressAt = now;
      progress({
        phase: 'background',
        done: done,
        total: discoveredCount,
        listing: !listingDone,
        path: curPath || '',
      });
    }

    var lastCheckpointAt = Date.now();
    var dirtySinceCheckpoint = 0;
    function saveCheckpoint(forceSave) {
      var now = Date.now();
      if (!forceSave && (dirtySinceCheckpoint === 0 || (now - lastCheckpointAt) < CHECKPOINT_INTERVAL_MS)) {
        return;
      }
      state.files = filesMap;
      state.syncedAt = now;
      if (metaCopy.badgerToken) state.badgerToken = metaCopy.badgerToken;
      if (metaCopy.badgerExpiryMs) state.badgerExpiryMs = metaCopy.badgerExpiryMs;
      setVaultState(vaultId, state);
      lastCheckpointAt = now;
      dirtySinceCheckpoint = 0;
    }

    function onLifecycleFlush() {
      saveCheckpoint(true);
    }
    var hasWindowEvents = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    var hasDocEvents = typeof document !== 'undefined' && typeof document.addEventListener === 'function';
    function onVisibilityChange() {
      if (document.visibilityState === 'hidden') saveCheckpoint(true);
    }
    if (hasWindowEvents) window.addEventListener('pagehide', onLifecycleFlush);
    if (hasDocEvents) document.addEventListener('visibilitychange', onVisibilityChange);

    var notifier = createPacedNotifier(store);
    var dlOpts = { fetchImpl: opts.fetchImpl, transport: transport, forceProxy: opts.forceProxy };

    emitProgress(true, '');

    try {
      var listingPromise = listingDone
        ? Promise.resolve()
        : new Promise(function (resolve) {
            var settled = false;
            var listConc = opts.listConcurrency || LIST_CONCURRENCY;
            function pump() {
              if (settled) return;
              if (activeListWorkers === 0 && pendingDirs.length === 0) {
                settled = true;
                listingDone = true;
                wakeConsumers();
                emitProgress(true, '');
                resolve();
                return;
              }
              while (activeListWorkers < listConc && pendingDirs.length > 0) {
                var job = popSmallestPendingDir(pendingDirs);
                activeListWorkers++;
                listFolderPages(metaCopy, job, opts, function (files, dirs) {
                  for (var f = 0; f < files.length; f++) {
                    enqueueFile(files[f]);
                  }
                  for (var d = 0; d < dirs.length; d++) {
                    if (!listedDirIds[dirs[d].id]) {
                      listedDirIds[dirs[d].id] = true;
                      pendingDirs.push(dirs[d]);
                    }
                  }
                  wakeConsumers();
                  emitProgress(false, job.prefix || job.path || '');
                }).then(function () {
                  activeListWorkers--;
                  pump();
                }, function (err) {
                  listFailures.push({
                    path: (job && (job.prefix || job.path)) || '/',
                    error: (err && err.message) || String(err),
                  });
                  activeListWorkers--;
                  pump();
                });
              }
            }
            pump();
          });

      var maxWorkers = opts.concurrency || BG_CONCURRENCY;
      var consumerRunners = [];
      for (var w = 0; w < maxWorkers; w++) {
        consumerRunners.push((async function (workerId) {
          while (true) {
            if (transport.directDisabled && workerId >= PROXY_CONCURRENCY) {
              break;
            }
            var item = popNextDownload();
            if (!item) {
              if (listingDone) break;
              await new Promise(function (resolve) { consumerWaiters.push(resolve); });
              continue;
            }
            try {
              var bytes = await downloadItem(item, metaCopy, dlOpts);
              var pair = await Promise.all([sha1Hex(bytes), writeBytesToStore(store, item.path, bytes)]);
              filesMap[item.path] = { rev: item.rev, localSha1: pair[0] };
              written++;
              dirtySinceCheckpoint++;
              notifier.enqueue(item.path);
            } catch (err) {
              failures.push({ path: item.path, error: (err && err.message) || String(err) });
            }
            done++;
            saveCheckpoint(false);
            emitProgress(false, item.path);
          }
        })(w));
      }

      await Promise.all([listingPromise, Promise.all(consumerRunners)]);
    } finally {
      if (hasWindowEvents) window.removeEventListener('pagehide', onLifecycleFlush);
      if (hasDocEvents) document.removeEventListener('visibilitychange', onVisibilityChange);
      notifier.flushAll();
    }

    var complete = failures.length === 0 && listFailures.length === 0;
    state.files = filesMap;
    state.syncedAt = Date.now();
    state.complete = complete;
    if (metaCopy.badgerToken) state.badgerToken = metaCopy.badgerToken;
    if (metaCopy.badgerExpiryMs) state.badgerExpiryMs = metaCopy.badgerExpiryMs;
    setVaultState(vaultId, state);
    emitProgress(true, '');

    return {
      written: written,
      failures: failures.concat(listFailures),
      skipped: skipped,
      totalDiscovered: discoveredCount,
      complete: complete,
      transportStats: transport,
    };
  }

  var api = {
    ROUTE_PREFIX: ROUTE_PREFIX,
    MAX_FILE_BYTES: MAX_FILE_BYTES,
    LIST_CONCURRENCY: LIST_CONCURRENCY,
    CONCURRENCY: CONCURRENCY,
    BG_CONCURRENCY: BG_CONCURRENCY,
    PROXY_CONCURRENCY: PROXY_CONCURRENCY,
    FULL_SYNC_MAX_FILES: FULL_SYNC_MAX_FILES,
    FULL_SYNC_MAX_BYTES: FULL_SYNC_MAX_BYTES,
    INITIAL_SYNC_MAX_FILES: INITIAL_SYNC_MAX_FILES,
    INITIAL_SYNC_MAX_BYTES: INITIAL_SYNC_MAX_BYTES,
    FAST_START_MAX_FILES: FAST_START_MAX_FILES,
    FAST_START_MAX_BYTES: FAST_START_MAX_BYTES,
    isOneDriveRoute: isOneDriveRoute,
    isAllowedShareHost: isAllowedShareHost,
    encodeNotePath: encodeNotePath,
    parseOneDriveUrl: parseOneDriveUrl,
    parseOneDriveLink: parseOneDriveLink,
    buildOneDriveShareUrl: buildOneDriveShareUrl,
    normalizeLookupKey: normalizeLookupKey,
    sanitizeEntryName: sanitizeEntryName,
    sha1Hex: sha1Hex,
    priorityScore: priorityScore,
    planSync: planSync,
    getVaultState: getVaultState,
    setVaultState: setVaultState,
    clearVaultState: clearVaultState,
    resolveShare: resolveShare,
    listTree: listTree,
    downloadItem: downloadItem,
    syncVault: syncVault,
    continueBackgroundSync: continueBackgroundSync,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (typeof window !== 'undefined') {
    window.__owOneDriveVault = api;
  }
})();
