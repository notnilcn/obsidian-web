/**
 * Static-style distribution endpoints for bundled community plugins
 * (`src/bundled-plugins/`) on the Node runtime-server:
 *
 *   GET /bundled-plugins/manifest.json
 *   GET /bundled-plugins/:id/*
 */

'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');

const { discoverBundledPlugins } = require('../../../../scripts/build-bundled-plugins');

const MIME_BY_EXT = {
  '.json': 'application/json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function createBundledPluginsRouter(projectRoot) {
  const router = express.Router();
  const root = projectRoot || path.resolve(__dirname, '..', '..', '..', '..');
  const srcDir = path.join(root, 'src', 'bundled-plugins');
  const configPath = path.join(root, 'src', 'config', 'deploy-config.json');

  function loadConfig() {
    try {
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (_) {
      return {};
    }
  }

  function getPlugins() {
    return discoverBundledPlugins(srcDir, loadConfig());
  }

  router.get('/manifest.json', (_req, res) => {
    const plugins = getPlugins().map(({ id, version, enabled, files }) => ({
      id,
      version,
      enabled,
      files,
    }));
    res.setHeader('Cache-Control', 'no-cache');
    res.json({ plugins });
  });

  router.get('/:id/*', (req, res) => {
    const id = req.params.id;
    let relFile = req.params[0] || '';
    try {
      relFile = relFile.split('/').map(decodeURIComponent).join('/');
    } catch (_) {
      return res.status(400).json({ error: 'invalid path' });
    }
    relFile = relFile.replace(/^\/+|\/+$/g, '');

    if (!id || !relFile || relFile === 'data.json' || relFile.split('/').some((s) => !s || s === '..' || s.startsWith('.'))) {
      return res.status(404).json({ error: 'not found' });
    }

    const plugin = getPlugins().find((p) => p.id === id);
    if (!plugin) {
      return res.status(404).json({ error: 'not found' });
    }

    const entry = plugin.files.find((f) => f.name === relFile);
    if (!entry) {
      return res.status(404).json({ error: 'not found' });
    }

    const pluginRoot = path.resolve(plugin.dir);
    const absPath = path.resolve(pluginRoot, ...entry.name.split('/'));
    if (!absPath.startsWith(pluginRoot + path.sep)) {
      return res.status(404).json({ error: 'not found' });
    }

    const ext = path.extname(absPath).toLowerCase();
    res.type(MIME_BY_EXT[ext] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(absPath);
  });

  return router;
}

module.exports = createBundledPluginsRouter;
