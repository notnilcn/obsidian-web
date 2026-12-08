// Integration test for scripts/build-assets.sh's config-driven behavior
// (docs/plans/deploy-config.md §4 Commit 3): plugins install/enabled must
// follow src/config/deploy-config.json (not the old hardcoded values), and
// the CF build must inject window.__owConfigInjected into index.html BEFORE
// the deploy-config.js loader tag.
//
// Runs the REAL build script against the REAL vendor/obsidian-mobile bundle
// and the REAL committed config — same pattern as proxy-worker.test.js
// exercising real network (LiveSync download). The LiveSync-specific
// assertion is soft (only checked when the download actually succeeded) so
// this test doesn't flake when the sandbox has no network — the
// config-driven layout-switcher + injected-config assertions below never
// depend on the network and always run.
//
// Run: bun test src/deployments/cloudflare/test/build-assets.test.js

import { expect, test } from 'bun:test';
import { execSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CF_DIR = path.resolve(__dirname, '..');
const MAIN_DIR = path.resolve(CF_DIR, '..', '..', '..');
const PUBLIC_DIR = path.join(MAIN_DIR, '.tmp', 'deployments', 'cloudflare', 'public');
const CONFIG_PATH = path.join(MAIN_DIR, 'src', 'config', 'deploy-config.json');

test('build-assets.sh: plugins install/enabled follow config.json + index.html gets window.__owConfigInjected before deploy-config.js', () => {
  execSync('bash scripts/build-assets.sh', {
    cwd: CF_DIR,
    stdio: 'pipe',
    timeout: 120000,
  });

  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'system-plugins', 'manifest.json'), 'utf8'));
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');

  // ── layout-switcher: config-driven, no network dependency ────────────────
  const layout = manifest.plugins.find((p) => p.id === 'obsidian-web-layout');
  if (config.plugins['obsidian-web-layout'].install) {
    expect(layout).toBeTruthy();
    expect(layout.enabled).toBe(config.plugins['obsidian-web-layout'].enabled);
  } else {
    expect(layout).toBeUndefined();
  }
  expect(fs.existsSync(path.join(PUBLIC_DIR, 'system-plugins', 'obsidian-web-layout'))).toBe(
    config.plugins['obsidian-web-layout'].install,
  );

  // ── LiveSync: install gate is config-driven and network-independent; the
  // `enabled` flag is only checkable if the (network-dependent) download
  // actually produced a manifest entry.
  const liveSyncEntry = manifest.plugins.find((p) => p.id === 'obsidian-livesync');
  if (config.plugins['obsidian-livesync'].install) {
    if (liveSyncEntry) {
      expect(liveSyncEntry.enabled).toBe(config.plugins['obsidian-livesync'].enabled);
    } // else: network unavailable in this environment — build.sh already WARNs and continues, nothing more to assert.
  } else {
    expect(liveSyncEntry).toBeUndefined();
  }

  // ── window.__owConfigInjected: marker replaced, positioned before the
  // deploy-config.js loader tag (order is load-bearing — see
  // deploy-config.js comment).
  expect(html).not.toContain('<!-- OW_CONFIG_INJECT -->');
  const expectedSnippet = '<script>window.__owConfigInjected=' + JSON.stringify(config) + '</script>';
  expect(html).toContain(expectedSnippet);
  // (search for the actual <script src="..."> tag, not just any mention of
  // "deploy-config.js" — the comment above the marker also names the file.)
  expect(html.indexOf(expectedSnippet)).toBeLessThan(html.indexOf('src="/client-mobile/deploy-config.js'));
}, 120000);

// ── §3.2/§3.4 — client-only backend flag + version (docs/plans/client-only-resilience.md) ──

const VERSION_PATH = path.join(MAIN_DIR, 'src', 'config', 'version.json');

test('build-assets.sh: index.html gets window.__owBackend="none" + window.__owVersion + window.__owDemoContent before deploy-config.js', () => {
  execSync('bash scripts/build-assets.sh', {
    cwd: CF_DIR,
    stdio: 'pipe',
    timeout: 120000,
  });

  const version = JSON.parse(fs.readFileSync(VERSION_PATH, 'utf8')).version;
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const demoHash = crypto
    .createHash('sha256')
    .update(fs.readFileSync(path.join(PUBLIC_DIR, 'example-vault.json')))
    .digest('hex')
    .slice(0, 16);

  expect(html).not.toContain('<!-- OW_BACKEND_INJECT -->');
  const expectedSnippet = '<script>window.__owBackend="none";window.__owVersion=' + JSON.stringify(version) +
    ';window.__owDemoContent=' + JSON.stringify(demoHash) + ';</script>';
  expect(html).toContain(expectedSnippet);
  expect(html.indexOf(expectedSnippet)).toBeLessThan(html.indexOf('src="/client-mobile/deploy-config.js'));
}, 120000);

