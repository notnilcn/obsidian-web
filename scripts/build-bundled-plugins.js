'use strict';

/**
 * Discover and package bundled community plugins from `src/bundled-plugins/`.
 *
 * Used both at build time (Cloudflare static build in build-assets.sh) and
 * dynamically at request/startup time by the Node runtime-server.
 *
 * Excludes personal/state files (data.json, dotfiles, node_modules) and marks
 * non-text assets (e.g. .wasm, .png, .woff2) as `binary: true` so clients can
 * write/serve them without UTF-8 decoding corruption.
 */

const fs = require('fs');
const path = require('path');

const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.json', '.css', '.txt', '.md',
  '.svg', '.html', '.htm', '.xml', '.yml', '.yaml', '.map',
]);

function isBinaryFile(relPath) {
  const ext = path.extname(String(relPath || '')).toLowerCase();
  if (!ext) return true;
  return !TEXT_EXTENSIONS.has(ext);
}

function shouldExcludeEntry(name) {
  if (!name || typeof name !== 'string') return true;
  if (name === 'data.json' || name === 'node_modules') return true;
  if (name.startsWith('.')) return true;
  return false;
}

function collectFilesRecursively(rootDir, relPrefix, out) {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (shouldExcludeEntry(entry.name)) continue;
    const absPath = path.join(rootDir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectFilesRecursively(absPath, relPath, out);
    } else if (entry.isFile()) {
      const stat = fs.statSync(absPath);
      out.push({
        name: relPath,
        size: stat.size,
        binary: isBinaryFile(relPath),
      });
    }
  }
}

function discoverBundledPlugins(srcDir, config) {
  if (config && config.bundledPlugins && config.bundledPlugins.enabled === false) {
    return [];
  }

  const overrides = (config && config.bundledPlugins && config.bundledPlugins.overrides) || {};
  const legacyPlugins = (config && config.plugins) || {};

  let entries;
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }

  const plugins = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || shouldExcludeEntry(entry.name)) continue;
    const dirName = entry.name;
    const pluginDir = path.join(srcDir, dirName);
    const manifestPath = path.join(pluginDir, 'manifest.json');

    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      console.warn(`[bundled-plugins] skipping ${dirName}: cannot read manifest.json (${err.message})`);
      continue;
    }

    if (!manifest || typeof manifest.id !== 'string' || !manifest.id) {
      console.warn(`[bundled-plugins] skipping ${dirName}: manifest.json missing string id`);
      continue;
    }
    if (manifest.id !== dirName) {
      console.warn(`[bundled-plugins] skipping ${dirName}: folder name does not match manifest id "${manifest.id}"`);
      continue;
    }

    const mainPath = path.join(pluginDir, 'main.js');
    try {
      if (!fs.statSync(mainPath).isFile()) {
        console.warn(`[bundled-plugins] skipping ${dirName}: main.js is not a file`);
        continue;
      }
    } catch (_) {
      console.warn(`[bundled-plugins] skipping ${dirName}: missing main.js`);
      continue;
    }

    const id = manifest.id;
    const override = Object.assign(
      {},
      Object.prototype.hasOwnProperty.call(legacyPlugins, id) ? legacyPlugins[id] : {},
      Object.prototype.hasOwnProperty.call(overrides, id) ? overrides[id] : {},
    );
    if (override.install === false) continue;

    const enabled = typeof override.enabled === 'boolean' ? override.enabled : true;
    const files = [];
    collectFilesRecursively(pluginDir, '', files);
    files.sort((a, b) => a.name.localeCompare(b.name));

    plugins.push({
      id,
      version: typeof manifest.version === 'string' ? manifest.version : '0.0.0',
      enabled,
      dir: pluginDir,
      files,
    });
  }

  return plugins;
}

function buildBundledPlugins({ srcDir, outDir, config }) {
  const discovered = discoverBundledPlugins(srcDir, config);
  fs.mkdirSync(outDir, { recursive: true });

  for (const plugin of discovered) {
    const destRoot = path.join(outDir, plugin.id);
    fs.mkdirSync(destRoot, { recursive: true });
    for (const file of plugin.files) {
      const srcFile = path.join(plugin.dir, ...file.name.split('/'));
      const destFile = path.join(destRoot, ...file.name.split('/'));
      fs.mkdirSync(path.dirname(destFile), { recursive: true });
      fs.copyFileSync(srcFile, destFile);
    }
  }

  const manifest = {
    plugins: discovered.map(({ id, version, enabled, files }) => ({
      id,
      version,
      enabled,
      files,
    })),
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest));
  return manifest;
}

function parseCliArgs(argv) {
  const repoRoot = path.resolve(__dirname, '..');
  const opts = {
    srcDir: path.join(repoRoot, 'src', 'bundled-plugins'),
    outDir: path.join(repoRoot, '.tmp', 'deployments', 'cloudflare', 'public', 'bundled-plugins'),
    configPath: path.join(repoRoot, 'src', 'config', 'deploy-config.json'),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--src' && i + 1 < argv.length) {
      opts.srcDir = path.resolve(argv[++i]);
    } else if (arg === '--out' && i + 1 < argv.length) {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg === '--config' && i + 1 < argv.length) {
      opts.configPath = path.resolve(argv[++i]);
    }
  }
  return opts;
}

if (require.main === module) {
  const opts = parseCliArgs(process.argv.slice(2));
  let config = {};
  if (opts.configPath && fs.existsSync(opts.configPath)) {
    config = JSON.parse(fs.readFileSync(opts.configPath, 'utf8'));
  }
  const manifest = buildBundledPlugins({
    srcDir: opts.srcDir,
    outDir: opts.outDir,
    config,
  });
  const fileCount = manifest.plugins.reduce((sum, p) => sum + p.files.length, 0);
  console.log(`[bundled-plugins] packaged ${manifest.plugins.length} plugins (${fileCount} files) into ${opts.outDir}`);
}

module.exports = {
  TEXT_EXTENSIONS,
  isBinaryFile,
  shouldExcludeEntry,
  discoverBundledPlugins,
  buildBundledPlugins,
};
