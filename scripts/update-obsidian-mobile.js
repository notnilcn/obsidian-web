#!/usr/bin/env node
'use strict';

/**
 * update-obsidian-mobile.js
 *
 * Downloads the official Obsidian Android APK from GitHub releases and
 * extracts the web assets into obsidian-mobile/.
 *
 * The APK is a ZIP archive.  We pull out exactly the files that the mobile
 * web wrapper needs and discard the rest.
 *
 * Usage:
 *   node scripts/update-obsidian-mobile.js
 *   node scripts/update-obsidian-mobile.js --version 1.12.7
 *   node scripts/update-obsidian-mobile.js --version latest
 *   node scripts/update-obsidian-mobile.js --force
 *   node scripts/update-obsidian-mobile.js --no-cache
 */

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const https = require('https');
const path = require('path');
const { pipeline } = require('stream/promises');
const zlib = require('zlib');

const { applyPatches } = require('./patch-obsidian-mobile');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const CACHE_DIR    = path.join(PROJECT_ROOT, '.tmp', 'cache', 'obsidian-releases');
const TARGET_DIR   = path.join(PROJECT_ROOT, 'vendor', 'obsidian-mobile');
const GITHUB_API   = 'https://api.github.com/repos/obsidianmd/obsidian-releases/releases';
const USER_AGENT   = 'obsidian-web-updater';

// The vendored bundle is PINNED, not "latest": Obsidian 1.13 added a Capacitor
// App.getInfo() `terms` acknowledgement for unrestricted distribution that this
// host does not provide, so 1.13+ boots to a blank screen. See README
// "Obsidian Version" and docs/plans/restructure/ROADMAP.md (decision 10).
// Keep in sync with the generated src/client-mobile/obsidian-version.js.
const PINNED_VERSION = '1.12.7';

// Files to extract from the APK (ZIP path → target relative path).
// All paths inside the APK are under assets/.
const EXTRACT_MAP = {
  'assets/native-bridge.js':       'native-bridge.js',
  'assets/public/app.js':          'app.js',
  'assets/public/app.css':         'app.css',
  'assets/public/worker.js':       'worker.js',
  'assets/public/cordova.js':      'cordova.js',
  'assets/public/cordova_plugins.js': 'cordova_plugins.js',
  'assets/public/enhance.js':      'enhance.js',
  'assets/public/i18n.js':         'i18n.js',
  'assets/public/sim.js':          'sim.js',
};

// Directory prefixes to extract recursively.
const EXTRACT_DIRS = [
  { apk: 'assets/public/i18n/', target: 'i18n/' },
  { apk: 'assets/public/lib/',  target: 'lib/'  },
];

const REQUIRED_FILES = [
  'app.js',
  'app.css',
  'native-bridge.js',
  'worker.js',
  'enhance.js',
  'i18n.js',
  'lib/codemirror/codemirror.js',
  'lib/codemirror/overlay.js',
  'lib/codemirror/markdown.js',
  'lib/codemirror/cm-addons.js',
  'lib/codemirror/vim.js',
  'lib/codemirror/meta.min.js',
  'lib/moment.min.js',
  'lib/pixi.min.js',
  'lib/i18next.min.js',
  'lib/scrypt.js',
  'lib/turndown.js',
];

// ── helpers ──────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  // version: null means the pinned supported release (PINNED_VERSION); the
  // literal string "latest" is the explicit opt-in to the newest release.
  const opts = { version: null, force: false, keepCache: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--version') {
      opts.version = argv[++i];
      if (!opts.version) throw new Error('--version requires a value');
    } else if (arg.startsWith('--version=')) {
      opts.version = arg.slice('--version='.length);
    } else if (arg === '--force')    { opts.force = true; }
    else if (arg === '--no-cache')   { opts.keepCache = false; }
    else if (arg === '--help' || arg === '-h') { opts.help = true; }
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function withRetries(label, fn, attempts = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { return await fn(); } catch (err) {
      lastErr = err;
      if (err.retryable === false || attempt === attempts) break;
      console.warn(`${label} failed (${err.message}); retrying ${attempt + 1}/${attempts}…`);
      await sleep(attempt * 1000);
    }
  }
  throw lastErr;
}

function request(url, { json = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        Accept: json ? 'application/vnd.github+json' : 'application/octet-stream',
        'User-Agent': USER_AGENT,
      },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        resolve(request(new URL(res.headers.location, url).toString(), { json }));
        return;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const err = new Error(`HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString().slice(0, 200)}`);
          err.retryable = res.statusCode >= 500;
          reject(err);
        });
        return;
      }
      resolve(res);
    });
    req.on('error', err => { err.retryable = true; reject(err); });
  });
}

