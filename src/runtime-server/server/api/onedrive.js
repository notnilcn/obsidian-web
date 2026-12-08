/**
 * Express router for public ("Anyone with the link can view") OneDrive share
 * resolution, recursive listing, and file downloads — local Node runtime parity
 * with src/deployments/cloudflare/proxy-worker.js (/api/onedrive/*).
 */

'use strict';

const express = require('express');
const { URL } = require('url');
const { Readable } = require('stream');

const BADGER_TOKEN_URL = 'https://api-badgerp.svc.ms/v1.0/token';
const BADGER_APP_ID = '5cbed6ac-a083-4e14-b191-b4ba07653de2';
const ONEDRIVE_ID_RE = /^[A-Za-z0-9!._~:-]{1,256}$/;
const MAX_ONEDRIVE_DOWNLOAD_BYTES = 30 * 1024 * 1024;
const ONEDRIVE_SELECT = 'id,name,size,folder,file,eTag,cTag,lastModifiedDateTime,parentReference,@content.downloadUrl';

function parseHttpsUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return null;
  let u;
  try { u = new URL(urlStr); } catch (_) { return null; }
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== '443') return null;
  return u;
}

function hasPathTraversal(pathname) {
  const segs = String(pathname || '').split('/');
  for (const raw of segs) {
    let seg = raw;
    try { seg = decodeURIComponent(raw); } catch (_) {}
    if (seg === '..') return true;
  }
  return false;
}

function isAllowedOneDriveShareUrl(urlStr) {
  const u = parseHttpsUrl(urlStr);
  if (!u) return false;
  const h = u.hostname.toLowerCase();
  return (
    h === '1drv.ms' ||
    h === 'onedrive.live.com' ||
    h === 'onedrive.com' ||
    h === 'www.onedrive.com' ||
    h.endsWith('.onedrive.live.com')
  );
}

function isAllowedOneDriveApiUrl(urlStr) {
  const u = parseHttpsUrl(urlStr);
  if (!u) return false;
  if (hasPathTraversal(u.pathname)) return false;
  const h = u.hostname.toLowerCase();
  const hostOk = (
    h === 'my.microsoftpersonalcontent.com' ||
    h.endsWith('.microsoftpersonalcontent.com') ||
    h === 'api.onedrive.com' ||
    h === 'graph.microsoft.com'
  );
  if (!hostOk) return false;
  return u.pathname.includes('/_api/v2.0/') || u.pathname.startsWith('/v1.0/');
}

function isAllowedOneDriveDownloadUrl(urlStr) {
  const u = parseHttpsUrl(urlStr);
  if (!u) return false;
  if (hasPathTraversal(u.pathname)) return false;
  const h = u.hostname.toLowerCase();
  return (
    h === 'my.microsoftpersonalcontent.com' ||
    h.endsWith('.microsoftpersonalcontent.com') ||
    h === 'api.onedrive.com' ||
    h === 'onedrive.live.com' ||
    h.endsWith('.onedrive.live.com') ||
    h.endsWith('.files.1drv.com') ||
    h.endsWith('.1drv.com') ||
    h.endsWith('.storage.live.com') ||
    h.endsWith('.sharepoint.com')
  );
}

