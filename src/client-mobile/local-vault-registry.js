/**
 * local-vault-registry.js
 *
 * Browser-side registry of "local" vaults (OPFS-backed, no server round-trip)
 * — as opposed to "server" vaults which live in the server's registry and
 * are served over /api/fs. Backed by localStorage so it persists across
 * reloads without any server involvement.
 *
 * Lives in `client-mobile/` — consumed exclusively by the mobile runtime
 * (index.html, new-local.html, capacitor-shim.js, boot.js,
 * folder-handle-store.js). The desktop runtime does not use `__owLocalVaults`
 * at all. Relocated here from `client/` in slice relocate-registry (epic
 * mobile-first) to decouple the mobile runtime from the desktop tree.
 *
 * See docs/plans/local-vaults-implementation.md → Phase 2a,
 * docs/plans/opfs-wire.md → §4 Commit 0.
 *
 * `create(name, opts)` accepts an optional `opts.id` (docs/plans/seed-demo.md
 * §3א) — a fixed id, used by the lazy Demo vault (ensureDemo, boot.js) so
 * repeated boots resolve to the SAME OPFS-backed vault instead of minting a
 * new one every time. Existing callers that omit `opts.id` are unaffected
 * (falls back to `uuid()`, today's behavior — brief §6 risk).
 *
 * No browser/DOM deps beyond `localStorage`/`crypto` (both global, not
 * `window.`-qualified, so a Node/bun test can polyfill them on `global`
 * before requiring this module — same pattern as bootstrap-lookup.js).
 * Attaches to window.__owLocalVaults in the browser; module.exports under
 * node:test/bun test.
 */
