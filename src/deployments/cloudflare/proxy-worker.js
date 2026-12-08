// Cloudflare Worker port of src/runtime-server/server/api/proxy.js — outbound HTTP proxy for
// requests Obsidian initiates via ipcRenderer.send("request-url", ...). The
// browser cannot make these requests directly because external servers (e.g.
// releases.obsidian.md, GitHub) do not send CORS headers. capacitor-shim.js
// (client-mobile) intercepts those and forwards them here.
//
// POST /api/proxy-request
// Body:     { url, method, headers, contentType, body, binary }
// Response: { status, headers (lowercase), body } — body is ALWAYS base64
//           (matches capacitor-shim.js:732-740, which expects base64 always,
//           not just for binary payloads).
//
// Same allow-list + SSRF guard + redirect handling as the Node proxy — see
// src/runtime-server/server/api/proxy.js for the reference implementation this was ported
// from. Differences are Worker-runtime constraints only (no Buffer/Node http,
// manual redirect handling via fetch({redirect:'manual'}), Cache API instead
// of an in-process cache).
//
// Cache API note (brief finding 3 / §9 Q0): caches.default is a no-op on
// *.workers.dev (documented CF limitation) — it's only active on a
// custom-domain/route. Functional either way; caching is purely an
// optimization. To get real cache hits in prod, attach a custom domain to the
// Pages project (a dashboard step — no route config lives in this repo).

// Simple allow-list of hostnames we are willing to proxy. Keeps this from
// becoming an open proxy.
const ALLOWED_HOSTS = new Set([
  'releases.obsidian.md',
  'raw.githubusercontent.com',
  'api.github.com',
  'github.com',
  'forum.obsidian.md',
  'obsidian.md',
  // Templater uses this:
  'templater-unsplash-2.fly.dev',
]);

export function isAllowed(urlStr) {
  try {
    const { hostname } = new URL(urlStr);
    if (ALLOWED_HOSTS.has(hostname)) return true;
    // Allow any subdomain of allowed roots.
    if (hostname.endsWith('.obsidian.md')) return true;
    if (hostname.endsWith('.github.com')) return true;
    if (hostname.endsWith('.githubusercontent.com')) return true;
    return false;
  } catch (_) {
    return false;
  }
}