async function getJson(url) {
  return withRetries(`GET ${url}`, async () => {
    const res = await request(url, { json: true });
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  });
}

async function fetchRelease(version) {
  if (!version) return getJson(`${GITHUB_API}/latest`);
  const tag = version.startsWith('v') ? version : `v${version}`;
  return getJson(`${GITHUB_API}/tags/${encodeURIComponent(tag)}`);
}

function findApkAsset(release) {
  const assets = Array.isArray(release.assets) ? release.assets : [];
  return assets.find(a => /^Obsidian-[\d.]+\.apk$/i.test(a.name));
}

async function fileExists(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}

async function downloadFile(asset, destination, force) {
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  if (!force && await fileExists(destination)) {
    console.log(`  Using cached ${path.relative(PROJECT_ROOT, destination)}`);
    return;
  }
  console.log(`  Downloading ${asset.name} (${(asset.size / 1e6).toFixed(1)} MB)…`);
  await withRetries(`download ${asset.name}`, async () => {
    const tmp = `${destination}.download`;
    await fsp.rm(tmp, { force: true });
    try {
      const res = await request(asset.browser_download_url);
      await pipeline(res, fs.createWriteStream(tmp));
      await fsp.rename(tmp, destination);
    } catch (err) {
      await fsp.rm(tmp, { force: true });
      throw err;
    }
  });
}

// ── APK extraction ────────────────────────────────────────────────────────────

