'use strict';
/**
 * Trilium AI Connect — core (free) tools. READ ONLY: every tool has required_scope 'read' and the client can only send GET. Write / admin tools: Pro
 * (separate package, user confirmation needed there).
 * Built against Trilium 0.108.1 (ETAPI) — Deep Research round 440; every endpoint was called live. Endpoints that do not exist (children / parents / attributes /
 * links / path / recent …) and the browser-session API (/api/*, needs a login cookie + CSRF token, not an ETAPI token) are NOT used: those answers are computed here
 * from getNote (which carries parent / child ids and attributes). Three ETAPI GETs WRITE (inbox/{date}, calendar/days|weeks|months|years/{date} create the
 * note when it is missing — verified live) and are therefore not in the core: findDayNote looks a day note up by its #dateNote label instead.
 *
 * What a tool shows is decided by src/services/scope.js (subtree + protected + #aiHidden + system notes). Hidden notes answer exactly like missing ones.
 */
const { path, v, bad, fail } = require('./services/triliumApi');
const { createScope } = require('./services/scope');

const CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/; // eslint-disable-line no-control-regex
function str(p, k, max = 200) {
  const val = p[k];
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val !== 'string' || val.length > max) throw bad(`${k} must be a string of at most ${max} characters`);
  if (CTRL.test(val)) throw bad(`${k} contains control characters`);
  return val;
}
function req(p, k) { if (p[k] === undefined || p[k] === null || p[k] === '') throw bad(`${k} is required`); return p[k]; }
function intIn(p, k, def, min, max) {
  if (p[k] === undefined || p[k] === null || p[k] === '') return def;
  const n = Number(p[k]);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${k} must be an integer ${min}..${max}`);
  return n;
}
function bool(p, k) { if (p[k] === undefined) return undefined; if (typeof p[k] !== 'boolean') throw bad(`${k} must be true or false`); return p[k]; }
const one = (x) => ({ one: x });
const NAME_RE = /^[A-Za-z0-9_:-]{1,60}$/;
const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const TEXT_TYPES = new Set(['text', 'code', 'render', 'book', 'search', 'relationMap', 'mermaid', 'canvas', 'mindMap', 'noteMap', 'webView', 'doc', 'contentWidget', 'launcher', 'aiChat']);

const S = {
  noteId: { type: 'string', description: 'Trilium note id (letters, digits, - or _, max 64)' },
  limit: (def, max) => ({ type: 'integer', description: `items to return (default ${def}, max ${max})` }),
  offset: { type: 'integer', description: 'items to skip (default 0)' },
  max_bytes: { type: 'integer', description: 'give up above this many bytes of content (default 262144, max 2097152)' },
};

function stripHtml(html) {
  return String(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<\s*br\s*\/?>|<\/(p|div|li|h[1-6]|tr|pre|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n').trim();
}
const isTextMime = (mime) => /^text\//i.test(mime || '') || /(json|xml|javascript|yaml|x-sh|svg)/i.test(mime || '');

function tools(api) {
  const scope = createScope(api);
  const T = [];
  const add = (name, description, properties, required, handler) => T.push({
    name: `trilium.${name}`,
    description,
    required_scope: 'read',
    input_schema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
    handler: async (params) => {
      const p = params || {};
      for (const k of Object.keys(p)) if (!Object.prototype.hasOwnProperty.call(properties, k) && k !== 'confirmation_id') throw bad(`unknown parameter: ${k}`);
      return handler(p, scope.ctx());
    },
  });
  const nid = (p, k = 'note_id') => v.id(req(p, k), k);
  const web = (id) => `${api.publicBase()}/#root/${id}`;
  const labels = (m) => (m.attributes || []).filter((a) => a.type === 'label').map((a) => (a.value ? { name: a.name, value: a.value } : { name: a.name }));
  const brief = (m) => ({ note_id: m.noteId, title: m.title, type: m.type, mime: m.mime, date_modified: m.utcDateModified || m.dateModified, labels: labels(m), web_url: web(m.noteId) });
  const attr = (a) => ({ attribute_id: a.attributeId, note_id: a.noteId, type: a.type, name: a.name, value: a.value, inheritable: !!a.isInheritable, position: a.position });
  const clampBytes = (p) => intIn(p, 'max_bytes', 256 * 1024, 4096, 2 * 1024 * 1024);

  // ── search ──────────────────────────────────────────────────────────────────────────────────────────────────────
  async function runSearch(c, p, expr, { limit = 50, order, dir } = {}) {
    const anc = p.ancestor_note_id === undefined ? c.root : await (async () => { const id = nid(p, 'ancestor_note_id'); await c.need(id); return id; })();
    const r = (await api.get(path('notes'), { search: expr, ancestorNoteId: anc, limit, fastSearch: bool(p, 'fast_search'), includeArchivedNotes: bool(p, 'include_archived'), orderBy: order, orderDirection: order ? dir : undefined })).data;
    const raw = (r && r.results) || [];
    const items = (await c.keep(raw)).map(brief);
    return { count: items.length, truncated: raw.length >= limit, items };
  }
  const ORDER = ['title', 'dateCreated', 'dateModified', 'noteId'];
  add('searchNotes', 'Search the notes this sidecar may show, with Trilium search syntax: words ("exact phrase"), labels (#project, #status=active), note.title =* "Alpha", note.type = code, note.dateModified >= "2026-12-01", combine with and / or / not(). Returns id, title, type, labels and web link (not the content — use getNoteContent). Protected notes, notes outside the exposed subtree and #aiHidden branches never appear.',
    { query: { type: 'string', description: 'Trilium search expression (max 500 characters)' }, limit: S.limit(50, 200), order_by: { type: 'string', enum: ORDER }, order_direction: { type: 'string', enum: ['asc', 'desc'] }, include_archived: { type: 'boolean' }, fast_search: { type: 'boolean', description: 'do not look into note content' }, ancestor_note_id: { type: 'string', description: 'search only below this note (must be visible)' } }, ['query'],
    async (p, c) => runSearch(c, p, str({ query: req(p, 'query') }, 'query', 500), { limit: intIn(p, 'limit', 50, 1, 200), order: p.order_by === undefined ? undefined : v.enumOf(p.order_by, 'order_by', ORDER), dir: p.order_direction === undefined ? 'asc' : v.enumOf(p.order_direction, 'order_direction', ['asc', 'desc']) }));
  add('listRecentNotes', 'List the notes changed most recently (newest first), optionally since a date.',
    { since: { type: 'string', description: 'only notes modified on or after this date, YYYY-MM-DD' }, limit: S.limit(20, 100), include_archived: { type: 'boolean' }, ancestor_note_id: { type: 'string' } }, [],
    async (p, c) => { const since = str(p, 'since', 10); if (since && !DATE_RE.test(since)) throw bad('since must be YYYY-MM-DD'); return runSearch(c, p, `note.dateModified >= "${since || '2000-01-01'}"`, { limit: intIn(p, 'limit', 20, 1, 100), order: 'dateModified', dir: 'desc' }); });
  add('listNotesByLabel', 'List the notes that carry a label (and optionally a given value), e.g. name "project", value "active".',
    { name: { type: 'string', description: 'label name (letters, digits, _ : -)' }, value: { type: 'string', description: 'exact value (optional, no quotes)' }, limit: S.limit(50, 200), include_archived: { type: 'boolean' }, ancestor_note_id: { type: 'string' } }, ['name'],
    async (p, c) => {
      const name = req(p, 'name'); if (typeof name !== 'string' || !NAME_RE.test(name)) throw bad('name must be a label name (letters, digits, _ : -, max 60)');
      const value = str(p, 'value', 200); if (value !== undefined && /["\\]/.test(value)) throw bad('value must not contain quotes or backslashes');
      return runSearch(c, p, value === undefined ? `#${name}` : `#${name} = "${value}"`, { limit: intIn(p, 'limit', 50, 1, 200) });
    });
  add('listNotesByRelation', 'List the notes that point to a target note through a relation (e.g. name "relatedTo") — the notes that link to it.',
    { name: { type: 'string', description: 'relation name' }, target_note_id: S.noteId, limit: S.limit(50, 200) }, ['name', 'target_note_id'],
    async (p, c) => {
      const name = req(p, 'name'); if (typeof name !== 'string' || !NAME_RE.test(name)) throw bad('name must be a relation name (letters, digits, _ : -, max 60)');
      const target = nid(p, 'target_note_id'); await c.need(target);
      return runSearch(c, p, `~${name}.noteId = "${target}"`, { limit: intIn(p, 'limit', 50, 1, 200) });
    });
  add('findDayNote', 'Look up the journal note of a day by its #dateNote label (read-only — Trilium\'s own calendar endpoint would CREATE the note when it is missing). Returns null when the day has no note yet.',
    { date: { type: 'string', description: 'YYYY-MM-DD' } }, ['date'],
    async (p, c) => { const d = req(p, 'date'); if (typeof d !== 'string' || !DATE_RE.test(d)) throw bad('date must be YYYY-MM-DD'); const r = await runSearch(c, {}, `#dateNote = "${d}"`, { limit: 5 }); return { date: d, note: r.items[0] || null }; });

  // ── notes ───────────────────────────────────────────────────────────────────────────────────────────────────────
  add('getNote', 'Get a note: title, type, mime, dates, labels and relations, and its visible parents and children (ids + titles). The content is a separate call (getNoteContent).',
    { note_id: S.noteId }, ['note_id'],
    async (p, c) => {
      const m = await c.need(nid(p));
      const parents = []; for (const id of m.parentNoteIds || []) if (await c.visible(id)) parents.push({ note_id: id, title: (await c.meta(id)).title });
      const kids = []; let more = false;
      for (const id of m.childNoteIds || []) { if (kids.length >= 100) { more = true; break; } if (await c.visible(id)) kids.push({ note_id: id, title: (await c.meta(id)).title }); }
      return { ...brief(m), date_created: m.utcDateCreated || m.dateCreated, attributes: (m.attributes || []).map(attr), parents, children: kids, children_truncated: more };
    });
  add('getNoteContent', 'Get the content of a note: HTML for text notes (format "text" strips the tags), source for code notes, base64 for small files / images. Protected notes and anything outside the exposed subtree answer 404.',
    { note_id: S.noteId, format: { type: 'string', enum: ['html', 'text'], description: 'text notes only (default html)' }, max_bytes: S.max_bytes }, ['note_id'],
    async (p, c) => {
      const id = nid(p); const cap = clampBytes(p); const fmt = p.format === undefined ? 'html' : v.enumOf(p.format, 'format', ['html', 'text']);
      const m = await c.need(id);
      let body;
      try { body = await api.getBody(path('notes', one(m.noteId), 'content'), { maxBytes: cap }); } catch (e) { if (e.code === 'too_large') return { note_id: m.noteId, title: m.title, truncated: true, content: null, hint: `The content is larger than max_bytes (${cap}); raise max_bytes (max 2097152).` }; throw e; }
      const asText = TEXT_TYPES.has(m.type) || isTextMime(m.mime) || isTextMime(body.mime);
      const base = { note_id: m.noteId, title: m.title, type: m.type, mime: m.mime, bytes: body.buf.length, truncated: false };
      if (!asText) return { ...base, encoding: 'base64', content: body.buf.toString('base64') };
      const text = body.buf.toString('utf8');
      return { ...base, encoding: 'utf8', format: fmt, content: fmt === 'text' && /html/i.test(m.mime || '') ? stripHtml(text) : text };
    });
  add('listChildNotes', 'List the visible child notes of a note (id, title, type, labels), in tree order.',
    { note_id: S.noteId, limit: S.limit(100, 200), offset: S.offset }, ['note_id'],
    async (p, c) => {
      const id0 = nid(p); const limit = intIn(p, 'limit', 100, 1, 200); const offset = intIn(p, 'offset', 0, 0, 100000);
      const m = await c.need(id0);
      const items = []; let seen = 0; let more = false;
      for (const id of m.childNoteIds || []) {
        if (!(await c.visible(id))) continue;
        if (seen++ < offset) continue;
        if (items.length >= limit) { more = true; break; }
        items.push(brief(await c.meta(id)));
      }
      return { note_id: m.noteId, count: items.length, offset, has_more: more, items };
    });
  add('listParentNotes', 'List the visible parents of a note (a note can be cloned under several parents).', { note_id: S.noteId }, ['note_id'],
    async (p, c) => { const m = await c.need(nid(p)); const items = []; for (const id of m.parentNoteIds || []) if (await c.visible(id)) items.push(brief(await c.meta(id))); return { note_id: m.noteId, count: items.length, items }; });
  add('getNotePath', 'Get the path from the top of the exposed tree down to a note (ids and titles) — the first visible path when the note is cloned.', { note_id: S.noteId }, ['note_id'],
    async (p, c) => {
      let m = await c.need(nid(p)); const chain = [{ note_id: m.noteId, title: m.title }];
      for (let i = 0; i < 40 && m.noteId !== c.root && m.noteId !== 'root'; i++) {
        let next = null; for (const id of m.parentNoteIds || []) if (await c.visible(id)) { next = await c.meta(id); break; }
        if (!next) break; chain.unshift({ note_id: next.noteId, title: next.title }); m = next;
      }
      return { path: chain, depth: chain.length };
    });
  add('getNoteTree', 'Get a branch of the tree: a note and its visible descendants down to `depth` levels (1-3), capped by max_nodes. Starts at the exposed root when note_id is omitted.',
    { note_id: S.noteId, depth: { type: 'integer', description: 'levels below the start note (default 2, max 3)' }, max_nodes: { type: 'integer', description: 'default 100, max 300' } }, [],
    async (p, c) => {
      const start = p.note_id === undefined ? c.root : nid(p);
      const depth = intIn(p, 'depth', 2, 1, 3); const cap = intIn(p, 'max_nodes', 100, 1, 300); let n = 1; let truncated = false;
      const m0 = await c.need(start);
      async function build(m, d) {
        const node = { note_id: m.noteId, title: m.title, type: m.type, children: [] };
        if (d >= depth) { node.has_children = (m.childNoteIds || []).length > 0; delete node.children; return node; }
        for (const id of m.childNoteIds || []) {
          if (!(await c.visible(id))) continue;
          if (n >= cap) { truncated = true; break; }
          n++; node.children.push(await build(await c.meta(id), d + 1));
        }
        return node;
      }
      const tree = await build(m0, 0);
      return { nodes: n, truncated, tree };
    });

  // ── attributes, branches ────────────────────────────────────────────────────────────────────────────────────────
  add('listNoteAttributes', 'List the labels and relations of a note (own attributes), optionally only labels or only relations.', { note_id: S.noteId, type: { type: 'string', enum: ['label', 'relation'] } }, ['note_id'],
    async (p, c) => { const id = nid(p); const t = p.type === undefined ? undefined : v.enumOf(p.type, 'type', ['label', 'relation']); const m = await c.need(id); const items = (m.attributes || []).filter((a) => !t || a.type === t).map(attr); return { note_id: m.noteId, count: items.length, items }; });
  add('getAttribute', 'Get one attribute (label or relation) by its id.', { attribute_id: { type: 'string', description: 'attribute id' } }, ['attribute_id'],
    async (p, c) => { const a = (await api.get(path('attributes', one(v.id(req(p, 'attribute_id'), 'attribute_id'))))).data; await c.need(a.noteId); return attr(a); });
  add('getBranch', 'Get one branch (the link of a note under a parent): parent, prefix, position.', { branch_id: { type: 'string', description: 'branch id, e.g. parentId_noteId' } }, ['branch_id'],
    async (p, c) => { const b = (await api.get(path('branches', one(v.id(req(p, 'branch_id'), 'branch_id'))))).data; await c.need(b.noteId); await c.need(b.parentNoteId); return { branch_id: b.branchId, note_id: b.noteId, parent_note_id: b.parentNoteId, prefix: b.prefix || null, position: b.notePosition, expanded: !!b.isExpanded }; });

  // ── revisions, attachments ──────────────────────────────────────────────────────────────────────────────────────
  add('listNoteRevisions', 'List the saved revisions (history) of a note, newest first.', { note_id: S.noteId, limit: S.limit(50, 200) }, ['note_id'],
    async (p, c) => {
      const id = nid(p); const limit = intIn(p, 'limit', 50, 1, 200); const m = await c.need(id); const r = (await api.get(path('notes', one(m.noteId), 'revisions'))).data || [];
      const items = r.filter((x) => !x.isProtected).slice(0, limit).map((x) => ({ revision_id: x.revisionId, title: x.title, type: x.type, mime: x.mime, date_created: x.utcDateCreated || x.dateCreated, date_last_edited: x.utcDateLastEdited || x.dateLastEdited, source: x.source }));
      return { note_id: m.noteId, count: items.length, items };
    });
  const revision = async (p, c) => { const r = (await api.get(path('revisions', one(v.id(req(p, 'revision_id'), 'revision_id'))))).data; await c.need(r.noteId); if (r.isProtected) throw fail('Not found (or not visible to this sidecar)', 'not_found', 404); return r; };
  add('getRevision', 'Get the metadata of one revision.', { revision_id: { type: 'string' } }, ['revision_id'],
    async (p, c) => { const r = await revision(p, c); return { revision_id: r.revisionId, note_id: r.noteId, title: r.title, type: r.type, mime: r.mime, description: r.description || '', source: r.source, date_created: r.utcDateCreated || r.dateCreated, date_last_edited: r.utcDateLastEdited || r.dateLastEdited }; });
  add('getRevisionContent', 'Get the content of one revision (to compare an older version with the current note).', { revision_id: { type: 'string' }, format: { type: 'string', enum: ['html', 'text'] }, max_bytes: S.max_bytes }, ['revision_id'],
    async (p, c) => {
      v.id(req(p, 'revision_id'), 'revision_id'); const cap = clampBytes(p); const fmt = p.format === undefined ? 'html' : v.enumOf(p.format, 'format', ['html', 'text']);
      const r = await revision(p, c);
      let body; try { body = await api.getBody(path('revisions', one(r.revisionId), 'content'), { maxBytes: cap }); } catch (e) { if (e.code === 'too_large') return { revision_id: r.revisionId, truncated: true, content: null, hint: `larger than max_bytes (${cap})` }; throw e; }
      const text = TEXT_TYPES.has(r.type) || isTextMime(r.mime);
      return { revision_id: r.revisionId, note_id: r.noteId, bytes: body.buf.length, truncated: false, ...(text ? { encoding: 'utf8', content: fmt === 'text' && /html/i.test(r.mime || '') ? stripHtml(body.buf.toString('utf8')) : body.buf.toString('utf8') } : { encoding: 'base64', content: body.buf.toString('base64') }) };
    });
  const att = (a) => ({ attachment_id: a.attachmentId, note_id: a.ownerId, role: a.role, mime: a.mime, title: a.title, size_bytes: a.contentLength, date_modified: a.utcDateModified || a.dateModified });
  add('listAttachments', 'List the attachments of a note (files, images): id, title, mime, size.', { note_id: S.noteId }, ['note_id'],
    async (p, c) => { const m = await c.need(nid(p)); const r = (await api.get(path('notes', one(m.noteId), 'attachments'))).data || []; const items = r.filter((a) => !a.utcDateScheduledForErasureSince).map(att); return { note_id: m.noteId, count: items.length, items }; });
  add('getAttachment', 'Get the metadata of one attachment.', { attachment_id: { type: 'string' } }, ['attachment_id'],
    async (p, c) => { const a = (await api.get(path('attachments', one(v.id(req(p, 'attachment_id'), 'attachment_id'))))).data; await c.need(a.ownerId); return att(a); });
  add('getAttachmentContent', 'Get the content of one attachment: text as text, anything else as base64, up to max_bytes.', { attachment_id: { type: 'string' }, max_bytes: S.max_bytes }, ['attachment_id'],
    async (p, c) => {
      const id = v.id(req(p, 'attachment_id'), 'attachment_id'); const cap = clampBytes(p);
      const a = (await api.get(path('attachments', one(id)))).data; await c.need(a.ownerId);
      let body; try { body = await api.getBody(path('attachments', one(id), 'content'), { maxBytes: cap }); } catch (e) { if (e.code === 'too_large') return { ...att(a), truncated: true, content: null, hint: `larger than max_bytes (${cap})` }; throw e; }
      return { ...att(a), bytes: body.buf.length, truncated: false, ...(isTextMime(a.mime) ? { encoding: 'utf8', content: body.buf.toString('utf8') } : { encoding: 'base64', content: body.buf.toString('base64') }) };
    });

  // ── activity, server ────────────────────────────────────────────────────────────────────────────────────────────
  add('listRecentChanges', 'List the latest changes (created / edited notes) below the exposed root, newest first. Deleted notes are not listed.', { limit: S.limit(50, 200) }, [],
    async (p, c) => {
      const r = (await api.get(path('notes', 'history'), { ancestorNoteId: c.root })).data || []; const limit = intIn(p, 'limit', 50, 1, 200); const items = [];
      for (const x of r) { if (items.length >= limit) break; if (x.current_isDeleted || x.current_isProtected) continue; if (await c.visible(x.noteId)) items.push({ note_id: x.noteId, title: (await c.meta(x.noteId)).title, changed_at: x.utcDate || x.date, web_url: web(x.noteId) }); }
      return { count: items.length, items };
    });
  add('getAppInfo', 'Get the Trilium server version (app, database and sync version, build date).', {}, [],
    async () => { const a = (await api.get(path('app-info'))).data || {}; return { app_version: a.appVersion, db_version: a.dbVersion, sync_version: a.syncVersion, build_date: a.buildDate, node_version: a.nodeVersion, server_time: a.utcDateTime }; });
  add('getAccessSummary', 'Explain what this sidecar can see: the exposed root note and the rules that hide notes — useful when a tool answers "not found".', {}, [],
    async (p, c) => { const m = await c.meta(c.root); return { exposed_root_note_id: c.root, exposed_root_title: m ? m.title : null, whole_database: c.root === 'root', rules: ['only the exposed note and its descendants', 'protected notes are never shown (not even their titles)', 'notes labelled #aiHidden are hidden with everything beneath them', 'system notes (ids starting with _) are never shown'], read_only: true }; });
  return T;
}

module.exports = { tools, stripHtml };