// DoD#11 — the injection step must be a bare command (not swallowed by `if
// node ...; then` under `set -e`, the exact pitfall already hit once at the
// LiveSync step in this same script — see §3.2 finding). A source index.html
// missing the marker must fail the BUILD loudly, never silently ship a
// client-only bundle without window.__owBackend.
test('build-assets.sh: FAILS loudly (nonzero exit) when OW_BACKEND_INJECT marker is missing from the source index.html', () => {
  const SRC_HTML = path.join(MAIN_DIR, 'src', 'client-mobile', 'index.html');
  const original = fs.readFileSync(SRC_HTML, 'utf8');
  expect(original).toContain('<!-- OW_BACKEND_INJECT -->');   // sanity: marker really is there normally
  const mutated = original.replace('<!-- OW_BACKEND_INJECT -->', '');
  fs.writeFileSync(SRC_HTML, mutated);
  try {
    let threw = false;
    try {
      execSync('bash scripts/build-assets.sh', { cwd: CF_DIR, stdio: 'pipe', timeout: 120000 });
    } catch (err) {
      threw = true;
      expect(err.status).not.toBe(0);
      expect(String(err.stderr)).toContain('OW_BACKEND_INJECT marker not found');
    }
    expect(threw).toBe(true);
  } finally {
    fs.writeFileSync(SRC_HTML, original);   // restore regardless of pass/fail
  }
}, 120000);

// ── guard-deploy-target.sh (docs/plans/demo-origin-split.md §4 Commit 5,
// DoD#8) — the one failure mode in this slice that reaches real visitors
// without any test noticing otherwise: the artifact itself is fine, it just
// got uploaded to the wrong target (demo → main, or vice versa). Anchors are
// `"demoVault":{"enabled":true` and `"defaultRepo":{"enabled":true` (WITH the
// key name — avigail finding 4: a bare `"enabled":true` search
// false-positives on the main artifact too, via deploy-config.json's
// obsidian-web-layout plugin entry).
//
// With three profiles the guard derives the artifact's profile and compares,
// so EVERY wrong pairing is covered, not just the two the demo/main split had
// — hence the exhaustive matrix below rather than four hand-picked cases.

function runGuard(target) {
  return execSync(`bash scripts/guard-deploy-target.sh ${target}`, { cwd: CF_DIR, stdio: 'pipe', timeout: 120000 });
}

function runBuild(profile) {
  const env = { ...process.env };
  if (!profile || profile === 'main') {
    delete env.OW_PROFILE;
  } else {
    env.OW_PROFILE = profile;
  }
  return execSync('bash scripts/build-assets.sh', { cwd: CF_DIR, stdio: 'pipe', timeout: 120000, env });
}

for (const profile of ['main', 'demo', 'gdd']) {
  for (const target of ['main', 'demo', 'gdd']) {
    const shouldPass = profile === target;

    test(`guard-deploy-target.sh: a '${profile}' artifact ${shouldPass ? 'passes' : 'is blocked'} against the '${target}' target`, () => {
      runBuild(profile);

      if (shouldPass) {
        expect(() => runGuard(target)).not.toThrow();
        return;
      }

      let threw = false;
      try {
        runGuard(target);
      } catch (err) {
        threw = true;
        expect(err.status).not.toBe(0);
        expect(String(err.stdout)).toContain(`refusing to deploy a '${profile}' artifact to the '${target}' target`);
      }
      expect(threw).toBe(true);
    }, 180000);
  }
}

test('guard-deploy-target.sh: rejects an unknown/missing target argument', () => {
  let threw = false;
  try {
    execSync('bash scripts/guard-deploy-target.sh', { cwd: CF_DIR, stdio: 'pipe', timeout: 120000 });
  } catch (err) {
    threw = true;
    expect(err.status).not.toBe(0);
  }
  expect(threw).toBe(true);
});