function encodeOneDriveShareUrl(urlStr) {
  return 'u!' + Buffer.from(String(urlStr || ''), 'utf8')
    .toString('base64')
    .replace(/=+$/, '')
    .replace(/\//g, '_')
    .replace(/\+/g, '-');
}

function extractApiBase(odataContext, fallback) {
  if (typeof odataContext === 'string') {
    const idx = odataContext.indexOf('/_api/v2.0/');
    if (idx !== -1) {
      const candidate = odataContext.slice(0, idx + '/_api/v2.0'.length);
      if (isAllowedOneDriveApiUrl(candidate + '/')) return candidate;
    }
  }
  return fallback;
}

async function readUpstreamErrorMessage(resp, fallback) {
  try {
    const data = await resp.json();
    if (data && data.error && data.error.message) return data.error.message;
  } catch (_) {}
  return fallback + ' (HTTP ' + resp.status + ')';
}

function createOneDriveRouter(options = {}) {
  const router = express.Router();
  const doFetch = options.fetchImpl || global.fetch;

  let cachedBadgerToken = null;
  let cachedBadgerExpiryMs = 0;
  let badgerTokenPromise = null;

  async function getBadgerToken(forceRefresh = false) {
    if (!forceRefresh && cachedBadgerToken && Date.now() < cachedBadgerExpiryMs - 5 * 60 * 1000) {
      return cachedBadgerToken;
    }
    if (!badgerTokenPromise || forceRefresh) {
      badgerTokenPromise = (async () => {
        const resp = await doFetch(BADGER_TOKEN_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'AppId': BADGER_APP_ID,
          },
          body: JSON.stringify({ appId: BADGER_APP_ID }),
        });
        if (!resp.ok) {
          throw new Error('Badger token request failed (HTTP ' + resp.status + ')');
        }
        const data = await resp.json();
        if (!data || !data.token) {
          throw new Error('Badger token response missing token');
        }
        cachedBadgerToken = data.token;
        const parsedExp = data.expiryTimeUtc ? Date.parse(data.expiryTimeUtc) : NaN;
        cachedBadgerExpiryMs = Number.isFinite(parsedExp) ? parsedExp : (Date.now() + 60 * 60 * 1000);
        return cachedBadgerToken;
      })().finally(() => {
        badgerTokenPromise = null;
      });
    }
    return badgerTokenPromise;
  }

  function sanitizeClientBadgerToken(tok) {
    if (typeof tok !== 'string') return null;
    if (tok.length < 16 || tok.length > 4096 || /[\r\n\s]/.test(tok)) return null;
    return tok;
  }

  async function resolveBadgerToken(clientBadgerToken = null) {
    if (cachedBadgerToken && Date.now() < cachedBadgerExpiryMs - 5 * 60 * 1000) {
      return { token: cachedBadgerToken, expiryMs: cachedBadgerExpiryMs };
    }
    const supplied = sanitizeClientBadgerToken(clientBadgerToken);
    if (supplied) {
      return { token: supplied, expiryMs: 0 };
    }
    const fresh = await getBadgerToken(false);
    return { token: fresh, expiryMs: cachedBadgerExpiryMs };
  }

  async function fetchValidatedRedirects(startUrl, opts, validator) {
    let cur = startUrl;
    const hdrs = { ...(opts.headers || {}) };
    let resp;
    for (let i = 0; i < 6; i++) {
      resp = await doFetch(cur, {
        method: opts.method || 'GET',
        headers: hdrs,
        redirect: 'manual',
      });
      if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location') && i < 5) {
        if (resp.body && typeof resp.body.cancel === 'function') {
          resp.body.cancel().catch(() => {});
        }
        const next = new URL(resp.headers.get('location'), cur).toString();
        if (!validator(next)) {
          const blocked = new Error('redirect to disallowed host blocked');
          blocked.isSsrfBlocked = true;
          throw blocked;
        }
        if (new URL(next).hostname !== new URL(cur).hostname) {
          delete hdrs.authorization;
          delete hdrs.Authorization;
          delete hdrs.cookie;
          delete hdrs.Cookie;
        }
        cur = next;
        continue;
      }
      return { resp, finalUrl: cur };
    }
    return { resp, finalUrl: cur };
  }

  async function fetchOneDriveApiWithBadger(url, useBadger = true, clientBadgerToken = null) {
    if (!useBadger) {
      return fetchValidatedRedirects(url, {
        method: 'GET',
        headers: { 'User-Agent': 'obsidian-web/1.0' },
      }, isAllowedOneDriveApiUrl);
    }
    let { token, expiryMs } = await resolveBadgerToken(clientBadgerToken);
    let res = await fetchValidatedRedirects(url, {
      method: 'GET',
      headers: {
        'Authorization': 'Badger ' + token,
        'Prefer': 'autoredeem',
        'User-Agent': 'obsidian-web/1.0',
      },
    }, isAllowedOneDriveApiUrl);
    if (res.resp.status === 401) {
      token = await getBadgerToken(true);
      expiryMs = cachedBadgerExpiryMs;
      res = await fetchValidatedRedirects(url, {
        method: 'GET',
        headers: {
          'Authorization': 'Badger ' + token,
          'Prefer': 'autoredeem',
          'User-Agent': 'obsidian-web/1.0',
        },
      }, isAllowedOneDriveApiUrl);
    }
    return { ...res, badgerToken: token, badgerExpiryMs: expiryMs || 0 };
  }

  async function expandShortShareUrl(shareUrl) {
    let cur = shareUrl;
    for (let i = 0; i < 6; i++) {
      const resp = await doFetch(cur, {
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0' },
        redirect: 'manual',
      });
      if (resp.body && typeof resp.body.cancel === 'function') {
        resp.body.cancel().catch(() => {});
      }
      if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location') && i < 5) {
        const next = new URL(resp.headers.get('location'), cur).toString();
        if (!isAllowedOneDriveShareUrl(next)) {
          const blocked = new Error('redirect to disallowed host blocked');
          blocked.isSsrfBlocked = true;
          throw blocked;
        }
        cur = next;
        continue;
      }
      break;
    }
    return cur;
  }

  async function fetchFromContentEndpoint(contentUrl, useBadger, clientBadgerToken = null) {
    const headers = { 'User-Agent': 'obsidian-web/1.0' };
    if (useBadger) {
      const resolved = await resolveBadgerToken(clientBadgerToken);
      headers.Authorization = 'Badger ' + resolved.token;
      headers.Prefer = 'autoredeem';
    }
    let res = await fetchValidatedRedirects(contentUrl, { method: 'GET', headers }, isAllowedOneDriveDownloadUrl);
    if (useBadger && res.resp.status === 401) {
      headers.Authorization = 'Badger ' + (await getBadgerToken(true));
      res = await fetchValidatedRedirects(contentUrl, { method: 'GET', headers }, isAllowedOneDriveDownloadUrl);
    }
    return res;
  }

  router.use(express.json({ limit: '1mb' }));

  router.post('/resolve', async (req, res) => {
    const shareUrl = req.body && req.body.url;
    if (!shareUrl || typeof shareUrl !== 'string') {
      return res.status(400).json({ error: 'url required' });
    }
    if (!isAllowedOneDriveShareUrl(shareUrl)) {
      return res.status(403).json({ error: 'host not allowed' });
    }

    try {
      const primaryToken = encodeOneDriveShareUrl(shareUrl);
      let shareToken = primaryToken;
      let mode = 'spo-badger';
      let apiBaseFallback = 'https://my.microsoftpersonalcontent.com/_api/v2.0';
      let { resp, badgerToken, badgerExpiryMs } = await fetchOneDriveApiWithBadger(
        apiBaseFallback + '/shares/' + shareToken + '/driveItem',
        true,
      );

      let expandedUrl = null;
      if (!resp.ok && (resp.status === 400 || resp.status === 401 || resp.status === 403 || resp.status === 404)) {
        if (new URL(shareUrl).hostname.toLowerCase() === '1drv.ms') {
          expandedUrl = await expandShortShareUrl(shareUrl);
          if (expandedUrl && expandedUrl !== shareUrl) {
            const expToken = encodeOneDriveShareUrl(expandedUrl);
            const retry = await fetchOneDriveApiWithBadger(
              apiBaseFallback + '/shares/' + expToken + '/driveItem',
              true,
            );
            if (retry.resp.ok) {
              resp = retry.resp;
              badgerToken = retry.badgerToken || badgerToken;
              badgerExpiryMs = retry.badgerExpiryMs || badgerExpiryMs;
              shareToken = expToken;
            }
          }
        }
      }

      if (!resp.ok && (resp.status === 400 || resp.status === 401 || resp.status === 403 || resp.status === 404)) {
        const legacyCandidates = [primaryToken];
        if (expandedUrl && expandedUrl !== shareUrl) legacyCandidates.push(encodeOneDriveShareUrl(expandedUrl));
        for (const tok of legacyCandidates) {
          const legacy = await fetchOneDriveApiWithBadger(
            'https://api.onedrive.com/v1.0/shares/' + tok + '/driveItem',
            false,
          );
          if (legacy.resp.ok) {
            resp = legacy.resp;
            shareToken = tok;
            mode = 'legacy-v1';
            apiBaseFallback = 'https://api.onedrive.com/v1.0';
            break;
          }
        }
      }

      if (!resp.ok) {
        const msg = await readUpstreamErrorMessage(resp, 'Failed to resolve OneDrive share');
        const status = (resp.status >= 400 && resp.status < 500) ? resp.status : 502;
        return res.status(status).json({ error: msg });
      }

      const item = await resp.json();
      if (!item || !item.folder) {
        return res.status(400).json({ error: 'This OneDrive link points to a file, not a folder. Share a folder link instead.' });
      }

      const apiBase = mode === 'legacy-v1'
        ? 'https://api.onedrive.com/v1.0'
        : extractApiBase(item['@odata.context'], apiBaseFallback);
      if (!isAllowedOneDriveApiUrl(apiBase + '/')) {
        return res.status(502).json({ error: 'disallowed upstream API base' });
      }

      return res.json({
        ok: true,
        id: item.id,
        driveId: (item.parentReference && item.parentReference.driveId) || '',
        name: item.name || 'OneDrive Vault',
        childCount: item.folder.childCount || 0,
        size: item.size || 0,
        apiBase,
        shareToken,
        mode,
        webUrl: item.webUrl || '',
        badgerToken: mode === 'legacy-v1' ? '' : (badgerToken || ''),
        badgerExpiryMs: mode === 'legacy-v1' ? 0 : (badgerExpiryMs || 0),
      });
    } catch (err) {
      return res.status(502).json({ error: (err && err.message) || 'resolve failed' });
    }
  });

  router.post('/list', async (req, res) => {
    const { apiBase, driveId, itemId, nextLink, mode, badgerToken: clientBadgerToken } = req.body || {};
    let targetUrl;

    if (nextLink) {
      if (typeof nextLink !== 'string' || !isAllowedOneDriveApiUrl(nextLink)) {
        return res.status(403).json({ error: 'host not allowed' });
      }
      targetUrl = nextLink;
    } else {
      if (!apiBase || typeof apiBase !== 'string') {
        return res.status(400).json({ error: 'apiBase required' });
      }
      const cleanBase = apiBase.replace(/\/+$/, '');
      if (!isAllowedOneDriveApiUrl(cleanBase + '/')) {
        return res.status(403).json({ error: 'host not allowed' });
      }
      if (!ONEDRIVE_ID_RE.test(String(driveId || '')) || !ONEDRIVE_ID_RE.test(String(itemId || ''))) {
        return res.status(400).json({ error: 'invalid driveId or itemId' });
      }
      targetUrl = cleanBase + '/drives/' + encodeURIComponent(driveId) + '/items/' + encodeURIComponent(itemId) +
        '/children?$top=2000' + (mode === 'legacy-v1' ? '' : '&$select=' + encodeURIComponent(ONEDRIVE_SELECT));
    }

    try {
      const { resp, badgerToken, badgerExpiryMs } = await fetchOneDriveApiWithBadger(
        targetUrl,
        mode !== 'legacy-v1',
        clientBadgerToken,
      );
      if (!resp.ok) {
        const msg = await readUpstreamErrorMessage(resp, 'Failed to list OneDrive folder');
        const status = (resp.status >= 400 && resp.status < 500) ? resp.status : 502;
        return res.status(status).json({ error: msg });
      }
      const data = await resp.json();
      const rawItems = Array.isArray(data && data.value) ? data.value : [];
      const items = rawItems.map((ch) => ({
        id: ch.id,
        driveId: (ch.parentReference && ch.parentReference.driveId) || driveId || '',
        name: ch.name || '',
        isFolder: !!ch.folder,
        childCount: ch.folder ? (ch.folder.childCount || 0) : 0,
        size: ch.size || 0,
        eTag: ch.eTag || '',
        cTag: ch.cTag || '',
        lastModifiedDateTime: ch.lastModifiedDateTime || '',
        quickXorHash: (ch.file && ch.file.hashes && ch.file.hashes.quickXorHash) || '',
        sha1Hash: (ch.file && ch.file.hashes && ch.file.hashes.sha1Hash) || '',
        downloadUrl: ch['@content.downloadUrl'] || ch['@microsoft.graph.downloadUrl'] || '',
      }));
      const out = {
        ok: true,
        items,
        nextLink: (data && data['@odata.nextLink']) || null,
      };
      if (mode !== 'legacy-v1' && badgerToken) {
        out.badgerToken = badgerToken;
        if (badgerExpiryMs) out.badgerExpiryMs = badgerExpiryMs;
      }
      return res.json(out);
    } catch (err) {
      return res.status(502).json({ error: (err && err.message) || 'list failed' });
    }
  });

  router.post('/download', async (req, res) => {
    const { url, apiBase, driveId, itemId, mode, badgerToken: clientBadgerToken } = req.body || {};
    const hasItemRef = !!(
      apiBase && typeof apiBase === 'string' &&
      ONEDRIVE_ID_RE.test(String(driveId || '')) &&
      ONEDRIVE_ID_RE.test(String(itemId || ''))
    );

    if (url) {
      if (typeof url !== 'string' || !isAllowedOneDriveDownloadUrl(url)) {
        return res.status(403).json({ error: 'host not allowed' });
      }
    } else if (!hasItemRef) {
      return res.status(400).json({ error: 'url or item reference required' });
    }

    let contentUrl = null;
    if (hasItemRef) {
      const cleanBase = apiBase.replace(/\/+$/, '');
      if (!isAllowedOneDriveApiUrl(cleanBase + '/')) {
        return res.status(403).json({ error: 'host not allowed' });
      }
      contentUrl = cleanBase + '/drives/' + encodeURIComponent(driveId) + '/items/' + encodeURIComponent(itemId) + '/content';
    }

    try {
      let result;
      if (url) {
        result = await fetchValidatedRedirects(url, {
          method: 'GET',
          headers: { 'User-Agent': 'obsidian-web/1.0' },
        }, isAllowedOneDriveDownloadUrl);
        if ((result.resp.status === 401 || result.resp.status === 403) && contentUrl) {
          if (result.resp.body && typeof result.resp.body.cancel === 'function') {
            result.resp.body.cancel().catch(() => {});
          }
          result = await fetchFromContentEndpoint(contentUrl, mode !== 'legacy-v1', clientBadgerToken);
        }
      } else {
        result = await fetchFromContentEndpoint(contentUrl, mode !== 'legacy-v1', clientBadgerToken);
      }

      const resp = result.resp;
      if (!resp.ok) {
        const msg = await readUpstreamErrorMessage(resp, 'Failed to download OneDrive file');
        const status = (resp.status >= 400 && resp.status < 500) ? resp.status : 502;
        return res.status(status).json({ error: msg });
      }

      const clHeader = resp.headers.get('content-length');
      const cl = clHeader ? parseInt(clHeader, 10) : NaN;
      if (!isNaN(cl) && cl > MAX_ONEDRIVE_DOWNLOAD_BYTES) {
        if (resp.body && typeof resp.body.cancel === 'function') {
          resp.body.cancel().catch(() => {});
        }
        return res.status(413).json({ error: 'file exceeds size limit' });
      }

      res.setHeader('Content-Type', resp.headers.get('content-type') || 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');
      if (!isNaN(cl)) res.setHeader('Content-Length', String(cl));

      if (resp.body && typeof Readable.fromWeb === 'function') {
        const nodeStream = Readable.fromWeb(resp.body);
        nodeStream.on('error', (err) => {
          if (!res.headersSent) res.status(502).json({ error: err.message });
          else res.destroy(err);
        });
        return nodeStream.pipe(res);
      }

      const buf = Buffer.from(await resp.arrayBuffer());
      return res.send(buf);
    } catch (err) {
      return res.status(502).json({ error: (err && err.message) || 'download failed' });
    }
  });

  return router;
}

module.exports = {
  createOneDriveRouter,
  isAllowedOneDriveShareUrl,
  isAllowedOneDriveApiUrl,
  isAllowedOneDriveDownloadUrl,
  encodeOneDriveShareUrl,
};