(function () {
  'use strict';

  var KEY = 'obsidian-web:local-vaults';

  function load() {
    try {
      return JSON.parse(localStorage.getItem(KEY) || '{}');
    } catch (_) {
      return {};
    }
  }

  function save(map) {
    localStorage.setItem(KEY, JSON.stringify(map));
  }

  function uuid() {
    var arr = new Uint8Array(8);
    crypto.getRandomValues(arr);
    return Array.from(arr).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }

  // storageOf(entry) — WHERE the bytes live, as opposed to `type`, which says
  // where the content CAME FROM and which actions apply to it. The two were
  // one field until a GitHub repository could be cloned into a picked
  // directory ('github' + 'folder'), a combination a single string cannot
  // express. Derived, never stored, for every entry written before the field
  // existed: `type:'folder'` has always meant a picked directory, everything
  // else has always meant OPFS — so an old registry needs no migration.
  function storageOf(v) {
    if (v && v.storage) return v.storage;
    return (v && v.type === 'folder') ? 'folder' : 'opfs';
  }

  function cleanDeviceSegments(str) {
    var raw = String(str || '').split(/[\\/]+/);
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var seg = raw[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') return null;
      out.push(seg);
    }
    return out;
  }

  // Fallback mirror of device-folder-link.js's normalizeDevicePath so
  // findByDevicePath works identically even when loaded standalone in tests
  // without device-folder-link.js attached to window.
  function normalizeDevicePathKey(p) {
    if (typeof window !== 'undefined' && window.__owDeviceFolderLink &&
        typeof window.__owDeviceFolderLink.normalizeDevicePath === 'function') {
      return window.__owDeviceFolderLink.normalizeDevicePath(p);
    }
    if (typeof p !== 'string') return null;
    var s = p.trim();
    if (!s) return null;
    if ((s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') ||
        (s.charAt(0) === '\'' && s.charAt(s.length - 1) === '\'')) {
      s = s.slice(1, -1).trim();
      if (!s) return null;
    }
    if (/[\x00-\x1f]/.test(s)) return null;
    if (/^\\\\\?\\unc\\/i.test(s)) {
      s = '\\\\' + s.slice(8);
    } else if (/^\\\\\?\\([A-Za-z]:)/.test(s)) {
      s = s.slice(4);
    }
    if (/^(?:\\{2,}|\/{2,})/.test(s)) {
      var uncSegs = cleanDeviceSegments(s.replace(/^[\\/]+/, ''));
      if (!uncSegs || !uncSegs.length) return null;
      if (/^[A-Za-z]:$/.test(uncSegs[0])) {
        var dRest = uncSegs.slice(1);
        return (dRest.length ? (uncSegs[0] + '\\' + dRest.join('\\')) : (uncSegs[0] + '\\')).toLowerCase();
      }
      if (uncSegs.length < 2 || /:/.test(uncSegs[0])) return null;
      return ('\\\\' + uncSegs.join('\\')).toLowerCase();
    }
    var driveCand = s.replace(/^[\\/](?=[A-Za-z]:(?:[\\/]|$))/, '');
    var m = driveCand.match(/^([A-Za-z]):(?:[\\/](.*))?$/);
    if (m) {
      var wRest = cleanDeviceSegments(m[2] || '');
      if (!wRest) return null;
      return (wRest.length ? (m[1] + ':\\' + wRest.join('\\')) : (m[1] + ':\\')).toLowerCase();
    }
    var pSegs = cleanDeviceSegments(s);
    if (!pSegs || !pSegs.length) return null;
    return '/' + pSegs.join('/');
  }

  function normalizeOneDriveKey(val) {
    if (typeof window !== 'undefined' && window.__owOneDriveVault &&
        typeof window.__owOneDriveVault.normalizeLookupKey === 'function') {
      return window.__owOneDriveVault.normalizeLookupKey(val);
    }
    if (typeof val !== 'string') return null;
    var s = val.trim();
    if (!s) return null;
    if (/^https?:\/{1,2}/i.test(s) || /^(?:1drv\.ms|onedrive\.live\.com|(?:www\.)?onedrive\.com)(?:\/|\?|$)/i.test(s)) {
      if (/^https:\/(?!\/)/i.test(s)) s = 'https://' + s.slice(7);
      else if (/^http:\/(?!\/)/i.test(s)) s = 'https://' + s.slice(6);
      else if (/^http:\/\//i.test(s)) s = 'https://' + s.slice(7);
      else if (!/^https:\/\//i.test(s)) s = 'https://' + s;
      try {
        var u = new URL(s);
        return 'https://' + u.hostname.toLowerCase() + u.pathname + u.search;
      } catch (_) {
        return s;
      }
    }
    return s;
  }

  function toEntry(id, v) {
    var out = {
      id: id,
      name: v.name,
      createdAt: v.createdAt,
      type: v.type || 'local',
      storage: storageOf(v),
    };
    if (typeof v.devicePath === 'string' && v.devicePath) {
      out.devicePath = v.devicePath;
    }
    if (typeof v.onedriveUrl === 'string' && v.onedriveUrl) {
      out.onedriveUrl = v.onedriveUrl;
    }
    if (typeof v.onedriveKey === 'string' && v.onedriveKey) {
      out.onedriveKey = v.onedriveKey;
    }
    return out;
  }

  var api = {
    list: function () {
      var map = load();
      return Object.entries(map)
        .map(function (entry) {
          return toEntry(entry[0], entry[1]);
        })
        .sort(function (a, b) { return b.createdAt - a.createdAt; });
    },
    get: function (id) {
      var map = load();
      var v = map[id];
      if (!v) return null;
      var out = { name: v.name, createdAt: v.createdAt, type: v.type || 'local', storage: storageOf(v) };
      if (typeof v.devicePath === 'string' && v.devicePath) {
        out.devicePath = v.devicePath;
      }
      if (typeof v.onedriveUrl === 'string' && v.onedriveUrl) {
        out.onedriveUrl = v.onedriveUrl;
      }
      if (typeof v.onedriveKey === 'string' && v.onedriveKey) {
        out.onedriveKey = v.onedriveKey;
      }
      return out;
    },
    has: function (id) {
      return !!this.get(id);
    },
    // opts.id (seed-demo §3א): fixed id, used by the lazy Demo vault so
    // repeated ensureDemo() calls resolve to the same vault instead of
    // minting a new uuid every time. Falls back to uuid() when omitted —
    // zero behavior change for existing callers (create-vault interceptor,
    // folder-vault flow), brief §6 risk.
    // opts.storage ('folder') — only needed when it does NOT follow from the
    // type: a 'github' vault cloned into a picked directory rather than into
    // OPFS. Omitted, storageOf() derives it, so no existing caller changes.
    // opts.devicePath — canonical local/UNC folder path linked via /on-this-device/.
    create: function (name, opts) {
      var map = load();
      var id = (opts && opts.id) || uuid();
      map[id] = { name: name || 'Untitled', createdAt: Date.now(), type: (opts && opts.type) || 'local' };
      if (opts && opts.storage) map[id].storage = opts.storage;
      if (opts && typeof opts.devicePath === 'string' && opts.devicePath) {
        map[id].devicePath = String(opts.devicePath);
      }
      if (opts && typeof opts.onedriveUrl === 'string' && opts.onedriveUrl) {
        map[id].onedriveUrl = String(opts.onedriveUrl);
      }
      if (opts && typeof opts.onedriveKey === 'string' && opts.onedriveKey) {
        map[id].onedriveKey = String(opts.onedriveKey);
      }
      save(map);
      var out = { id: id, name: map[id].name, type: map[id].type, storage: storageOf(map[id]) };
      if (map[id].devicePath) out.devicePath = map[id].devicePath;
      if (map[id].onedriveUrl) out.onedriveUrl = map[id].onedriveUrl;
      if (map[id].onedriveKey) out.onedriveKey = map[id].onedriveKey;
      return out;
    },
    setDevicePath: function (id, devicePath) {
      var map = load();
      if (!map[id]) return false;
      if (typeof devicePath === 'string' && devicePath) {
        map[id].devicePath = String(devicePath);
      } else {
        delete map[id].devicePath;
      }
      save(map);
      return true;
    },
    findByDevicePath: function (devicePath) {
      var target = normalizeDevicePathKey(devicePath);
      if (!target) return null;
      var entries = this.list();
      var fallback = null;
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        if (!entry.devicePath) continue;
        if (normalizeDevicePathKey(entry.devicePath) === target) {
          if (entry.storage === 'folder') return entry;
          if (!fallback) fallback = entry;
        }
      }
      return fallback;
    },
    setOneDriveMeta: function (id, meta) {
      var map = load();
      if (!map[id]) return false;
      var m = meta || {};
      if (Object.prototype.hasOwnProperty.call(m, 'url')) {
        if (typeof m.url === 'string' && m.url) map[id].onedriveUrl = String(m.url);
        else delete map[id].onedriveUrl;
      }
      if (Object.prototype.hasOwnProperty.call(m, 'key')) {
        if (typeof m.key === 'string' && m.key) map[id].onedriveKey = String(m.key);
        else delete map[id].onedriveKey;
      }
      save(map);
      return true;
    },
    findByOneDrive: function (urlOrKey) {
      var target = normalizeOneDriveKey(urlOrKey);
      if (!target) return null;
      var entries = this.list();
      var fallback = null;
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        var matchUrl = entry.onedriveUrl && normalizeOneDriveKey(entry.onedriveUrl) === target;
        var matchKey = entry.onedriveKey && normalizeOneDriveKey(entry.onedriveKey) === target;
        if (matchUrl || matchKey) {
          if (entry.type === 'onedrive') return entry;
          if (!fallback) fallback = entry;
        }
      }
      return fallback;
    },
    rename: function (id, name) {
      var map = load();
      if (!map[id]) return false;
      map[id].name = name;
      save(map);
      return true;
    },
    remove: function (id) {
      var map = load();
      if (!map[id]) return false;
      delete map[id];
      save(map);
      // Note: caller is responsible for deleting OPFS content too — this
      // milestone only clears the registry entry (see brief §9 Q2).
      return true;
    },
    // vaultPath(id, name) — docs/plans/electron-shim-foundation.md §3.4.
    // Two-argument signature ON PURPOSE, not "take a vault object": list()
    // returns {id,name,...} but get(id) does NOT return id back — a caller
    // tempted to write vaultPath(get(id)) would silently get
    // '/ow/undefined/Demo'. Callers must carry the id themselves (they
    // always already have it — it's how they looked the vault up).
    vaultPath: function (id, name) {
      return '/ow/' + id + '/' + (name || id);
    },
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (typeof window !== 'undefined') {
    window.__owLocalVaults = api;
  }
})();
