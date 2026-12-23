'use strict';
/**
 * Trilium AI Connect — Servio sidecar for Trilium Notes (TriliumNext 0.9x+ / ETAPI).
 *
 * 2.0.0 is a rewrite (Deep Research round 440, 2026-12-23). 1.x had no inbound auth (anyone who reached the port could call tools with the ETAPI token —
 * which in Trilium can do everything: create, change and DELETE any note), listened on 0.0.0.0, and shipped 7 write tools (createNote, updateNote,
 * updateNoteContent, deleteNote, createAttribute, deleteAttribute, createBranch) in the free package. Now:
 *   - inbound: OAuth 2 + PKCE, scope check, per-user rate limit, 127.0.0.1 bind (servio-sidecar-kit 1.2.0, vendored in src/lib);
 *   - upstream: src/services/triliumApi.js — ids validated + encoded, final URL re-checked, timeouts, size caps, GET only;
 *   - visibility: src/services/scope.js — exposed subtree, protected notes, #aiHidden branches and system notes are invisible;
 *   - core = 23 READ tools (src/tools.js). Write / admin tools: trilium-ai-connect-pro.
 * Run: TRILIUM_URL=… TRILIUM_TOKEN=… [TRILIUM_ROOT_NOTE_ID=…] SERVIO_PUBLIC_URL=https://… SERVIO_USERS_FILE=… node src/index.js   (listens on 127.0.0.1:${PORT:-3240})
 */
const express = require('express');
const { createServio, listen } = require('./lib/servio-sidecar-kit');
const { createClient } = require('./services/triliumApi');
const { tools } = require('./tools');

const PORT = 3240;

function createApp(opts = {}) {
  const api = opts.api || createClient(opts.upstreamEnv || process.env);
  const list = tools(api);
  const servio = createServio({
    slug: 'trilium-ai-connect',
    name: 'Trilium AI Connect',
    version: require('../package.json').version,
    description: 'Trilium Notes (notes, tree, labels and relations, revisions, attachments) as read-only Servio tools',
    tools: list,
    port: PORT,
    env: opts.env,
    dataDir: opts.dataDir,
    users: opts.users,
    clients: opts.clients,
    execute: async (tool, params) => tool.handler(params || {}),
  });
  return servio.mount(express(), express);
}

if (require.main === module) {
  listen(createApp(), { port: Number(process.env.PORT || PORT), label: 'Trilium AI Connect' });
}

module.exports = { createApp };
