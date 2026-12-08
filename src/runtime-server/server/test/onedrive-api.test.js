'use strict';

const assert = require('assert/strict');
const test = require('node:test');
const express = require('express');
const http = require('http');

const {
  createOneDriveRouter,
  isAllowedOneDriveShareUrl,
  isAllowedOneDriveApiUrl,
  isAllowedOneDriveDownloadUrl,
  encodeOneDriveShareUrl,
} = require('../api/onedrive');

function startRouterServer(fetchImpl) {
  const app = express();
  app.use('/api/onedrive', createOneDriveRouter({ fetchImpl }));
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('OneDrive Express router URL allow-lists enforce HTTPS and block SSRF targets', () => {
  assert.equal(isAllowedOneDriveShareUrl('https://1drv.ms/f/c/0123/Abc?e=1'), true);
  assert.equal(isAllowedOneDriveShareUrl('https://onedrive.live.com/?id=1'), true);
  assert.equal(isAllowedOneDriveShareUrl('http://1drv.ms/f/c/0123/Abc'), false);
  assert.equal(isAllowedOneDriveShareUrl('https://1drv.ms.evil.com/x'), false);

  assert.equal(isAllowedOneDriveApiUrl('https://my.microsoftpersonalcontent.com/_api/v2.0/shares/u!1/driveItem'), true);
  assert.equal(isAllowedOneDriveApiUrl('https://my.microsoftpersonalcontent.com/_api/v2.0/../secret'), false);
  assert.equal(isAllowedOneDriveApiUrl('https://169.254.169.254/_api/v2.0/x'), false);

  assert.equal(isAllowedOneDriveDownloadUrl('https://my.microsoftpersonalcontent.com/personal/x/_layouts/15/download.aspx?tempauth=1'), true);
  assert.equal(isAllowedOneDriveDownloadUrl('https://evil.com/x'), false);
  assert.equal(encodeOneDriveShareUrl('https://1drv.ms/a').startsWith('u!'), true);
});

test('OneDrive Express router rejects disallowed hosts with 403 and disallowed redirects with 502', async (t) => {
  const mockFetch = async (url) => {
    if (String(url).includes('download.aspx')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1:8080/internal' },
      });
    }
    throw new Error('unexpected fetch: ' + url);
  };
  const srv = await startRouterServer(mockFetch);
  t.after(srv.close);

  const r1 = await fetch(srv.baseUrl + '/api/onedrive/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://evil.com/share' }),
  });
  assert.equal(r1.status, 403);

  const r2 = await fetch(srv.baseUrl + '/api/onedrive/list', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiBase: 'https://localhost/_api/v2.0', driveId: 'd1', itemId: 'i1' }),
  });
  assert.equal(r2.status, 403);

  const r3 = await fetch(srv.baseUrl + '/api/onedrive/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://my.microsoftpersonalcontent.com/_layouts/15/download.aspx?tempauth=x' }),
  });
  assert.equal(r3.status, 502);
  const errBody = await r3.json();
  assert.match(errBody.error, /redirect to disallowed host blocked/);
});