// ── _headers (docs/plans/demo-origin-split.md §4 Commit 6, DoD#16) — demo
// profile only, overrides the branch-alias noindex Cloudflare would
// otherwise inject (measured 2026-07-28, see the build-assets.sh comment).
// The main/default profile must NOT get this file — it's already the
// production target.

test('build-assets.sh: _headers is written for the demo profile only, main profile has none', () => {
  runBuild('main');
  expect(fs.existsSync(path.join(PUBLIC_DIR, '_headers'))).toBe(false);

  runBuild('demo');
  const headersPath = path.join(PUBLIC_DIR, '_headers');
  expect(fs.existsSync(headersPath)).toBe(true);
  expect(fs.readFileSync(headersPath, 'utf8')).toBe('/*\n  X-Robots-Tag: index, follow\n');
}, 120000);

test('build-assets.sh: public output contains every boot asset in MOBILE_SCRIPTS plus bridge, CSS, and worker', () => {
  execSync('bash scripts/build-assets.sh', { cwd: CF_DIR, stdio: 'pipe', timeout: 120000 });

  const bootJs = fs.readFileSync(path.join(MAIN_DIR, 'src', 'client-mobile', 'boot.js'), 'utf8');
  const mobileMatch = bootJs.match(/const MOBILE_SCRIPTS = \[([\s\S]*?)\];/);
  expect(mobileMatch).toBeTruthy();
  const mobileScripts = [...mobileMatch[1].matchAll(/'(\/[^']+)'/g)].map((m) => m[1]);
  expect(mobileScripts.length).toBeGreaterThan(0);

  const requiredAssets = [
    ...mobileScripts,
    '/obsidian-mobile/native-bridge.js',
    '/obsidian-mobile/app.css',
    '/worker.js',
    '/client-mobile/storage/onedrive-vault.js',
    '/client-mobile/storage/site-reset.js',
  ];

  for (const asset of requiredAssets) {
    const filePath = path.join(PUBLIC_DIR, asset.slice(1));
    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.statSync(filePath).size).toBeGreaterThan(0);
  }

  const builtHtml = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  expect(builtHtml).toContain('src="/client-mobile/storage/onedrive-vault.js');
  expect(builtHtml).toContain('src="/client-mobile/storage/site-reset.js');
}, 120000);

test('build-assets.sh: packages all 6 bundled community plugins with bit-exact .wasm binaries and zero data.json/.gitignore', () => {
  execSync('bash scripts/build-assets.sh', { cwd: CF_DIR, stdio: 'pipe', timeout: 120000 });

  const bundledDir = path.join(PUBLIC_DIR, 'bundled-plugins');
  const manifestPath = path.join(bundledDir, 'manifest.json');
  expect(fs.existsSync(manifestPath)).toBe(true);

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const expectedIds = [
    'advanced-canvas',
    'local-html-embed',
    'obsidian-custom-frames',
    'obsidian-web-layout',
    'office-suite',
    'sync-embeds',
    'vscode-editor',
  ];
  expect(manifest.plugins.map((p) => p.id)).toEqual(expectedIds);

  for (const plugin of manifest.plugins) {
    expect(plugin.enabled).toBe(true);
    for (const file of plugin.files) {
      const outFile = path.join(bundledDir, plugin.id, ...file.name.split('/'));
      expect(fs.existsSync(outFile)).toBe(true);
      expect(fs.statSync(outFile).size).toBe(file.size);
    }
    expect(fs.existsSync(path.join(bundledDir, plugin.id, 'data.json'))).toBe(false);
    expect(fs.existsSync(path.join(bundledDir, plugin.id, '.gitignore'))).toBe(false);
  }

  const vscodeEntry = manifest.plugins.find((p) => p.id === 'vscode-editor');
  for (const wasmName of ['tree-sitter-c_sharp.wasm', 'tree-sitter-rust.wasm', 'web-tree-sitter.wasm']) {
    const fileMeta = vscodeEntry.files.find((f) => f.name === wasmName);
    expect(fileMeta).toBeTruthy();
    expect(fileMeta.binary).toBe(true);
    const srcHash = crypto.createHash('sha256')
      .update(fs.readFileSync(path.join(MAIN_DIR, 'src', 'bundled-plugins', 'vscode-editor', wasmName)))
      .digest('hex');
    const outHash = crypto.createHash('sha256')
      .update(fs.readFileSync(path.join(bundledDir, 'vscode-editor', wasmName)))
      .digest('hex');
    expect(outHash).toBe(srcHash);
  }
}, 120000);
