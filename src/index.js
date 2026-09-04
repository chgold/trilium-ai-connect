const express = require('express');
const fetch = require('node-fetch');

/**
 * Trilium sidecar over the ETAPI. Auth: raw token in the Authorization header
 * (NO "Bearer " prefix — that alias only exists on newer builds). Notes are
 * created at POST /etapi/create-note (NOT /etapi/notes). A note's content is a
 * separate endpoint (/content) and the update body is the raw string, not JSON.
 *
 * Env:
 *   TRILIUM_BASE_URL  e.g. https://notes.example.com
 *   TRILIUM_TOKEN     ETAPI token (Options -> ETAPI)
 */
function baseUrl() {
  const u = process.env.TRILIUM_BASE_URL;
  if (!u) throw new Error('TRILIUM_BASE_URL not set');
  return u.replace(/\/$/, '');
}
function token() {
  const t = process.env.TRILIUM_TOKEN;
  if (!t) throw new Error('TRILIUM_TOKEN not set');
  return t;
}

async function et(path, opts = {}) {
  const headers = { Authorization: token(), Accept: 'application/json', ...(opts.headers || {}) };
  let body = opts.body;
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
  const res = await fetch(`${baseUrl()}/etapi${path}`, { method: opts.method || 'GET', headers, body });
  if (res.status === 204) return { ok: true };
  const text = await res.text();
  if (opts.raw) { if (!res.ok) { const e = new Error(text.slice(0, 200) || `Trilium ${res.status}`); e.statusCode = res.status; e.code = 'trilium_error'; throw e; } return text; }
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_e) { json = { raw: text }; }
  if (!res.ok) {
    const err = new Error(json?.message || text?.slice(0, 200) || `Trilium ${res.status}`);
    err.statusCode = res.status;
    err.code = json?.code || 'trilium_error';
    throw err;
  }
  return json ?? { ok: true };
}

function qs(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue;
    q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}
const noteId = { type: 'object', required: ['noteId'], properties: { noteId: { type: 'string' } } };