// ── base64 helpers (finding 1 🔴) ───────────────────────────────────────────
// There is no Buffer in the Worker runtime, and btoa() only accepts a
// "binary string" — NOT a Uint8Array/ArrayBuffer directly (it would silently
// stringify to "104,101,..." instead of encoding the bytes). Converting the
// whole buffer to a string in one shot via String.fromCharCode.apply(null,
// bytes) also blows the call stack on large buffers (plugin/asset downloads
// can be several MB), so this chunks the conversion.
export function bytesToB64(arrBuf) {
  const bytes = new Uint8Array(arrBuf);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function json(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

// Hosts we cache GET responses for — immutable content only (raw file /
// release-asset downloads). Deliberately excludes api.github.com: community
// plugin/theme list responses from that host change over time, and caching
// them would serve stale plugin listings (brief §9 Q1).
const CACHEABLE_HOSTS = new Set(['raw.githubusercontent.com', 'releases.obsidian.md']);

export function isCacheableHost(urlStr) {
  try {
    const { hostname } = new URL(urlStr);
    if (CACHEABLE_HOSTS.has(hostname)) return true;
    if (hostname.endsWith('.githubusercontent.com')) return true;
    return false;
  } catch (_) {
    return false;
  }
}

// ── rate limiting (§3.3, docs/plans/client-only-resilience.md) ─────────────
// In-memory, isolate-lifetime counter — NOT KV/Durable-Object state. Decision
// (see brief §3.3): caches.default is a documented no-op on *.pages.dev (no
// zone — same limitation this file's Cache API section already notes), and
// that SAME limitation rules out Cloudflare WAF rate-limiting rules (also
// zone-only) — "let Cloudflare handle it" isn't available on this
// deployment. handleProxy(request, ctx) deliberately does NOT gain an `env`
// parameter for this — a plain Map needs none, and proxy-worker.test.js:337
// already passes an (unused) third argument, so adding a real `env` there
// would silently collide with it for no benefit.
// Approved by the user (2026-07-25): 30 requests/minute per IP — generous
// enough for a plugin-install burst, tight enough against gross abuse.
// NOT precise: isolates recycle and the Map resets with them — acceptable
// per the user's own framing ("enough against abuse, not a hard quota").
const RATE_LIMIT_PER_MINUTE = 30;
const ONEDRIVE_RATE_LIMIT_PER_MINUTE = 1200;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
// §3.5ה (calev PARTIAL, ממצא 5 — DoD#16): hard cap on the number of distinct
// IPs tracked at once. Without one, the Map grows without bound — a scan
// across N distinct IPs leaves N live entries forever if they never come
// back (verified: 5000 distinct IPs through one isolate, all retained).
// Each entry is tiny, so this is a slow-burn, not an exploit, but it's
// unbounded state in a component whose whole selling point is being
// state-free, and isolates have a hard memory ceiling. 10k entries is
// generous headroom over any realistic per-isolate concurrent-abuser count
// while still bounding worst-case memory.
export let RATE_LIMIT_MAX_ENTRIES = 10000;
let rateLimitMap = new Map();
let oneDriveRateLimitMap = new Map();

// Exposed for tests only: a module-level Map persists across every test case
// in a single bun-test file run, so cases would otherwise leak counters into
// each other (brief §3.3 finding). Call from beforeEach.
export function __resetRateLimit() {
  rateLimitMap = new Map();
  oneDriveRateLimitMap = new Map();
}

// Test-only: lets §3.5ה's cap/prune tests exercise the eviction path without
// pushing 10k+ real requests through handleProxy on every run.
export function __setRateLimitMaxEntriesForTest(n) {
  RATE_LIMIT_MAX_ENTRIES = n;
}

export function __getRateLimitMapSizeForTest() {
  return rateLimitMap.size;
}

// Drops entries whose window has already fully expired — called
// opportunistically (not on every request; a Map.size check is O(1), a full
// sweep is O(n)) so long-running isolates don't accumulate one entry per
// distinct IP ever seen, only per IP active within the last window.
function pruneExpiredRateLimitEntries(map, now) {
  for (const [key, entry] of map) {
    if (now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) map.delete(key);
  }
}

// Missing CF-Connecting-IP bypasses the limiter entirely — in production
// behind Cloudflare the header is always present; proxy-worker.test.js's
// ~15 pre-existing DoD calls never set it (brief §3.3 finding: rate-limiting
// them by IP would 429 the whole file since they'd all share one bucket).
function checkRateLimitInMap(map, limitPerMinute, ip) {
  if (!ip) return true;
  const now = Date.now();
  const entry = map.get(ip);
  if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    if (map.size >= RATE_LIMIT_MAX_ENTRIES) {
      pruneExpiredRateLimitEntries(map, now);
    }
    if (map.size < RATE_LIMIT_MAX_ENTRIES) {
      map.set(ip, { count: 1, windowStart: now });
    }
    return true;
  }
  entry.count += 1;
  return entry.count <= limitPerMinute;
}

function checkRateLimit(ip) {
  return checkRateLimitInMap(rateLimitMap, RATE_LIMIT_PER_MINUTE, ip);
}

export async function handleProxy(request, ctx) {
  // Cheapest possible check first — before even parsing the body — so an
  // abusive client pays no JSON-parse cost either.
  const clientIp = request.headers.get('CF-Connecting-IP');
  if (!checkRateLimit(clientIp)) {
    // §3.5ה (DoD#16): tell the client how long to back off instead of
    // leaving it to guess/hammer — the window is fixed (not sliding), so the
    // worst case is "wait out the rest of THIS window", i.e. up to
    // RATE_LIMIT_WINDOW_MS. Not exact (we don't track per-IP remaining time
    // here), but a same-order-of-magnitude value is far better than none.
    return json({ error: 'rate limit exceeded' }, 429, {
      'Retry-After': String(RATE_LIMIT_WINDOW_MS / 1000),
    });
  }

  let payload;
  try {
    payload = await request.json();
  } catch (_) {
    return json({ error: 'invalid JSON body' }, 400);
  }
  const { url, method = 'GET', headers = {}, contentType, body, binary } = payload || {};

  if (!url || typeof url !== 'string') return json({ error: 'url required' }, 400);
  if (!isAllowed(url)) return json({ error: 'host not allowed' }, 403);

  // Cache: only GET, and only for immutable-content hosts (finding 3 / §9 Q1).
  // Cache key is the outbound URL itself, as a plain GET Request.
  const cacheable = (method === 'GET' || !method) && isCacheableHost(url);
  const cacheKey = new Request(url, { method: 'GET' });
  if (cacheable) {
    const hit = await caches.default.match(cacheKey);
    if (hit) {
      const out = new Response(hit.body, hit);
      out.headers.set('x-ow-cache', 'hit');
      return out;
    }
  }

  let resp;
  try {
    // finding 2 🔴: the whole outbound fetch + redirect chain is wrapped in
    // try/catch → 502 on any network failure, matching proxy.js's error
    // contract (capacitor-shim.js throws when `!pr.ok`).
    let cur = url;
    let m = method;
    const hdrs = { 'User-Agent': 'Obsidian/1.12.7', ...headers };
    if (contentType) hdrs['Content-Type'] = contentType;
    // Forbidden request-headers: Cloudflare's `fetch` does NOT throw on these —
    // it HANGS indefinitely (empirically confirmed by calev), so the try/catch
    // below never fires and a plugin-supplied Content-Length/Transfer-Encoding
    // would silently wedge its download. `RequestUrlParam.headers` is
    // plugin-controlled, so strip the request-body/connection-framing headers
    // (the runtime sets them correctly itself). Node's http passes them through
    // fine, hence proxy.js didn't need this — Worker fetch does.
    const FORBIDDEN = ['host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'expect'];
    for (const k of Object.keys(hdrs)) {
      if (FORBIDDEN.indexOf(k.toLowerCase()) !== -1) delete hdrs[k];
    }
    let reqBody = body ? (binary ? b64ToBytes(body) : body) : undefined;

    for (let i = 0; i < 6; i++) {
      resp = await fetch(cur, { method: m, headers: hdrs, body: reqBody, redirect: 'manual' });
      if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location') && i < 5) {
        const next = new URL(resp.headers.get('location'), cur).toString();
        // SSRF guard: the redirect target must ALSO be allow-listed. GitHub's
        // release CDN (objects/release-assets.githubusercontent.com) is
        // covered by the `.githubusercontent.com` rule, so real downloads
        // still follow; a redirect to an internal/metadata host
        // (169.254.169.254, localhost) is refused.
        if (!isAllowed(next)) return json({ error: 'redirect to disallowed host blocked' }, 502);
        if (new URL(next).hostname !== new URL(cur).hostname) {
          delete hdrs.authorization;
          delete hdrs.Authorization;
          delete hdrs.cookie;
          delete hdrs.Cookie;
        }
        if (resp.status === 303) {
          m = 'GET';
          reqBody = undefined;
        }
        cur = next;
        continue;
      }
      break;
    }
  } catch (err) {
    return json({ error: (err && err.message) || 'fetch failed' }, 502);
  }

  const buf = await resp.arrayBuffer();
  const outHeaders = {};
  for (const [k, v] of resp.headers) outHeaders[k.toLowerCase()] = v;
  const responsePayload = JSON.stringify({
    status: resp.status,
    headers: outHeaders,
    body: bytesToB64(buf),
  });
  const out = new Response(responsePayload, { headers: { 'Content-Type': 'application/json' } });

  if (cacheable && resp.status === 200) {
    const toCache = out.clone();
    toCache.headers.set('Cache-Control', 'public, max-age=86400');
    ctx.waitUntil(caches.default.put(cacheKey, toCache));
  }

  return out;
}

// ── OneDrive public share proxy (/api/onedrive/*) ───────────────────────────
// Resolves, recursively lists, and downloads files from public ("Anyone with
// the link can view") OneDrive share folders without CORS issues or login.
// Tightly allow-listed against SSRF on initial URLs and every redirect hop.

const BADGER_TOKEN_URL = 'https://api-badgerp.svc.ms/v1.0/token';
const BADGER_APP_ID = '5cbed6ac-a083-4e14-b191-b4ba07653de2';
const ONEDRIVE_ID_RE = /^[A-Za-z0-9!._~:-]{1,256}$/;
const MAX_ONEDRIVE_DOWNLOAD_BYTES = 30 * 1024 * 1024;
const ONEDRIVE_SELECT = 'id,name,size,folder,file,eTag,cTag,lastModifiedDateTime,parentReference,@content.downloadUrl';

let cachedBadgerToken = null;
let cachedBadgerExpiryMs = 0;
let badgerTokenPromise = null;

export function __resetBadgerTokenForTest() {
  cachedBadgerToken = null;
  cachedBadgerExpiryMs = 0;
  badgerTokenPromise = null;
}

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

export function isAllowedOneDriveShareUrl(urlStr) {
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

export function isAllowedOneDriveApiUrl(urlStr) {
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

export function isAllowedOneDriveDownloadUrl(urlStr) {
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

export function encodeOneDriveShareUrl(urlStr) {
  const bytes = new TextEncoder().encode(String(urlStr || ''));
  return 'u!' + bytesToB64(bytes.buffer).replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-');
}

async function getBadgerToken(forceRefresh = false) {
  if (!forceRefresh && cachedBadgerToken && Date.now() < cachedBadgerExpiryMs - 5 * 60 * 1000) {
    return cachedBadgerToken;
  }
  if (!badgerTokenPromise || forceRefresh) {
    badgerTokenPromise = (async () => {
      const resp = await fetch(BADGER_TOKEN_URL, {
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
    resp = await fetch(cur, {
      method: opts.method || 'GET',
      headers: hdrs,
      redirect: 'manual',
    });
    if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location') && i < 5) {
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

async function expandShortShareUrl(shareUrl) {
  let cur = shareUrl;
  for (let i = 0; i < 6; i++) {
    const resp = await fetch(cur, {
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0' },
      redirect: 'manual',
    });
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

async function handleOneDriveResolve(payload) {
  const shareUrl = payload && payload.url;
  if (!shareUrl || typeof shareUrl !== 'string') return json({ error: 'url required' }, 400);
  if (!isAllowedOneDriveShareUrl(shareUrl)) return json({ error: 'host not allowed' }, 403);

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
      return json({ error: msg }, status);
    }

    const item = await resp.json();
    if (!item || !item.folder) {
      return json({ error: 'This OneDrive link points to a file, not a folder. Share a folder link instead.' }, 400);
    }

    const apiBase = mode === 'legacy-v1'
      ? 'https://api.onedrive.com/v1.0'
      : extractApiBase(item['@odata.context'], apiBaseFallback);
    if (!isAllowedOneDriveApiUrl(apiBase + '/')) {
      return json({ error: 'disallowed upstream API base' }, 502);
    }

    return json({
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
    return json({ error: (err && err.message) || 'resolve failed' }, 502);
  }
}

async function handleOneDriveList(payload) {
  const { apiBase, driveId, itemId, nextLink, mode, badgerToken: clientBadgerToken } = payload || {};
  let targetUrl;

  if (nextLink) {
    if (typeof nextLink !== 'string' || !isAllowedOneDriveApiUrl(nextLink)) {
      return json({ error: 'host not allowed' }, 403);
    }
    targetUrl = nextLink;
  } else {
    if (!apiBase || typeof apiBase !== 'string') return json({ error: 'apiBase required' }, 400);
    const cleanBase = apiBase.replace(/\/+$/, '');
    if (!isAllowedOneDriveApiUrl(cleanBase + '/')) return json({ error: 'host not allowed' }, 403);
    if (!ONEDRIVE_ID_RE.test(String(driveId || '')) || !ONEDRIVE_ID_RE.test(String(itemId || ''))) {
      return json({ error: 'invalid driveId or itemId' }, 400);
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
      return json({ error: msg }, status);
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
    return json(out);
  } catch (err) {
    return json({ error: (err && err.message) || 'list failed' }, 502);
  }
}

async function handleOneDriveDownload(payload) {
  const { url, apiBase, driveId, itemId, mode, badgerToken: clientBadgerToken } = payload || {};
  const hasItemRef = !!(
    apiBase && typeof apiBase === 'string' &&
    ONEDRIVE_ID_RE.test(String(driveId || '')) &&
    ONEDRIVE_ID_RE.test(String(itemId || ''))
  );

  if (url) {
    if (typeof url !== 'string' || !isAllowedOneDriveDownloadUrl(url)) {
      return json({ error: 'host not allowed' }, 403);
    }
  } else if (!hasItemRef) {
    return json({ error: 'url or item reference required' }, 400);
  }

  let contentUrl = null;
  if (hasItemRef) {
    const cleanBase = apiBase.replace(/\/+$/, '');
    if (!isAllowedOneDriveApiUrl(cleanBase + '/')) {
      return json({ error: 'host not allowed' }, 403);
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
      return json({ error: msg }, status);
    }

    const clHeader = resp.headers.get('content-length');
    const cl = clHeader ? parseInt(clHeader, 10) : NaN;
    if (!isNaN(cl) && cl > MAX_ONEDRIVE_DOWNLOAD_BYTES) {
      if (resp.body && typeof resp.body.cancel === 'function') {
        resp.body.cancel().catch(() => {});
      }
      return json({ error: 'file exceeds size limit' }, 413);
    }

    const headers = {
      'Content-Type': resp.headers.get('content-type') || 'application/octet-stream',
      'Cache-Control': 'no-store',
    };
    if (!isNaN(cl)) headers['Content-Length'] = String(cl);
    return new Response(resp.body, { status: 200, headers });
  } catch (err) {
    return json({ error: (err && err.message) || 'download failed' }, 502);
  }
}

async function fetchFromContentEndpoint(contentUrl, useBadger, clientBadgerToken = null) {
  let headers = { 'User-Agent': 'obsidian-web/1.0' };
  if (useBadger) {
    const resolved = await resolveBadgerToken(clientBadgerToken);
    headers = {
      'Authorization': 'Badger ' + resolved.token,
      'Prefer': 'autoredeem',
      'User-Agent': 'obsidian-web/1.0',
    };
  }
  let res = await fetchValidatedRedirects(contentUrl, { method: 'GET', headers }, isAllowedOneDriveDownloadUrl);
  if (useBadger && res.resp.status === 401) {
    headers.Authorization = 'Badger ' + (await getBadgerToken(true));
    res = await fetchValidatedRedirects(contentUrl, { method: 'GET', headers }, isAllowedOneDriveDownloadUrl);
  }
  return res;
}

export async function handleOneDriveProxy(request, _ctx) {
  const clientIp = request.headers.get('CF-Connecting-IP');
  if (!checkRateLimitInMap(oneDriveRateLimitMap, ONEDRIVE_RATE_LIMIT_PER_MINUTE, clientIp)) {
    return json({ error: 'rate limit exceeded' }, 429, {
      'Retry-After': String(RATE_LIMIT_WINDOW_MS / 1000),
    });
  }

  let payload;
  try {
    payload = await request.json();
  } catch (_) {
    return json({ error: 'invalid JSON body' }, 400);
  }

  const pathname = new URL(request.url).pathname;
  if (pathname === '/api/onedrive/resolve') return handleOneDriveResolve(payload);
  if (pathname === '/api/onedrive/list') return handleOneDriveList(payload);
  if (pathname === '/api/onedrive/download') return handleOneDriveDownload(payload);
  return json({ error: 'unknown OneDrive proxy route' }, 404);
}
