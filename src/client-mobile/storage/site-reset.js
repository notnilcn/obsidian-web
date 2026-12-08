/**
 * site-reset.js — OPFS vault cleanup and full origin site-data wipe.
 *
 * Used by boot.js for URL-triggered `/onedrive/refresh`, `/onedrive/reset`,
 * `/onedrive/refresh-all`, `/github/refresh`, `/github/reset`, and
 * `/github/refresh-all` routes.
 *
 * Dual-mode IIFE (`window.__owSiteReset` in the browser, `module.exports` under
 * Node) with dependency injection on `opts` so every storage branch can be
 * unit-tested without a browser DOM.
 * Style follows client-mobile: ES5-compatible where possible, no `?.`, no `??`.
 */
(function () {
  'use strict';

  var KNOWN_STATIC_DBS = ['ow-folder-vaults', 'obsidian-cache', 'obsidian'];
  var DEFAULT_DEMO_ID = '0000demo0000demo';
  var DEFAULT_DB_DELETE_TIMEOUT_MS = 1500;

  function addUnique(list, seen, value) {
    if (typeof value !== 'string') return;
    var trimmed = value.trim();
    if (!trimmed || seen[trimmed]) return;
    seen[trimmed] = true;
    list.push(trimmed);
  }

  function extractVaultIdFromSelection(val) {
    if (typeof val !== 'string') return '';
    var s = val.trim();
    if (!s) return '';
    var slash = s.indexOf('/');
    return slash !== -1 ? s.slice(0, slash) : s;
  }

  function collectKnownVaultIds(ls, extraVaultIds) {
    var ids = [];
    var seen = {};

    addUnique(ids, seen, DEFAULT_DEMO_ID);

    if (Array.isArray(extraVaultIds)) {
      for (var e = 0; e < extraVaultIds.length; e++) {
        addUnique(ids, seen, extraVaultIds[e]);
      }
    }

    if (!ls || typeof ls.getItem !== 'function') {
      return ids;
    }

    try {
      var rawVaults = ls.getItem('obsidian-web:local-vaults');
      if (rawVaults) {
        var parsedVaults = JSON.parse(rawVaults);
        if (parsedVaults && typeof parsedVaults === 'object') {
          var vaultKeys = Object.keys(parsedVaults);
          for (var i = 0; i < vaultKeys.length; i++) {
            addUnique(ids, seen, vaultKeys[i]);
          }
        }
      }
    } catch (_) {}

    try {
      var rawKnown = ls.getItem('ow-known-vault-ids');
      if (rawKnown) {
        var knownArr = JSON.parse(rawKnown);
        if (Array.isArray(knownArr)) {
          for (var j = 0; j < knownArr.length; j++) {
            addUnique(ids, seen, knownArr[j]);
          }
        }
      }
    } catch (_) {}

    try {
      addUnique(ids, seen, ls.getItem('obsidian-web:lastVaultId'));
    } catch (_) {}

    try {
      addUnique(ids, seen, extractVaultIdFromSelection(ls.getItem('mobile-selected-vault')));
    } catch (_) {}

    try {
      if (typeof ls.length === 'number' && typeof ls.key === 'function') {
        var prefixes = ['ow-onedrive:', 'ow-github:', 'ow-sync:'];
        for (var k = 0; k < ls.length; k++) {
          var keyName = ls.key(k);
          if (typeof keyName !== 'string') continue;
          for (var p = 0; p < prefixes.length; p++) {
            if (keyName.indexOf(prefixes[p]) === 0) {
              addUnique(ids, seen, keyName.slice(prefixes[p].length));
            }
          }
        }
      }
    } catch (_) {}

    return ids;
  }

  function collectFallbackDbNames(vaultIds) {
    var names = [];
    var seen = {};
    for (var i = 0; i < KNOWN_STATIC_DBS.length; i++) {
      addUnique(names, seen, KNOWN_STATIC_DBS[i]);
    }
    if (Array.isArray(vaultIds)) {
      for (var j = 0; j < vaultIds.length; j++) {
        var id = typeof vaultIds[j] === 'string' ? vaultIds[j].trim() : '';
        if (!id) continue;
        addUnique(names, seen, 'ow-sync:' + id);
        addUnique(names, seen, id + '-cache');
        addUnique(names, seen, id + '-webview');
        addUnique(names, seen, id + '-backup');
        addUnique(names, seen, id + '-sync');
      }
    }
    return names;
  }

  function deleteIndexedDb(idb, name, timeoutMs) {
    if (!idb || typeof idb.deleteDatabase !== 'function' || !name) {
      return Promise.resolve({ name: name, status: 'error' });
    }
    var ms = (typeof timeoutMs === 'number' && timeoutMs > 0) ? timeoutMs : DEFAULT_DB_DELETE_TIMEOUT_MS;
    return new Promise(function (resolve) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        resolve({ name: name, status: 'timeout' });
      }, ms);

      function finish(status, err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        var res = { name: name, status: status };
        if (err) res.error = String((err && err.message) || err);
        resolve(res);
      }

      try {
        var req = idb.deleteDatabase(name);
        if (!req || typeof req !== 'object') {
          finish('deleted');
          return;
        }
        req.onsuccess = function () { finish('deleted'); };
        req.onerror = function () { finish('error', req.error || 'deleteDatabase error'); };
        req.onblocked = function () { finish('blocked'); };
      } catch (err) {
        finish('error', err);
      }
    });
  }

  function isNotFoundError(err) {
    if (!err) return false;
    if (err.name === 'NotFoundError' || err.code === 'ENOENT') return true;
    return /not found|no such/i.test(String(err.message || ''));
  }

  async function clearVaultOpfs(vaultId, opts) {
    opts = opts || {};
    var nav = Object.prototype.hasOwnProperty.call(opts, 'navigator')
      ? opts.navigator
      : (typeof navigator !== 'undefined' ? navigator : null);

    if (!vaultId || !nav || !nav.storage || typeof nav.storage.getDirectory !== 'function') {
      return { removed: false };
    }

    try {
      var root = await nav.storage.getDirectory();
      if (!root || typeof root.getDirectoryHandle !== 'function') {
        return { removed: false };
      }
      var vaults = await root.getDirectoryHandle('vaults', { create: false });
      if (!vaults || typeof vaults.removeEntry !== 'function') {
        return { removed: false };
      }
      await vaults.removeEntry(String(vaultId), { recursive: true });
      return { removed: true };
    } catch (err) {
      if (isNotFoundError(err)) {
        return { removed: false };
      }
      return { removed: false, error: String((err && err.message) || err) };
    }
  }

  async function deleteVaultIndexedDbs(vaultId, opts) {
    opts = opts || {};
    var idb = Object.prototype.hasOwnProperty.call(opts, 'indexedDB')
      ? opts.indexedDB
      : (typeof indexedDB !== 'undefined' ? indexedDB : null);

    if (!vaultId || !idb || typeof idb.deleteDatabase !== 'function') {
      return { deleted: [] };
    }

    var id = String(vaultId);
    var names = [
      id + '-cache',
      id + '-webview',
      id + '-backup',
      id + '-sync',
      'ow-sync:' + id,
    ];
    var results = await Promise.all(names.map(function (name) {
      return deleteIndexedDb(idb, name, opts.dbDeleteTimeoutMs);
    }));
    var deleted = [];
    for (var i = 0; i < results.length; i++) {
      if (results[i].status === 'deleted') {
        deleted.push(results[i].name);
      }
    }
    return { deleted: deleted };
  }

  async function collectOpfsEntryNames(root) {
    var names = [];
    if (typeof root.entries === 'function') {
      var iter = root.entries();
      while (true) {
        var step = await iter.next();
        if (step.done) break;
        var entry = step.value;
        var name = Array.isArray(entry) ? entry[0] : entry;
        if (typeof name === 'string' && name) names.push(name);
      }
      return names;
    }
    if (typeof root.keys === 'function') {
      var keyIter = root.keys();
      while (true) {
        var kStep = await keyIter.next();
        if (kStep.done) break;
        if (typeof kStep.value === 'string' && kStep.value) names.push(kStep.value);
      }
      return names;
    }
    return names;
  }

  async function wipeAllSiteData(opts) {
    opts = opts || {};
    var nav = Object.prototype.hasOwnProperty.call(opts, 'navigator')
      ? opts.navigator
      : (typeof navigator !== 'undefined' ? navigator : null);
    var ls = Object.prototype.hasOwnProperty.call(opts, 'localStorage')
      ? opts.localStorage
      : (typeof localStorage !== 'undefined' ? localStorage : null);
    var ss = Object.prototype.hasOwnProperty.call(opts, 'sessionStorage')
      ? opts.sessionStorage
      : (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
    var idb = Object.prototype.hasOwnProperty.call(opts, 'indexedDB')
      ? opts.indexedDB
      : (typeof indexedDB !== 'undefined' ? indexedDB : null);
    var cacheApi = Object.prototype.hasOwnProperty.call(opts, 'caches')
      ? opts.caches
      : (typeof caches !== 'undefined' ? caches : null);

    var summary = {
      opfsRemoved: [],
      localStorageCleared: false,
      sessionStorageCleared: false,
      indexedDbDeleted: [],
      cachesDeleted: [],
      serviceWorkersUnregistered: 0,
      errors: [],
    };

    // 1. Collect known vault IDs BEFORE clearing localStorage so fallback
    //    IndexedDB deletion covers browsers without indexedDB.databases().
    var vaultIds = collectKnownVaultIds(ls, opts.extraVaultIds);

    // 2. OPFS root entries (recursive removeEntry for every entry).
    if (nav && nav.storage && typeof nav.storage.getDirectory === 'function') {
      try {
        var root = await nav.storage.getDirectory();
        if (root && typeof root.removeEntry === 'function') {
          var opfsNames = await collectOpfsEntryNames(root);
          for (var i = 0; i < opfsNames.length; i++) {
            try {
              await root.removeEntry(opfsNames[i], { recursive: true });
              summary.opfsRemoved.push(opfsNames[i]);
            } catch (opfsEntryErr) {
              summary.errors.push('OPFS remove ' + opfsNames[i] + ': ' + String((opfsEntryErr && opfsEntryErr.message) || opfsEntryErr));
            }
          }
        }
      } catch (opfsErr) {
        summary.errors.push('OPFS wipe: ' + String((opfsErr && opfsErr.message) || opfsErr));
      }
    }

    // 3. localStorage & sessionStorage.
    if (ls && typeof ls.clear === 'function') {
      try {
        ls.clear();
        summary.localStorageCleared = true;
      } catch (lsErr) {
        summary.errors.push('localStorage.clear: ' + String((lsErr && lsErr.message) || lsErr));
      }
    }

    if (ss && typeof ss.clear === 'function') {
      try {
        ss.clear();
        summary.sessionStorageCleared = true;
      } catch (ssErr) {
        summary.errors.push('sessionStorage.clear: ' + String((ssErr && ssErr.message) || ssErr));
      }
    }

    // 4. IndexedDB databases (enumerated via databases() + fallback known DBs).
    if (idb && typeof idb.deleteDatabase === 'function') {
      var dbNames = collectFallbackDbNames(vaultIds);
      var dbSeen = {};
      for (var d = 0; d < dbNames.length; d++) dbSeen[dbNames[d]] = true;

      if (typeof idb.databases === 'function') {
        try {
          var dbs = await idb.databases();
          if (Array.isArray(dbs)) {
            for (var b = 0; b < dbs.length; b++) {
              if (dbs[b] && typeof dbs[b].name === 'string') {
                addUnique(dbNames, dbSeen, dbs[b].name);
              }
            }
          }
        } catch (idbListErr) {
          summary.errors.push('indexedDB.databases: ' + String((idbListErr && idbListErr.message) || idbListErr));
        }
      }

      var idbResults = await Promise.all(dbNames.map(function (dbName) {
        return deleteIndexedDb(idb, dbName, opts.dbDeleteTimeoutMs);
      }));
      for (var r = 0; r < idbResults.length; r++) {
        if (idbResults[r].status === 'deleted') {
          summary.indexedDbDeleted.push(idbResults[r].name);
        } else if (idbResults[r].status === 'error' || idbResults[r].status === 'timeout') {
          summary.errors.push('indexedDB.deleteDatabase ' + idbResults[r].name + ': ' + (idbResults[r].error || idbResults[r].status));
        }
      }
    }

    // 5. Cache Storage.
    if (cacheApi && typeof cacheApi.keys === 'function' && typeof cacheApi.delete === 'function') {
      try {
        var cacheKeys = await cacheApi.keys();
        if (Array.isArray(cacheKeys)) {
          for (var c = 0; c < cacheKeys.length; c++) {
            var ck = cacheKeys[c];
            try {
              var deleted = await cacheApi.delete(ck);
              if (deleted !== false) summary.cachesDeleted.push(ck);
            } catch (cacheDelErr) {
              summary.errors.push('caches.delete ' + ck + ': ' + String((cacheDelErr && cacheDelErr.message) || cacheDelErr));
            }
          }
        }
      } catch (cachesErr) {
        summary.errors.push('caches.keys: ' + String((cachesErr && cachesErr.message) || cachesErr));
      }
    }

    // 6. Service Worker registrations.
    if (nav && nav.serviceWorker && typeof nav.serviceWorker.getRegistrations === 'function') {
      try {
        var regs = await nav.serviceWorker.getRegistrations();
        if (Array.isArray(regs)) {
          for (var s = 0; s < regs.length; s++) {
            var reg = regs[s];
            if (!reg || typeof reg.unregister !== 'function') continue;
            try {
              var ok = await reg.unregister();
              if (ok !== false) summary.serviceWorkersUnregistered++;
            } catch (swUnregErr) {
              summary.errors.push('serviceWorker.unregister: ' + String((swUnregErr && swUnregErr.message) || swUnregErr));
            }
          }
        }
      } catch (swErr) {
        summary.errors.push('serviceWorker.getRegistrations: ' + String((swErr && swErr.message) || swErr));
      }
    }

    return summary;
  }

  var api = {
    KNOWN_STATIC_DBS: KNOWN_STATIC_DBS,
    collectKnownVaultIds: collectKnownVaultIds,
    collectFallbackDbNames: collectFallbackDbNames,
    clearVaultOpfs: clearVaultOpfs,
    deleteVaultIndexedDbs: deleteVaultIndexedDbs,
    wipeAllSiteData: wipeAllSiteData,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (typeof window !== 'undefined') {
    window.__owSiteReset = api;
  }
})();
