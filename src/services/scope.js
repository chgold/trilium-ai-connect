'use strict';
/**
 * What the sidecar may show. Trilium's ETAPI token has no scopes and no per-note permissions: the token sees EVERYTHING in the database. So the
 * visibility rules live here, and every tool goes through them (Deep Research round, verified live against Trilium 0.108.1):
 *   1. SUBTREE  — TRILIUM_ROOT_NOTE_ID (default `root`): only that note and its descendants. A note is visible when at least one of its parent chains reaches
 *      that note without passing through a hidden note (a clone placed inside the subtree is visible on purpose — the owner put it there).
 *   2. PROTECTED — a protected note is never shown, not even its title. (Verified: while ANY protected session is open on the server — someone is logged
 *      in with the protected session — ETAPI returns protected titles in lists and search matches protected content; only /content answers 400.)
 *   3. #aiHidden — a note with the label `aiHidden` is hidden together with everything beneath it: the owner's way to keep a branch away from agents.
 *   4. SYSTEM — notes whose id starts with `_` (the hidden subtree: launchers, options, templates, search results, …) are never shown.
 * Anything we cannot decide (a lookup fails, too many lookups, a cycle) is NOT visible (fail closed). A hidden note answers exactly like a missing one.
 */
const { path, fail } = require('./triliumApi');

const MAX_LOOKUPS = 800;
const MAX_DEPTH = 60;

function createScope(api) {
  function ctx() {
    const metas = new Map(); const vis = new Map(); let lookups = 0;
    const root = api.cfg().root;
    async function meta(id) {
      if (metas.has(id)) return metas.get(id);
      if (++lookups > MAX_LOOKUPS) throw fail('This request touches too many notes — narrow it down (smaller limit, a deeper start note)', 'too_complex', 422);
      let m = null;
      try { m = (await api.get(path('notes', { one: id }))).data; } catch (e) { if (e.statusCode !== 404) throw e; }
      metas.set(id, m); return m;
    }
    /** Remember a note object that came back inside a list / search result (saves a lookup). */
    function seed(n) { if (n && typeof n.noteId === 'string' && Array.isArray(n.parentNoteIds) && Array.isArray(n.attributes) && !metas.has(n.noteId)) metas.set(n.noteId, n); }
    const hiddenSelf = (m) => !m || m.isProtected === true || String(m.noteId).startsWith('_') || (Array.isArray(m.attributes) && m.attributes.some((a) => a.type === 'label' && a.name === 'aiHidden'));
    async function visible(id, depth = 0) {
      if (vis.has(id)) return vis.get(id);
      if (depth > MAX_DEPTH) return false;
      vis.set(id, false); // also breaks cycles
      const m = await meta(id);
      if (hiddenSelf(m)) return false;
      if (id === root) { vis.set(id, true); return true; }
      if (id === 'root') return false;
      for (const p of m.parentNoteIds || []) {
        if (await visible(p, depth + 1)) { vis.set(id, true); return true; }
      }
      return false;
    }
    const notFound = () => fail('Not found (or not visible to this sidecar)', 'not_found', 404);
    /** The note's metadata, or a 404 that is identical for "missing", "outside the subtree", "protected" and "hidden". */
    async function need(id) {
      if (!(await visible(id))) throw notFound();
      return metas.get(id);
    }
    /** Keep only the visible notes of a list of note objects (search results). */
    async function keep(list) {
      const out = [];
      for (const n of list || []) { seed(n); if (await visible(n.noteId)) out.push(metas.get(n.noteId)); }
      return out;
    }
    return { meta, seed, visible, need, keep, root, lookups: () => lookups };
  }
  return { ctx };
}

module.exports = { createScope };
