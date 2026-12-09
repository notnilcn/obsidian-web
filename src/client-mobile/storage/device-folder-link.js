/**
 * device-folder-link.js — local folder & UNC network drive deep-link parser,
 * normalizer, and URL builder.
 *
 * Allows opening local folders (Windows drive paths, POSIX paths) and Windows
 * UNC network shares (\\server\share\...) via shareable URLs of the form:
 *   /vault/<drive>/<path...>[?note=<notePath>]
 *   /vault/unc/<server>/<share>/<path...>[?note=<notePath>]
 *   /vault/<posix-path...>[?note=<notePath>]
 *   /vault?path=<path-to-vault>[&note=<notePath>]
 *
 * Legacy /on-this-device/<path> URLs are also supported and normalized onto
 * the same path representation.
 *
 * Pure module (no DOM dependencies beyond URLSearchParams; safe under node:test
 * and in the browser). Attaches to window.__owDeviceFolderLink in the browser;
 * module.exports under CommonJS.
 * Style follows the rest of client-mobile: ES5-compatible IIFE, no `?.`, no `??`.
 */
(function () {
  'use strict';

  var ROUTE_PREFIX = '/on-this-device';
  var VAULT_PREFIX = '/vault';

  function isDeviceFolderRoute(pathname) {
    if (typeof pathname !== 'string') return false;
    return pathname === ROUTE_PREFIX || pathname.indexOf(ROUTE_PREFIX + '/') === 0;
  }

  function isVaultRoute(pathname) {
    if (typeof pathname !== 'string') return false;
    return pathname === VAULT_PREFIX || pathname.indexOf(VAULT_PREFIX + '/') === 0;
  }

  function encodeNotePath(note) {
    var segs = String(note || '').split('/');
    var out = [];
    for (var i = 0; i < segs.length; i++) {
      if (segs[i]) out.push(encodeURIComponent(segs[i]));
    }
    return out.join('/');
  }

  function splitCleanSegments(str) {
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

  function buildWindowsDriveResult(driveLetter, restSegments) {
    var drive = driveLetter.toUpperCase();
    var displayPath = restSegments.length
      ? (drive + ':\\' + restSegments.join('\\'))
      : (drive + ':\\');
    return {
      kind: 'windows',
      isUnc: false,
      server: null,
      share: null,
      segments: [drive + ':'].concat(restSegments),
      displayPath: displayPath,
      normalizedPath: displayPath.toLowerCase(),
      name: restSegments.length ? restSegments[restSegments.length - 1] : (drive + ':'),
    };
  }

  function parseDevicePath(rawPath) {
    if (typeof rawPath !== 'string') return null;
    var s = rawPath.trim();
    if (!s) return null;

    if ((s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') ||
        (s.charAt(0) === '\'' && s.charAt(s.length - 1) === '\'')) {
      s = s.slice(1, -1).trim();
      if (!s) return null;
    }

    // Reject ASCII control characters including NUL.
    if (/[\x00-\x1f]/.test(s)) return null;

    // Extended-length Windows prefixes: \\?\UNC\server\share and \\?\C:\...
    if (/^\\\\\?\\unc\\/i.test(s)) {
      s = '\\\\' + s.slice(8);
    } else if (/^\\\\\?\\([A-Za-z]:)/.test(s)) {
      s = s.slice(4);
    }

    // UNC network drive path: starts with 2+ backslashes or 2+ forward slashes.
    if (/^(?:\\{2,}|\/{2,})/.test(s)) {
      var uncBody = s.replace(/^[\\/]+/, '');
      var uncSegs = splitCleanSegments(uncBody);
      if (!uncSegs || !uncSegs.length) return null;

      // Guard against //C:/Users/alice/vault being misclassified as UNC.
      if (/^[A-Za-z]:$/.test(uncSegs[0])) {
        return buildWindowsDriveResult(uncSegs[0].charAt(0), uncSegs.slice(1));
      }

      if (uncSegs.length < 2) return null;
      if (/:/.test(uncSegs[0])) return null;

      var uncDisplay = '\\\\' + uncSegs.join('\\');
      return {
        kind: 'unc',
        isUnc: true,
        server: uncSegs[0],
        share: uncSegs[1],
        segments: uncSegs,
        displayPath: uncDisplay,
        normalizedPath: uncDisplay.toLowerCase(),
        name: uncSegs[uncSegs.length - 1],
      };
    }

    // Strip a single leading slash before a Windows drive letter (/C:/path).
    var driveCandidate = s.replace(/^[\\/](?=[A-Za-z]:(?:[\\/]|$))/, '');
    var driveMatch = driveCandidate.match(/^([A-Za-z]):(?:[\\/](.*))?$/);
    if (driveMatch) {
      var restSegs = splitCleanSegments(driveMatch[2] || '');
      if (!restSegs) return null;
      return buildWindowsDriveResult(driveMatch[1], restSegs);
    }

    // POSIX / generic path.
    var posixSegs = splitCleanSegments(s);
    if (!posixSegs || !posixSegs.length) return null;
    var posixDisplay = '/' + posixSegs.join('/');
    return {
      kind: 'posix',
      isUnc: false,
      server: null,
      share: null,
      segments: posixSegs,
      displayPath: posixDisplay,
      normalizedPath: posixDisplay,
      name: posixSegs[posixSegs.length - 1],
    };
  }

  function decodePathString(str) {
    var parts = String(str || '').split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      try {
        out.push(decodeURIComponent(parts[i]));
      } catch (_) {
        return null;
      }
    }
    return out.join('/');
  }

  function parseDeviceFolderLink(pathname, search) {
    if (!isDeviceFolderRoute(pathname)) return null;

    var queryPath = '';
    var rawNote = '';
    try {
      var params = new URLSearchParams(String(search || ''));
      queryPath = params.get('path') || '';
      rawNote = params.get('note') || '';
    } catch (_) { /* ignore malformed query */ }

    var noteSegs = [];
    if (rawNote) {
      var rawNoteParts = String(rawNote).split('/');
      for (var n = 0; n < rawNoteParts.length; n++) {
        if (rawNoteParts[n]) noteSegs.push(rawNoteParts[n]);
      }
    }
    var note = noteSegs.join('/');
    var encodedNote = encodeNotePath(note);

    var rest = pathname.slice(ROUTE_PREFIX.length);
    var parsed = null;

    if (rest === '' || rest === '/') {
      if (!queryPath) return null;
      parsed = parseDevicePath(queryPath);
      return parsed ? Object.assign({}, parsed, { note: note, encodedNote: encodedNote }) : null;
    }

    var afterSlash = rest.slice(1);
    if (afterSlash.charAt(0) === '/' || afterSlash.charAt(0) === '\\') {
      // e.g. /on-this-device///server/share/vault, /on-this-device//server/share/vault,
      // /on-this-device/\\server\share\vault, or /on-this-device//C:/vault
      var body = afterSlash.replace(/^[\\/]+/, '');
      if (!body) return null;
      var decoded = decodePathString(body);
      if (decoded === null) return null;
      if (/^[A-Za-z]:(?:[\\/]|$)/.test(decoded)) {
        parsed = parseDevicePath(decoded);
      } else {
        parsed = parseDevicePath('\\\\' + decoded);
      }
    } else {
      var rawSegs = afterSlash.split('/');
      var decodedSegs = [];
      for (var i = 0; i < rawSegs.length; i++) {
        try {
          decodedSegs.push(decodeURIComponent(rawSegs[i]));
        } catch (_) {
          return null;
        }
      }
      var decodedJoined = decodedSegs.join('/');

      if (/^(?:\\\\|\/\/)/.test(decodedJoined)) {
        // /on-this-device/%5C%5Cserver%5Cshare%5Cvault or %2F%2Fserver%2Fshare%2Fvault
        parsed = parseDevicePath(decodedJoined);
      } else if (/^unc$/i.test(decodedSegs[0])) {
        // /on-this-device/unc/<server>/<share>[/<subpath...>]
        if (decodedSegs.length < 3) return null;
        parsed = parseDevicePath('\\\\' + decodedSegs.slice(1).join('\\'));
      } else {
        parsed = parseDevicePath(decodedJoined);
      }
    }

    if (!parsed) return null;
    return Object.assign({}, parsed, { note: note, encodedNote: encodedNote });
  }

  function normalizeDevicePath(rawPath) {
    var p = parseDevicePath(rawPath);
    return p ? p.normalizedPath : null;
  }

  function extractVaultName(rawPath) {
    var p = parseDevicePath(rawPath);
    return p ? p.name : null;
  }

  function buildDeviceFolderUrl(devicePath, note) {
    var p = parseDevicePath(devicePath);
    if (!p) return null;

    var url;
    if (p.kind === 'unc') {
      var uncParts = [];
      for (var i = 0; i < p.segments.length; i++) {
        uncParts.push(encodeURIComponent(p.segments[i]));
      }
      url = ROUTE_PREFIX + '/unc/' + uncParts.join('/');
    } else if (p.kind === 'windows') {
      var winParts = [];
      for (var j = 1; j < p.segments.length; j++) {
        winParts.push(encodeURIComponent(p.segments[j]));
      }
      url = ROUTE_PREFIX + '/' + p.segments[0] + (winParts.length ? '/' + winParts.join('/') : '');
    } else {
      // A POSIX path whose top-level directory is literally named "unc" (case-insensitive)
      // would collide with the /on-this-device/unc/<server>/<share> route if emitted in the
      // path; use ?path= so it round-trips unambiguously as POSIX.
      if (/^unc$/i.test(p.segments[0])) {
        url = ROUTE_PREFIX + '?path=' + encodeURIComponent(p.displayPath);
      } else {
        var posixParts = [];
        for (var k = 0; k < p.segments.length; k++) {
          posixParts.push(encodeURIComponent(p.segments[k]));
        }
        url = ROUTE_PREFIX + '/' + posixParts.join('/');
      }
    }

    if (note) {
      var encNote = encodeNotePath(note);
      if (encNote) {
        url += (url.indexOf('?') === -1 ? '?note=' : '&note=') + encNote;
      }
    }
    return url;
  }

  function looksLikeVaultHashId(seg) {
    return /^[0-9a-f]{16}$/i.test(seg) || seg === '0000demo0000demo';
  }

  function parseVaultFolderLink(pathname, search, opts) {
    if (!isVaultRoute(pathname)) return null;

    var isKnownVaultId = (opts && typeof opts.isKnownVaultId === 'function')
      ? opts.isKnownVaultId
      : function () { return false; };

    var queryPath = '';
    var rawNote = '';
    try {
      var params = new URLSearchParams(String(search || ''));
      queryPath = params.get('path') || '';
      rawNote = params.get('note') || '';
    } catch (_) { /* ignore malformed query */ }

    var noteSegs = [];
    if (rawNote) {
      var rawNoteParts = String(rawNote).split('/');
      for (var n = 0; n < rawNoteParts.length; n++) {
        if (rawNoteParts[n]) noteSegs.push(rawNoteParts[n]);
      }
    }
    var note = noteSegs.join('/');
    var encodedNote = encodeNotePath(note);

    var rest = pathname.slice(VAULT_PREFIX.length);
    var parsed = null;

    if (rest === '' || rest === '/') {
      if (!queryPath) return null;
      parsed = parseDevicePath(queryPath);
      return parsed ? Object.assign({}, parsed, { note: note, encodedNote: encodedNote }) : null;
    }

    var afterSlash = rest.slice(1);
    if (afterSlash.charAt(0) === '/' || afterSlash.charAt(0) === '\\') {
      var body = afterSlash.replace(/^[\\/]+/, '');
      if (!body) return null;
      var decoded = decodePathString(body);
      if (decoded === null) return null;
      if (/^[A-Za-z]:(?:[\\/]|$)/.test(decoded)) {
        parsed = parseDevicePath(decoded);
      } else {
        parsed = parseDevicePath('\\\\' + decoded);
      }
      if (!parsed) return null;
      return Object.assign({}, parsed, { note: note, encodedNote: encodedNote });
    }

    var rawSegs = afterSlash.split('/');
    var decodedSegs = [];
    for (var i = 0; i < rawSegs.length; i++) {
      try {
        decodedSegs.push(decodeURIComponent(rawSegs[i]));
      } catch (_) {
        return null;
      }
    }
    while (decodedSegs.length && decodedSegs[decodedSegs.length - 1] === '') {
      decodedSegs.pop();
    }
    if (!decodedSegs.length) return null;

    var firstSeg = decodedSegs[0];
    var decodedJoined = decodedSegs.join('/');

    if (/^(?:\\\\|\/\/)/.test(decodedJoined)) {
      parsed = parseDevicePath(decodedJoined);
    } else if (/^unc$/i.test(firstSeg)) {
      if (isKnownVaultId(firstSeg)) return null;
      if (decodedSegs.length < 3) return null;
      parsed = parseDevicePath('\\\\' + decodedSegs.slice(1).join('\\'));
    } else if (/^[A-Za-z]:(?:[\\/]|$)/.test(firstSeg)) {
      parsed = parseDevicePath(decodedJoined);
    } else if (/^[A-Za-z]$/.test(firstSeg)) {
      if (isKnownVaultId(firstSeg)) return null;
      var restWin = decodedSegs.slice(1).join('/');
      parsed = parseDevicePath(firstSeg + ':/' + restWin);
    } else {
      // Multi-segment POSIX folder path (e.g. /vault/Users/alice/vault).
      // Single segments, known vault IDs, and 16-hex vault hashes stay on
      // /vault/<id>[/<note>] rather than being treated as POSIX folders.
      if (decodedSegs.length < 2) return null;
      if (isKnownVaultId(firstSeg) || looksLikeVaultHashId(firstSeg)) return null;
      parsed = parseDevicePath(decodedJoined);
    }

    if (!parsed) return null;
    return Object.assign({}, parsed, { note: note, encodedNote: encodedNote });
  }

  function buildVaultFolderUrl(devicePath, note) {
    var p = parseDevicePath(devicePath);
    if (!p) return null;

    var url;
    if (p.kind === 'unc') {
      var uncParts = [];
      for (var i = 0; i < p.segments.length; i++) {
        uncParts.push(encodeURIComponent(p.segments[i]));
      }
      url = VAULT_PREFIX + '/unc/' + uncParts.join('/');
    } else if (p.kind === 'windows') {
      var driveLetter = p.segments[0].replace(/:$/, '');
      var winParts = [];
      for (var j = 1; j < p.segments.length; j++) {
        winParts.push(encodeURIComponent(p.segments[j]));
      }
      url = VAULT_PREFIX + '/' + driveLetter + (winParts.length ? '/' + winParts.join('/') : '');
    } else {
      // POSIX paths whose first segment would collide with UNC, a Windows drive
      // letter, a vault hash, or a single-segment vault ID use /vault?path= so
      // they round-trip unambiguously as POSIX.
      if (p.segments.length < 2 ||
          /^unc$/i.test(p.segments[0]) ||
          /^[A-Za-z]:?$/.test(p.segments[0]) ||
          looksLikeVaultHashId(p.segments[0])) {
        url = VAULT_PREFIX + '?path=' + encodeURIComponent(p.displayPath);
      } else {
        var posixParts = [];
        for (var k = 0; k < p.segments.length; k++) {
          posixParts.push(encodeURIComponent(p.segments[k]));
        }
        url = VAULT_PREFIX + '/' + posixParts.join('/');
      }
    }

    if (note) {
      var encNote = encodeNotePath(note);
      if (encNote) {
        url += (url.indexOf('?') === -1 ? '?note=' : '&note=') + encNote;
      }
    }
    return url;
  }

  var api = {
    isDeviceFolderRoute: isDeviceFolderRoute,
    parseDevicePath: parseDevicePath,
    parseDeviceFolderLink: parseDeviceFolderLink,
    parseVaultFolderLink: parseVaultFolderLink,
    normalizeDevicePath: normalizeDevicePath,
    extractVaultName: extractVaultName,
    buildDeviceFolderUrl: buildDeviceFolderUrl,
    buildVaultFolderUrl: buildVaultFolderUrl,
    encodeNotePath: encodeNotePath,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (typeof window !== 'undefined') {
    window.__owDeviceFolderLink = api;
  }
})();