test('OneDrive Express router resolves, lists, and streams binary downloads accurately', async (t) => {
  const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42]);
  const mockFetch = async (url) => {
    const s = String(url);
    if (s === 'https://api-badgerp.svc.ms/v1.0/token') {
      return new Response(JSON.stringify({
        authScheme: 'Badger',
        token: 'mock-tok',
        expiryTimeUtc: new Date(Date.now() + 3600_000).toISOString(),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (s.includes('/shares/') && s.endsWith('/driveItem')) {
      return new Response(JSON.stringify({
        '@odata.context': 'https://my.microsoftpersonalcontent.com/personal/xyz/_api/v2.0/$metadata#items/$entity',
        id: 'root-id',
        name: 'My OneDrive Vault',
        size: 123,
        folder: { childCount: 1 },
        parentReference: { driveId: 'drv-xyz' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (s.includes('/drives/drv-xyz/items/root-id/children')) {
      return new Response(JSON.stringify({
        value: [{
          id: 'item-png',
          name: 'pic.png',
          size: binBytes.length,
          eTag: 'e1',
          parentReference: { driveId: 'drv-xyz' },
          '@content.downloadUrl': 'https://my.microsoftpersonalcontent.com/personal/xyz/_layouts/15/download.aspx?tempauth=ok',
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (s.includes('tempauth=ok')) {
      return new Response(binBytes, {
        status: 200,
        headers: { 'Content-Type': 'image/png', 'Content-Length': String(binBytes.length) },
      });
    }
    throw new Error('unexpected fetch: ' + s);
  };

  const srv = await startRouterServer(mockFetch);
  t.after(srv.close);

  const rRes = await fetch(srv.baseUrl + '/api/onedrive/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://1drv.ms/f/c/0123456789abcdef/FakeShareId?e=AbC123' }),
  });
  assert.equal(rRes.status, 200);
  const meta = await rRes.json();
  assert.equal(meta.name, 'My OneDrive Vault');

  const rList = await fetch(srv.baseUrl + '/api/onedrive/list', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiBase: meta.apiBase, driveId: meta.driveId, itemId: meta.id, mode: meta.mode }),
  });
  assert.equal(rList.status, 200);
  const listed = await rList.json();
  assert.equal(listed.items[0].name, 'pic.png');

  const rDl = await fetch(srv.baseUrl + '/api/onedrive/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: listed.items[0].downloadUrl, apiBase: meta.apiBase, driveId: meta.driveId, itemId: listed.items[0].id }),
  });
  assert.equal(rDl.status, 200);
  const got = Buffer.from(await rDl.arrayBuffer());
  assert.deepEqual(got, binBytes);
});

test('OneDrive Express router uses $top=2000, accepts valid client badgerToken on cold instance, rejects CRLF tokens, and refreshes on 401', async (t) => {
  let badgerCalls = 0;
  let seenAuth = [];
  let seenListUrl = '';
  let failFirstListWith401 = true;

  const mockFetch = async (url, init) => {
    const s = String(url);
    if (s === 'https://api-badgerp.svc.ms/v1.0/token') {
      badgerCalls++;
      return new Response(JSON.stringify({
        authScheme: 'Badger',
        token: 'server-tok-' + badgerCalls + '-abcdefghijklmnop',
        expiryTimeUtc: new Date(Date.now() + 3600_000).toISOString(),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (s.includes('/shares/') && s.endsWith('/driveItem')) {
      return new Response(JSON.stringify({
        '@odata.context': 'https://my.microsoftpersonalcontent.com/personal/xyz/_api/v2.0/$metadata#items/$entity',
        id: 'root-id',
        name: 'Vault',
        folder: { childCount: 0 },
        parentReference: { driveId: 'drv-xyz' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (s.includes('/drives/drv-xyz/items/root-id/children')) {
      seenListUrl = s;
      seenAuth.push(init && init.headers && init.headers.Authorization);
      if (failFirstListWith401) {
        failFirstListWith401 = false;
        return new Response('unauthorized', { status: 401 });
      }
      return new Response(JSON.stringify({ value: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error('unexpected fetch: ' + s);
  };

  // Router 1: resolve returns badgerToken
  const srv1 = await startRouterServer(mockFetch);
  t.after(srv1.close);
  const resResolve = await fetch(srv1.baseUrl + '/api/onedrive/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://1drv.ms/f/c/0123456789abcdef/Fake?e=1' }),
  });
  assert.equal(resResolve.status, 200);
  const resolved = await resResolve.json();
  assert.ok(resolved.badgerToken);
  assert.ok(resolved.badgerExpiryMs > Date.now());
  assert.equal(badgerCalls, 1);

  // Router 2: cold instance with no cached token; supplied valid badgerToken skips initial token fetch, then 401 refreshes
  const srv2 = await startRouterServer(mockFetch);
  t.after(srv2.close);
  const validClientTok = 'client-supplied-badger-token-0123456789';
  const resList = await fetch(srv2.baseUrl + '/api/onedrive/list', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      apiBase: resolved.apiBase,
      driveId: resolved.driveId,
      itemId: resolved.id,
      mode: resolved.mode,
      badgerToken: validClientTok,
    }),
  });
  assert.equal(resList.status, 200);
  const listData = await resList.json();
  assert.match(seenListUrl, /\$top=2000/);
  assert.equal(seenAuth[0], 'Badger ' + validClientTok);
  assert.equal(badgerCalls, 2);
  assert.equal(listData.badgerToken, 'server-tok-2-abcdefghijklmnop');

  // Router 3: cold instance rejects CRLF / header-injection badgerToken and falls back cleanly to server token
  const srv3 = await startRouterServer(mockFetch);
  t.after(srv3.close);
  seenAuth = [];
  const resInj = await fetch(srv3.baseUrl + '/api/onedrive/list', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      apiBase: resolved.apiBase,
      driveId: resolved.driveId,
      itemId: resolved.id,
      mode: resolved.mode,
      badgerToken: 'bad-tok\r\nX-Injected: evil',
    }),
  });
  assert.equal(resInj.status, 200);
  assert.equal(badgerCalls, 3);
  assert.equal(seenAuth[0], 'Badger server-tok-3-abcdefghijklmnop');
});
