/**
 * seed-system-plugins.js — seed-on-boot of the server's system plugins
 * (e.g. obsidian-web-layout, the desktop/mobile layout switcher) into an
 * OPFS (local) vault.
 *
 * No DOM deps beyond the global `fetch` (available under node:test/bun test
 * AND in the browser) — runs under node:test and inside the browser via a
 * plain <script> tag (attaches to window.__owSeedSystemPlugins).
 *
 * Server vaults get system plugins overlaid live via /api/fs (see
 * server/system-plugins.js + server/api/fs.js). OPFS vaults never touch
 * /api/fs, so boot.js calls seedSystemPlugins() once (idempotent,
 * version-gated) before injecting Obsidian's scripts — see
 * docs/plans/opfs-seed-system-plugins.md §3.
 *
 * `store` is an OpfsStore instance (storage/opfs-store.js makeStore(vaultId))
 * — only `readFile({path,encoding})` / `writeFile({path,data,encoding})`
 * are used, so a fake with the same shape works fine in tests.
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
    const bytes = new Uint8Array(buf);
    const CHUNK = 0x8000;
    let s = '';
    for (let i = 0; i < bytes.length; i += CHUNK) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(s);
  }

  async function seedSystemPlugins(store) {
    let man = await fetch('/api/system-plugins').then((r) => (r.ok ? r.json() : null)).catch(() => null);
    let base = 'server';
    if (!man || !man.plugins) {                 // CF static: אין /api → static fallback
      man = await fetch('/system-plugins/manifest.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
      base = 'static';
    }
    if (!man || !man.plugins || man.plugins.length === 0) return;

    const enabled = [];
    for (const p of man.plugins) {
      const dir = '.obsidian/plugins/' + p.id;
      const marker = dir + '/.ow-seeded-version';   // version-gate (idempotent)

      let seededVer = null;
      try { seededVer = (await store.readFile({ path: marker, encoding: 'utf8' })).data; } catch (_) {}
      // p.enabled===false → seed the files but DON'T add to community-plugins.json
      // (installed-but-disabled; user enables it manually). Default/undefined = enabled.
      if (seededVer === p.version) { if (p.enabled !== false) enabled.push(p.id); continue; }   // כבר seeded → (הפעל?), דלג

      // אם קובץ כלשהו נכשל — אל תסמן marker ואל תפעיל (אחרת plugin שבור תקוע
      // ולא מתעדכן; ה-boot הבא ינסה שוב כי המ-marker לא ישקף את הגרסה הנוכחית).
      let allOk = true;
      for (const f of p.files) {
        const fileName = (typeof f === 'object' && f !== null) ? f.name : f;
        if (!fileName) continue;
        const encodedStaticPath = String(fileName).split('/').map(encodeURIComponent).join('/');
        const url = base === 'static'
          ? '/system-plugins/' + encodeURIComponent(p.id) + '/' + encodedStaticPath
          : '/api/system-plugin-file?id=' + encodeURIComponent(p.id) + '&file=' + encodeURIComponent(fileName);
        const resp = await fetch(url).catch(() => null);
        if (!resp || !resp.ok) { allOk = false; break; }
        const buf = await resp.arrayBuffer();
        const isBinary = (typeof f === 'object' && f !== null && typeof f.binary === 'boolean')
          ? f.binary
          : isBinaryFilename(fileName);
        if (isBinary) {
          // Binary files (.wasm, .png, etc.) must be passed as base64 without encoding
          // so OpfsStore writes raw bytes without UTF-8 corruption.
          await store.writeFile({ path: dir + '/' + fileName, data: arrayBufferToBase64(buf) });
        } else {
          await store.writeFile({ path: dir + '/' + fileName, data: new TextDecoder().decode(buf), encoding: 'utf8' });
        }
      }
      if (allOk) {
        await store.writeFile({ path: marker, data: p.version, encoding: 'utf8' });
        if (p.enabled !== false) enabled.push(p.id);   // ‏disabled → ‏seeded ‏אבל ‏לא ‏מופעל
      } else {
        console.warn('[ow] system plugin ' + p.id + ' seed incomplete — retry בboot הבא');
      }
    }

    // מיזוג ל-community-plugins.json (union, לא דריסה — לא לדרוס plugins שהמשתמש הפעיל בעצמו)
    let list = [];
    try {
      const raw = (await store.readFile({ path: '.obsidian/community-plugins.json', encoding: 'utf8' })).data;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch (_) {}
    const merged = Array.from(new Set(list.concat(enabled)));
    await store.writeFile({ path: '.obsidian/community-plugins.json', data: JSON.stringify(merged, null, 2), encoding: 'utf8' });
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { seedSystemPlugins, isBinaryFilename, arrayBufferToBase64 };
  } else if (typeof window !== 'undefined') {
    window.__owSeedSystemPlugins = { seedSystemPlugins, isBinaryFilename, arrayBufferToBase64 };
  }
})();