const tools = [
  // ── Notes read (3) ──
  {
    name: 'trilium.searchNotes',
    description: 'Search notes. search is required (fulltext, "exact phrase", or #label queries).',
    input_schema: { type: 'object', required: ['search'], properties: { search: { type: 'string' }, fastSearch: { type: 'boolean' }, includeArchivedNotes: { type: 'boolean' }, ancestorNoteId: { type: 'string' }, orderBy: { type: 'string' }, limit: { type: 'integer' } } },
    required_scope: 'read',
    handler: async (p) => et(`/notes${qs({ search: p.search, fastSearch: p.fastSearch, includeArchivedNotes: p.includeArchivedNotes, ancestorNoteId: p.ancestorNoteId, orderBy: p.orderBy, limit: p.limit })}`),
  },
  {
    name: 'trilium.getNote',
    description: 'Get note metadata (title, type, attributes, parents) by id. Content is a separate call.',
    input_schema: noteId,
    required_scope: 'read',
    handler: async (p) => et(`/notes/${encodeURIComponent(p.noteId)}`),
  },
  {
    name: 'trilium.getNoteContent',
    description: 'Get the raw content of a note (HTML for text notes, plain for code).',
    input_schema: noteId,
    required_scope: 'read',
    handler: async (p) => ({ content: await et(`/notes/${encodeURIComponent(p.noteId)}/content`, { raw: true }) }),
  },

  // ── Notes write (4) ──
  {
    name: 'trilium.createNote',
    description: 'Create a note under a parent. mime is required only for code/file/image types.',
    input_schema: { type: 'object', required: ['parentNoteId', 'title', 'type', 'content'], properties: { parentNoteId: { type: 'string', description: 'use "root" for top level' }, title: { type: 'string' }, type: { type: 'string', description: 'text|code|book|render|search|relationMap' }, content: { type: 'string' }, mime: { type: 'string' } } },
    required_scope: 'write',
    handler: async (p) => et('/create-note', { method: 'POST', json: { parentNoteId: p.parentNoteId, title: p.title, type: p.type, content: p.content, mime: p.mime } }),
  },
  {
    name: 'trilium.updateNote',
    description: 'Update note metadata (title/type/mime).',
    input_schema: { type: 'object', required: ['noteId'], properties: { noteId: { type: 'string' }, title: { type: 'string' }, type: { type: 'string' }, mime: { type: 'string' } } },
    required_scope: 'write',
    handler: async (p) => { const body = { title: p.title, type: p.type, mime: p.mime }; Object.keys(body).forEach((k) => body[k] === undefined && delete body[k]); return et(`/notes/${encodeURIComponent(p.noteId)}`, { method: 'PATCH', json: body }); },
  },
  {
    name: 'trilium.updateNoteContent',
    description: 'Replace a note\'s content. The content is sent as a raw string (not JSON).',
    input_schema: { type: 'object', required: ['noteId', 'content'], properties: { noteId: { type: 'string' }, content: { type: 'string' } } },
    required_scope: 'write',
    handler: async (p) => { await et(`/notes/${encodeURIComponent(p.noteId)}/content`, { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: p.content, raw: true }); return { updated: true, noteId: p.noteId }; },
  },
  {
    name: 'trilium.deleteNote',
    description: 'Delete a note (and its branches; child notes with no other parent are removed too).',
    input_schema: noteId,
    required_scope: 'write',
    handler: async (p) => et(`/notes/${encodeURIComponent(p.noteId)}`, { method: 'DELETE' }),
  },

  // ── Attributes (3) ──
  {
    name: 'trilium.createAttribute',
    description: 'Attach a label or relation to a note. For a relation, value is the target noteId.',
    input_schema: { type: 'object', required: ['noteId', 'type', 'name'], properties: { noteId: { type: 'string' }, type: { type: 'string', description: 'label | relation' }, name: { type: 'string' }, value: { type: 'string' }, isInheritable: { type: 'boolean' } } },
    required_scope: 'write',
    handler: async (p) => et('/attributes', { method: 'POST', json: { noteId: p.noteId, type: p.type, name: p.name, value: p.value || '', isInheritable: !!p.isInheritable } }),
  },
  {
    name: 'trilium.getAttribute',
    description: 'Get one attribute by id.',
    input_schema: { type: 'object', required: ['attributeId'], properties: { attributeId: { type: 'string' } } },
    required_scope: 'read',
    handler: async (p) => et(`/attributes/${encodeURIComponent(p.attributeId)}`),
  },
  {
    name: 'trilium.deleteAttribute',
    description: 'Delete an attribute by id.',
    input_schema: { type: 'object', required: ['attributeId'], properties: { attributeId: { type: 'string' } } },
    required_scope: 'write',
    handler: async (p) => et(`/attributes/${encodeURIComponent(p.attributeId)}`, { method: 'DELETE' }),
  },

  // ── Branches + app info (2) ──
  {
    name: 'trilium.createBranch',
    description: 'Place/clone a note under another parent (upsert: 200 if the branch already exists, 201 if new).',
    input_schema: { type: 'object', required: ['noteId', 'parentNoteId'], properties: { noteId: { type: 'string' }, parentNoteId: { type: 'string' }, prefix: { type: 'string' }, notePosition: { type: 'integer' } } },
    required_scope: 'write',
    handler: async (p) => et('/branches', { method: 'POST', json: { noteId: p.noteId, parentNoteId: p.parentNoteId, prefix: p.prefix, notePosition: p.notePosition } }),
  },
  {
    name: 'trilium.getAppInfo',
    description: 'Get Trilium app/version info.',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: async () => et('/app-info'),
  },
];

function loadPro() {
  try {
    const Pro = require('trilium-ai-connect-pro');
    return typeof Pro === 'function' ? Pro({ et, qs }) : (Array.isArray(Pro) ? Pro : []);
  } catch (_e) { return []; }
}

function buildManifest(all) {
  return {
    protocol: 'servio/1.0',
    plugin: { slug: 'trilium-ai-connect', name: 'Trilium AI Connect', version: require('../package.json').version },
    tools: all.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, required_scope: t.required_scope })),
  };
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  const all = [...tools, ...loadPro()];
  const byName = Object.fromEntries(all.map((t) => [t.name, t]));
  app.get('/api/aiconnect-manifest', (req, res) => res.json(buildManifest(all)));
  app.post('/api/aiconnect-tools/:name', async (req, res) => {
    const t = byName[req.params.name];
    if (!t) return res.status(404).json({ success: false, code: 'not_found', error: 'Tool not found' });
    try { res.json({ success: true, data: await t.handler(req.body || {}) }); }
    catch (err) { res.status(err.statusCode || 500).json({ success: false, code: err.code || 'error', error: err.message }); }
  });
  app.get('/health', (req, res) => res.json({ ok: true, tools: all.length }));
  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3136);
  createApp().listen(port, '0.0.0.0', () => console.log(`Trilium AI Connect on ${port}`));
}

module.exports = { createApp, et, tools };