function safeJoin(root, relativePath) {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, relativePath);
  if (!resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Refusing to extract path outside target directory: ${relativePath}`);
  }
  return resolved;
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) return i;
    }
  }
  throw new Error('Invalid APK/ZIP archive: End of Central Directory record not found');
}

function matchExtractTarget(entryName) {
  if (Object.prototype.hasOwnProperty.call(EXTRACT_MAP, entryName)) {
    return { destRel: EXTRACT_MAP[entryName], mapKey: entryName, dirApk: null };
  }
  for (const dir of EXTRACT_DIRS) {
    if (entryName.startsWith(dir.apk)) {
      return {
        destRel: dir.target + entryName.slice(dir.apk.length),
        mapKey: null,
        dirApk: dir.apk,
      };
    }
  }
  return null;
}

async function extractApk(apkPath, targetDir) {
  console.log('  Extracting from APK…');
  const buf = await fsp.readFile(apkPath);
  const eocd = findEocdOffset(buf);

  const cdCount = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdCount === 0xffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 APKs are not supported');
  }

  const fileSizes = new Map();
  const dirCounts = new Map(EXTRACT_DIRS.map(d => [d.apk, 0]));
  const ensuredDirs = new Set();

  let pos = cdOffset;
  for (let i = 0; i < cdCount; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory header at offset ${pos}`);
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen > buf.length) {
      throw new Error(`Truncated ZIP central directory entry at offset ${pos}`);
    }
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;
    const matched = matchExtractTarget(name);
    if (!matched) continue;

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local file header for ${name}`);
    }
    const lfNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfNameLen + lfExtraLen;
    if (dataStart + compressedSize > buf.length) {
      throw new Error(`Truncated ZIP entry data for ${name}`);
    }

    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) {
      data = raw;
    } else if (method === 8) {
      data = zlib.inflateRawSync(raw);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    if (data.length !== uncompressedSize) {
      throw new Error(`Size mismatch extracting ${name}: expected ${uncompressedSize}, got ${data.length}`);
    }

    const dest = safeJoin(targetDir, matched.destRel);
    const parent = path.dirname(dest);
    if (!ensuredDirs.has(parent)) {
      await fsp.mkdir(parent, { recursive: true });
      ensuredDirs.add(parent);
    }
    await fsp.writeFile(dest, data);

    if (matched.mapKey) {
      fileSizes.set(matched.mapKey, data.length);
    } else if (matched.dirApk) {
      dirCounts.set(matched.dirApk, dirCounts.get(matched.dirApk) + 1);
    }
  }

  for (const [apkRelPath, targetRelPath] of Object.entries(EXTRACT_MAP)) {
    const size = fileSizes.get(apkRelPath);
    if (size === undefined) {
      console.warn(`  Warning: ${apkRelPath} not found in APK`);
      continue;
    }
    console.log(`  ${targetRelPath.padEnd(25)} ${(size / 1024).toFixed(0)} KB`);
  }

  for (const { apk, target } of EXTRACT_DIRS) {
    const count = dirCounts.get(apk) || 0;
    if (count === 0) {
      console.warn(`  Warning: directory ${apk} not found in APK`);
      continue;
    }
    console.log(`  ${target.padEnd(25)} (${count} files)`);
  }
}

async function verifyRequired(targetDir) {
  for (const file of REQUIRED_FILES) {
    const p = path.join(targetDir, file);
    if (!await fileExists(p)) throw new Error(`Required file missing: ${file}`);
  }
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.help) {
    console.log([
      'Usage: node scripts/update-obsidian-mobile.js [options]',
      '',
      'Options:',
      '  --version <ver>  Obsidian version to vendor (default: 1.12.7, the supported pin)',
      '                   Pass "latest" to vendor the newest release (unsupported)',
      '  --force          Re-download even if APK is cached',
      '  --no-cache       Delete downloaded APK after extraction',
      '  -h, --help       Show this help',
    ].join('\n'));
    return;
  }

  // 1. Fetch release metadata. A plain run reproduces the tested pin; only an
  // explicit `--version latest` follows GitHub's newest release.
  const requestedVersion =
    opts.version === 'latest' ? null : (opts.version || PINNED_VERSION);

  console.log(requestedVersion ? `Fetching release ${requestedVersion}…` : 'Fetching latest release…');
  const release = await fetchRelease(requestedVersion);
  const version = release.tag_name.replace(/^v/, '');
  console.log(`Release: ${release.tag_name}`);

  // Write the single source-of-truth version file BEFORE downloading the APK
  // (see docs/plans/electron-shim-foundation.md §3.0) — it's a resolved,
  // concrete version string either way (an explicit --version, or whatever
  // "latest" resolved to), so there is no reason to wait for extraction.
  // This is a TRACKED file. A plain re-run is pinned (PINNED_VERSION), so it
  // reproduces the supported, tested bundle instead of silently jumping to a
  // newer Obsidian that cannot boot here. `--version latest` is the explicit
  // opt-in that overwrites it with whatever is newest.
  const versionFilePath = path.join(PROJECT_ROOT, 'src', 'client-mobile', 'obsidian-version.js');
  const versionFileContent =
    '// GENERATED by scripts/update-obsidian-mobile.js — do not edit.\n' +
    '//\n' +
    '// Single source of truth for the currently-vendored Obsidian mobile version\n' +
    '// string. See docs/plans/electron-shim-foundation.md §3.0 for why every\n' +
    '// reader of the version string must share this one value.\n' +
    '//\n' +
    '// Regenerated by `node scripts/update-obsidian-mobile.js [--version X.Y.Z]`\n' +
    '// every time the vendored bundle is updated — committed so a fresh checkout\n' +
    '// that never ran the script still has a valid value.\n' +
    `window.__owObsidianVersion = '${version}';\n`;
  console.log(`Writing ${path.relative(PROJECT_ROOT, versionFilePath)} (Obsidian ${version})…`);
  await fsp.writeFile(versionFilePath, versionFileContent, 'utf8');

  // 2. Find APK asset
  const apkAsset = findApkAsset(release);
  if (!apkAsset) throw new Error('APK asset not found in release');
  console.log(`APK: ${apkAsset.name}`);

  // 3. Download APK to cache
  const apkCachePath = path.join(CACHE_DIR, apkAsset.name);
  await downloadFile(apkAsset, apkCachePath, opts.force);

  // 4. Extract directly to vendor/obsidian-mobile/
  const targetDir = TARGET_DIR;

  // Clear target before writing fresh files
  await fsp.rm(targetDir, { recursive: true, force: true });
  await fsp.mkdir(targetDir, { recursive: true });

  await extractApk(apkCachePath, targetDir);

  // 5. Apply build-time patches (see scripts/patch-obsidian-mobile.js)
  console.log('Applying patches…');
  await applyPatches(path.join(targetDir, 'app.js'));

  // 6. Verify required files
  await verifyRequired(targetDir);
  console.log(`\nDone. obsidian-mobile/ is ready (Obsidian ${version}).`);

  // 7. Cleanup
  if (!opts.keepCache) {
    await fsp.rm(apkCachePath, { force: true });
    console.log('APK cache cleared.');
  }
}

main().catch(err => { console.error('Error:', err.message); process.exit(1); });
