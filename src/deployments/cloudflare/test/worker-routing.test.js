// Unit tests for Cloudflare Worker SPA fallback routing (src/deployments/cloudflare/index.js).
// Run: bun test src/deployments/cloudflare/test/worker-routing.test.js

import { expect, test, describe } from 'bun:test';
import worker from '../index.js';

function makeEnv(capture) {
  return {
    ASSETS: {
      async fetch(req) {
        capture.fetchedUrl = req.url;
        return new Response('shell', { status: 200 });
      },
    },
  };
}

describe('Cloudflare Worker SPA fallback routing', () => {
  test('rewrites GET SPA routes including /on-this-device/* to root shell / with HTTP 200', async () => {
    const routes = [
      '/starter',
      '/vault',
      '/vault?path=%2Func%2Ffoo%2Fbar',
      '/vault/abc123',
      '/vault/abc123/Docs/Welcome',
      '/vault/C/Users/alice/Downloads/testvault',
      '/vault/unc/fileserver/common/docs',
      '/github/owner/repo',
      '/github/refresh/owner/repo',
      '/github/refresh-all/owner/repo/Docs/Note',
      '/github/reset/owner/repo?ref=main',
      '/github/owner/repo?refresh=1',
      '/on-this-device',
      '/on-this-device/',
      '/on-this-device?path=%5C%5Cfileserver%5Cvaults%5Cteam-notes',
      '/on-this-device/C:/Users/alice/vault',
      '/on-this-device///fileserver/vaults/team-notes',
      '/on-this-device//fileserver/vaults/team-notes',
      '/on-this-device/%5C%5Cfileserver%5Cvaults%5Cteam-notes',
      '/on-this-device/unc/fileserver/vaults/team-notes',
      '/onedrive',
      '/onedrive/',
      '/onedrive?url=https%3A%2F%2F1drv.ms%2Ff%2Fc%2F0123456789abcdef%2FFakeShareId%3Fe%3DAbC123',
      '/onedrive/https://1drv.ms/f/c/0123456789abcdef/FakeShareId?e=AbC123',
      '/onedrive/https:/1drv.ms/f/c/0123456789abcdef/FakeShareId?e=AbC123',
      '/onedrive/1drv.ms/f/c/0123456789abcdef/FakeShareId?e=AbC123',
      '/onedrive/https%3A%2F%2F1drv.ms%2Ff%2Fc%2F0123456789abcdef%2FFakeShareId%3Fe%3DAbC123',
      '/onedrive/refresh/https://1drv.ms/f/c/0123456789abcdef/FakeShareId?e=AbC123',
      '/onedrive/refresh-all/https://1drv.ms/f/c/0123456789abcdef/FakeShareId?e=AbC123',
      '/onedrive/reset/https://1drv.ms/f/c/0123456789abcdef/FakeShareId?e=AbC123',
      '/onedrive/https://1drv.ms/f/c/0123456789abcdef/FakeShareId?e=AbC123&refresh',
    ];

    for (const route of routes) {
      const capture = { fetchedUrl: null };
      const req = new Request('https://obsidian-web-app.pages.dev' + route, { method: 'GET' });
      const res = await worker.fetch(req, makeEnv(capture), { waitUntil() {} });
      expect(res.status).toBe(200);
      expect(capture.fetchedUrl).toBe('https://obsidian-web-app.pages.dev/');
    }
  });

  test('passes through non-SPA routes and non-GET methods unchanged', async () => {
    const passthrough = [
      { method: 'GET', path: '/on-this-device-other' },
      { method: 'GET', path: '/onedrive-other' },
      { method: 'GET', path: '/client-mobile/boot.js' },
      { method: 'POST', path: '/on-this-device/C:/vault' },
      { method: 'POST', path: '/onedrive/https://1drv.ms/f/c/0123/Abc' },
    ];

    for (const item of passthrough) {
      const capture = { fetchedUrl: null };
      const req = new Request('https://obsidian-web-app.pages.dev' + item.path, { method: item.method });
      await worker.fetch(req, makeEnv(capture), { waitUntil() {} });
      expect(capture.fetchedUrl).toBe('https://obsidian-web-app.pages.dev' + item.path);
    }
  });
});
