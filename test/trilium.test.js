'use strict';
// node --test test/   — unit tests against a fake Trilium ETAPI (no network). Live run: /workspace/platforms/sidecar-instances/qa/plans/trilium.js
const test = require('node:test');
const assert = require('node:assert');
const kit = require('../src/lib/servio-sidecar-kit');
const { createApp } = require('../src/index');
const { path, v, qs } = require('../src/services/triliumApi');
const { stripHtml } = require('../src/tools');
const http = require('http');
const { testUsers, listen, token, call } = require('./helpers');

// tree: root > W (exposed) > [Proj > [A, B(#aiHidden) > Bkid], Prot(protected), Clone-of-Priv]; root > Priv > [Salary]; root > _hidden > Opt
const N = {};
const mk = (id, title, parents, o = {}) => { N[id] = { noteId: id, title, type: o.type || 'text', mime: o.mime || 'text/html', isProtected: !!o.prot, parentNoteIds: parents, childNoteIds: [], attributes: (o.labels || []).map((l, i) => ({ attributeId: `a_${id}_${i}`, noteId: id, type: l.type || 'label', name: l.name, value: l.value || '', isInheritable: false, position: 10 * (i + 1) })), dateModified: '2026-12-01 10:00:00.000+0000', utcDateModified: '2026-12-01 10:00:00.000Z', utcDateCreated: '2026-11-01 10:00:00.000Z' }; };
mk('root', 'root', []); mk('W', 'Workspace', ['root']); mk('Priv', 'Private', ['root']); mk('_hidden', 'Hidden', ['root']); mk('Opt', 'Options', ['_hidden']);
mk('Proj', 'Projects', ['W'], { type: 'book' }); mk('A', 'Alpha', ['Proj'], { labels: [{ name: 'project' }, { name: 'status', value: 'active' }, { type: 'relation', name: 'relatedTo', value: 'B2' }] }); mk('B', 'Budget', ['W'], { labels: [{ name: 'aiHidden' }] }); mk('Bkid', 'Budget details', ['B']);
mk('Prot', 'Protected idea', ['W'], { prot: true }); mk('Salary', 'Salary', ['Priv']); mk('Shared', 'Shared sheet', ['Priv', 'W']); mk('B2', 'Roadmap', ['Proj']); mk('Img', 'Logo', ['W'], { type: 'image', mime: 'image/png' }); mk('Code', 'Deploy', ['W'], { type: 'code', mime: 'text/x-sh' });
for (const n of Object.values(N)) for (const p of n.parentNoteIds) N[p].childNoteIds.push(n.noteId);
const CONTENT = { A: '<p>Hello <b>world</b></p><p>second</p>', Salary: 'PRIVATE', Bkid: 'HIDDEN', Code: 'echo hi\n', Img: Buffer.from([137, 80, 78, 71]) };
const calls = [];
function routes(method, url) {
  const u = new URL(url, 'http://x'); const p = u.pathname; calls.push(`${method} ${url}`);
  if (p === '/etapi/notes/history') return [200, [{ noteId: 'A', current_isDeleted: 0, current_isProtected: 0, title: 'Alpha', utcDate: 'd1' }, { noteId: 'Prot', current_isDeleted: 0, current_isProtected: 1, title: 'x', utcDate: 'd2' }, { noteId: 'Salary', current_isDeleted: 0, current_isProtected: 0, title: 'Salary', utcDate: 'd3' }, { noteId: 'Gone', current_isDeleted: 1, title: 'g', utcDate: 'd4' }]];
  let m = /^\/etapi\/notes\/([^/]+)$/.exec(p);
  if (m) return N[m[1]] ? [200, N[m[1]]] : [404, { code: 'NOTE_NOT_FOUND', message: 'nope' }];
  m = /^\/etapi\/notes\/([^/]+)\/content$/.exec(p);
  if (m) { if (N[m[1]] && N[m[1]].isProtected) return [400, { code: 'NOTE_IS_PROTECTED', message: 'protected' }]; return CONTENT[m[1]] !== undefined ? [200, CONTENT[m[1]], 'raw'] : [404, { code: 'NOTE_NOT_FOUND', message: 'x' }]; }
  if (p === '/etapi/notes') {
    const s = u.searchParams.get('search'); const anc = u.searchParams.get('ancestorNoteId') || 'root';
    const below = (id, a) => id === a || N[id].parentNoteIds.some((q) => below(q, a));
    const all = Object.values(N).filter((n) => below(n.noteId, anc) && n.noteId !== anc);
    const hits = all.filter((n) => s === '#project' ? n.attributes.some((a) => a.name === 'project') : s.includes('MARK') ? true : n.title.toLowerCase().includes(s.toLowerCase()) || s === '*');
    return [200, { results: hits.slice(0, Number(u.searchParams.get('limit') || 100)) }];
  }
  m = /^\/etapi\/notes\/([^/]+)\/revisions$/.exec(p); if (m) return [200, [{ revisionId: 'r1', noteId: m[1], title: 'T', isProtected: false, type: 'text', mime: 'text/html' }, { revisionId: 'r2', noteId: m[1], title: 'secret', isProtected: true }]];
  m = /^\/etapi\/revisions\/([^/]+)$/.exec(p); if (m) return m[1] === 'rs' ? [200, { revisionId: 'rs', noteId: 'Salary', type: 'text', mime: 'text/html', isProtected: false }] : m[1] === 'rp' ? [200, { revisionId: 'rp', noteId: 'A', type: 'text', mime: 'text/html', isProtected: true }] : [200, { revisionId: 'r1', noteId: 'A', title: 'T', type: 'text', mime: 'text/html', isProtected: false }];
  m = /^\/etapi\/revisions\/([^/]+)\/content$/.exec(p); if (m) return [200, '<p>old</p>', 'raw'];
  m = /^\/etapi\/notes\/([^/]+)\/attachments$/.exec(p); if (m) return [200, [{ attachmentId: 'at1', ownerId: m[1], role: 'file', mime: 'text/plain', title: 'a.txt', contentLength: 3 }]];
  m = /^\/etapi\/attachments\/([^/]+)$/.exec(p); if (m) return [200, { attachmentId: m[1], ownerId: m[1] === 'atS' ? 'Salary' : 'A', role: 'file', mime: 'text/plain', title: 'a.txt', contentLength: 3 }];
  m = /^\/etapi\/attachments\/([^/]+)\/content$/.exec(p); if (m) return [200, 'abc', 'raw'];
  m = /^\/etapi\/branches\/([^/]+)$/.exec(p); if (m) return m[1] === 'W_Priv' ? [200, { branchId: m[1], noteId: 'Salary', parentNoteId: 'Priv', notePosition: 10 }] : [200, { branchId: m[1], noteId: 'A', parentNoteId: 'Proj', notePosition: 10, isExpanded: false }];
  m = /^\/etapi\/attributes\/([^/]+)$/.exec(p); if (m) return [200, { attributeId: m[1], noteId: m[1] === 'aS' ? 'Salary' : 'A', type: 'label', name: 'x', value: '' }];
  if (p === '/etapi/app-info') return [200, { appVersion: '0.108.1', dbVersion: 242, syncVersion: 41, dataDirectory: '/secret/path', nodeVersion: 'v24', utcDateTime: 'now' }];
  return [404, { code: 'NOT_FOUND', message: 'Router not found' }];
}
function rawUpstream() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    const r = routes(req.method, req.url);
    if (r[2] === 'raw') { const b = Buffer.isBuffer(r[1]) ? r[1] : Buffer.from(String(r[1])); res.writeHead(r[0], { 'content-type': Buffer.isBuffer(r[1]) ? 'image/png' : 'text/html' }); res.end(b); return; }
    res.writeHead(r[0], { 'content-type': 'application/json' }); res.end(JSON.stringify(r[1]));
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}`, seen })));
}
async function setup(extraEnv = {}) {
  const up = await rawUpstream();
  const app = createApp({ upstreamEnv: { TRILIUM_URL: up.url, TRILIUM_TOKEN: 'etapi_test', TRILIUM_ROOT_NOTE_ID: 'W', ...extraEnv }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app); const tok = await token(s.base, { user: 'reader', scope: 'read' });
  return { up, s, tok, close: () => { s.srv.close(); up.srv.close(); } };
}
const j = async (r) => (await r.json()).data;
const ids = (r) => r.items.map((x) => x.note_id);

test('manifest: 23 read-only tools named trilium.*, no write / admin tool, no calendar / inbox tool', async () => {
  const t = await setup();
  try {
    const m = await (await fetch(`${t.s.base}/api/ai-connect/manifest`)).json();
    assert.equal(m.tools.length, 23);
    assert.ok(m.tools.every((x) => x.required_scope === 'read' && x.name.startsWith('trilium.')));
    assert.ok(!m.tools.some((x) => /create|update|delete|import|backup|getDayNote|getInbox|export/i.test(x.name)));
  } finally { t.close(); }
});

test('inbound auth: no token 401; unknown parameter 422; upstream gets the raw ETAPI token; only GET below /etapi/', async () => {
  const t = await setup();
  try {
    assert.equal((await call(t.s.base, 'trilium.getAppInfo', null)).status, 401);
    assert.equal((await call(t.s.base, 'trilium.getNote', t.tok, { note_id: 'A', token: 'evil' })).status, 422);
    assert.equal((await call(t.s.base, 'trilium.getNote', t.tok, { note_id: 'A' })).status, 200);
    assert.equal(t.up.seen.find((x) => x.url === '/etapi/notes/A').headers.authorization, 'etapi_test');
    assert.ok(t.up.seen.every((x) => x.method === 'GET' && x.url.startsWith('/etapi/')));
  } finally { t.close(); }
});

test('visibility: outside the exposed subtree, protected, #aiHidden (and its children) and system notes answer 404 like a missing note', async () => {
  for (const tool of ['getNote', 'getNoteContent', 'listChildNotes', 'listNoteAttributes', 'listNoteRevisions', 'listAttachments', 'getNotePath']) {
    const t = await setup();
    try {
      for (const id of ['Priv', 'Salary', 'Prot', 'B', 'Bkid', '_hidden', 'Opt', 'root', 'missing']) {
        const rr = await call(t.s.base, `trilium.${tool}`, t.tok, { note_id: id });
        assert.equal(rr.status, 404, `${tool} ${id} ${rr.status} ${(await rr.text()).slice(0, 200)}`);
      }
    } finally { t.close(); }
  }
  const t = await setup();
  try {
    assert.equal((await call(t.s.base, 'trilium.getNote', t.tok, { note_id: 'Shared' })).status, 200, 'a clone inside the subtree is visible');
    const kids = await j(await call(t.s.base, 'trilium.listChildNotes', t.tok, { note_id: 'W' }));
    assert.ok(!ids(kids).some((x) => ['Prot', 'B'].includes(x)) && ids(kids).includes('Proj') && ids(kids).includes('Shared'));
    const w = await j(await call(t.s.base, 'trilium.getNote', t.tok, { note_id: 'Shared' })); assert.deepEqual(w.parents.map((x) => x.note_id), ['W'], 'the private parent is not listed');
  } finally { t.close(); }
});

test('search / recent / by label: hidden notes never appear and are not counted; ancestor must be visible', async () => {
  const t = await setup();
  try {
    const r = await j(await call(t.s.base, 'trilium.searchNotes', t.tok, { query: '*', limit: 200 }));
    assert.deepEqual(ids(r).sort(), ['A', 'Code', 'B2', 'Img', 'Proj', 'Shared'].sort());
    assert.equal(t.up.seen.filter((x) => x.url.startsWith('/etapi/notes?')).pop().url.includes('ancestorNoteId=W'), true);
    assert.equal((await call(t.s.base, 'trilium.searchNotes', t.tok, { query: 'x', ancestor_note_id: 'Priv' })).status, 404);
    assert.equal((await call(t.s.base, 'trilium.searchNotes', t.tok, { query: 'x', ancestor_note_id: 'a/b' })).status, 422);
    const l = await j(await call(t.s.base, 'trilium.listNotesByLabel', t.tok, { name: 'project' })); assert.deepEqual(ids(l), ['A']);
    const rel = await j(await call(t.s.base, 'trilium.listNotesByRelation', t.tok, { name: 'relatedTo', target_note_id: 'B2' })); assert.ok(Array.isArray(rel.items));
    assert.equal((await call(t.s.base, 'trilium.listNotesByRelation', t.tok, { name: 'relatedTo', target_note_id: 'Salary' })).status, 404);
    for (const bad of [{ name: 'a b' }, { name: 'p"x' }, { name: 'project', value: 'a"b' }, { name: 'project', value: 'a\\b' }]) assert.equal((await call(t.s.base, 'trilium.listNotesByLabel', t.tok, bad)).status, 422);
  } finally { t.close(); }
});

test('content: html / text, code, small binary as base64, protected 404, oversize flagged', async () => {
  const t = await setup();
  try {
    const h = await j(await call(t.s.base, 'trilium.getNoteContent', t.tok, { note_id: 'A' })); assert.equal(h.content, '<p>Hello <b>world</b></p><p>second</p>');
    const x = await j(await call(t.s.base, 'trilium.getNoteContent', t.tok, { note_id: 'A', format: 'text' })); assert.equal(x.content, 'Hello world\nsecond');
    assert.equal((await j(await call(t.s.base, 'trilium.getNoteContent', t.tok, { note_id: 'Code' }))).content, 'echo hi\n');
    const img = await j(await call(t.s.base, 'trilium.getNoteContent', t.tok, { note_id: 'Img' })); assert.equal(img.encoding, 'base64');
    assert.equal((await call(t.s.base, 'trilium.getNoteContent', t.tok, { note_id: 'A', max_bytes: 10 })).status, 422);
    assert.equal(stripHtml('<script>x</script><p>a&amp;b</p>'), 'a&b');
  } finally { t.close(); }
});

test('input hardening: ids, enums, bounds refused with 422 before any upstream call', async () => {
  const t = await setup();
  try {
    const bad = [['getNote', { note_id: '../app-info' }], ['getNote', { note_id: 'a/b' }], ['getNote', { note_id: '%2e%2e' }], ['getNote', { note_id: 'x'.repeat(65) }], ['getNote', { note_id: '' }], ['getNote', { note_id: 'a?b=1' }], ['getNote', {}],
      ['getAttribute', { attribute_id: 'a/b' }], ['getBranch', { branch_id: '../x' }], ['getRevision', { revision_id: 'a b' }], ['getAttachmentContent', { attachment_id: 'a;b' }],
      ['searchNotes', { query: '' }], ['searchNotes', { query: 'x'.repeat(501) }], ['searchNotes', { query: 'x', limit: 0 }], ['searchNotes', { query: 'x', limit: 9999 }], ['searchNotes', { query: 'x', order_by: '#label' }], ['searchNotes', { query: 'x\u0000y' }],
      ['listChildNotes', { note_id: 'A', limit: 0 }], ['getNoteTree', { depth: 9 }], ['getNoteTree', { max_nodes: 9999 }], ['getNoteContent', { note_id: 'A', format: 'pdf' }], ['findDayNote', { date: 'yesterday' }], ['listRecentNotes', { since: '2026/12/01' }], ['listNoteAttributes', { note_id: 'A', type: 'x' }], ['getAppInfo', { x: 1 }]];
    const before = t.up.seen.length;
    for (const [tool, a] of bad) assert.equal((await call(t.s.base, `trilium.${tool}`, t.tok, a)).status, 422, `${tool} ${JSON.stringify(a)}`);
    assert.equal(t.up.seen.length, before, 'nothing reached the upstream');
  } finally { t.close(); }
});

test('revisions, attachments, attributes, branches: the owner note must be visible; protected revisions are skipped', async () => {
  const t = await setup();
  try {
    const rv = await j(await call(t.s.base, 'trilium.listNoteRevisions', t.tok, { note_id: 'A' })); assert.deepEqual(rv.items.map((x) => x.revision_id), ['r1']);
    assert.equal((await call(t.s.base, 'trilium.getRevision', t.tok, { revision_id: 'rs' })).status, 404);
    assert.equal((await call(t.s.base, 'trilium.getRevision', t.tok, { revision_id: 'rp' })).status, 404);
    assert.equal((await call(t.s.base, 'trilium.getRevisionContent', t.tok, { revision_id: 'rs' })).status, 404);
    assert.equal((await j(await call(t.s.base, 'trilium.getRevisionContent', t.tok, { revision_id: 'r1', format: 'text' }))).content, 'old');
    assert.equal((await j(await call(t.s.base, 'trilium.listAttachments', t.tok, { note_id: 'A' }))).items[0].size_bytes, 3);
    assert.equal((await call(t.s.base, 'trilium.getAttachment', t.tok, { attachment_id: 'atS' })).status, 404);
    assert.equal((await call(t.s.base, 'trilium.getAttachmentContent', t.tok, { attachment_id: 'atS' })).status, 404);
    assert.equal((await j(await call(t.s.base, 'trilium.getAttachmentContent', t.tok, { attachment_id: 'at1' }))).content, 'abc');
    assert.equal((await call(t.s.base, 'trilium.getAttribute', t.tok, { attribute_id: 'aS' })).status, 404);
    assert.equal((await j(await call(t.s.base, 'trilium.getAttribute', t.tok, { attribute_id: 'a1' }))).note_id, 'A');
    assert.equal((await call(t.s.base, 'trilium.getBranch', t.tok, { branch_id: 'W_Priv' })).status, 404);
    assert.equal((await j(await call(t.s.base, 'trilium.getBranch', t.tok, { branch_id: 'Proj_A' }))).parent_note_id, 'Proj');
  } finally { t.close(); }
});

test('tree, path, children, recent changes, day note, app info, access summary', async () => {
  const t = await setup();
  try {
    const tree = await j(await call(t.s.base, 'trilium.getNoteTree', t.tok, { depth: 2 }));
    const flat = JSON.stringify(tree); assert.ok(flat.includes('Alpha') && !flat.includes('Salary') && !flat.includes('Protected') && !flat.includes('Budget'));
    assert.deepEqual((await j(await call(t.s.base, 'trilium.getNotePath', t.tok, { note_id: 'A' }))).path.map((x) => x.note_id), ['W', 'Proj', 'A']);
    const rcr = await call(t.s.base, 'trilium.listRecentChanges', t.tok, {}); const rc = (await rcr.json()).data; assert.ok(rc, 'recent changes ' + rcr.status); assert.deepEqual(rc.items.map((x) => x.note_id), ['A']);
    const d = await j(await call(t.s.base, 'trilium.findDayNote', t.tok, { date: '2026-12-14' })); assert.equal(d.note, null);
    assert.ok(!calls.some((c) => /\/etapi\/(calendar|inbox)\//.test(c)), 'no endpoint that creates notes is ever called');
    const ai = await j(await call(t.s.base, 'trilium.getAppInfo', t.tok, {})); assert.equal(ai.app_version, '0.108.1'); assert.ok(!JSON.stringify(ai).includes('/secret/path'));
    const acc = await j(await call(t.s.base, 'trilium.getAccessSummary', t.tok, {})); assert.equal(acc.exposed_root_note_id, 'W'); assert.equal(acc.whole_database, false);
  } finally { t.close(); }
});

test('whole-database mode (root): protected / aiHidden / system notes still hidden', async () => {
  const t = await setup({ TRILIUM_ROOT_NOTE_ID: 'root' });
  try {
    assert.equal((await call(t.s.base, 'trilium.getNote', t.tok, { note_id: 'Salary' })).status, 200);
    for (const id of ['Prot', 'B', 'Bkid', '_hidden', 'Opt']) assert.equal((await call(t.s.base, 'trilium.getNote', t.tok, { note_id: id })).status, 404, id);
  } finally { t.close(); }
});

test('upstream errors map to clean answers: unreachable 502', async () => {
  const t = await setup();
  try { t.up.srv.close(); assert.equal((await call(t.s.base, 'trilium.getAppInfo', t.tok, {})).status, 502); } finally { t.s.srv.close(); }
});

test('path builder: segments only, query helper skips empties', () => {
  assert.equal(path('notes', { one: v.id('abc_1-x', 'id') }, 'content'), '/notes/abc_1-x/content');
  assert.throws(() => v.id('a/b', 'id')); assert.throws(() => v.id('', 'id')); assert.throws(() => path({ x: 1 }));
  assert.equal(qs({ a: 1, b: '', c: undefined, e: 'p q' }), '?a=1&e=p+q');
});
