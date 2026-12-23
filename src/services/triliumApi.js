'use strict';
/**
 * Trilium upstream client — ETAPI (`/etapi`) with one operator ETAPI token (raw token in the Authorization header; the "Bearer " alias exists only on
 * newer builds, the raw form works on every 0.5x+ build).
 *
 * ENV (operator only — never taken from a tool call):
 *   TRILIUM_URL            base URL of Trilium, e.g. http://127.0.0.1:8080 (TRILIUM_BASE_URL accepted for 1.x configs)
 *   TRILIUM_TOKEN          ETAPI token (Options → ETAPI). Trilium tokens have NO scopes — the token can do everything the owner can, which is why this
 *                          package only ever sends GET (see "What the sidecar adds" in the README).
 *   TRILIUM_ROOT_NOTE_ID   optional: expose only this note and everything below it (default `root` = the whole database). Everything outside — and
 *                          every protected note and every note labelled #aiHidden (with its subtree) — is invisible to the tools.
 *   TRILIUM_PUBLIC_URL     optional: the URL people open in a browser (default TRILIUM_URL) — web links only
 *
 * Path safety (2.0.0 — 1.x put every id into the path through encodeURIComponent only and could send any method): an upstream path is ALWAYS built from
 * typed segments by path(): an id matches the Trilium id alphabet, everything else is a constant of ours. Query values come only from per-tool
 * validators / allow-lists. The final URL is re-parsed and refused unless its path is byte-identical to the one built and below <base>/etapi/.
 * GET ONLY. Redirects are never followed; no agent-supplied URL is ever fetched.
 */
const fetch = require('node-fetch');

const TIMEOUT_MS = 20000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;

function fail(message, code, statusCode) { return Object.assign(new Error(message), { code, statusCode }); }
const bad = (m) => fail(m, 'validation_error', 422);

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const v = {
  id(val, k) { if (typeof val !== 'string' || !ID_RE.test(val)) throw bad(`${k} must be a Trilium id (1-64 letters, digits, - or _)`); return val; },
  enumOf(val, k, list) { if (!list.includes(val)) throw bad(`${k} must be one of: ${list.join(', ')}`); return val; },
};

/** Build an upstream path (below /etapi) from typed segments. Strings are our constants; { one } is one validated value. */
function path(...parts) {
  const out = [];
  for (const p of parts) {
    if (typeof p === 'string') { out.push(p); continue; }
    if (p && p.one !== undefined) { out.push(encodeURIComponent(String(p.one))); continue; }
    throw fail('invalid path part', 'internal_error', 500);
  }
  return '/' + out.join('/');
}

function config(env = process.env) {
  const base = String(env.TRILIUM_URL || env.TRILIUM_BASE_URL || '').replace(/\/+$/, '');
  const root = String(env.TRILIUM_ROOT_NOTE_ID || 'root').trim() || 'root';
  return { base, publicBase: String(env.TRILIUM_PUBLIC_URL || base).replace(/\/+$/, ''), token: env.TRILIUM_TOKEN || '', root };
}

function qs(params) {
  const q = new URLSearchParams();
  for (const [k, val] of Object.entries(params || {})) {
    if (val === undefined || val === null || val === '') continue;
    q.set(k, String(val));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

function createClient(env = process.env) {
  function target(apiPath, query) {
    const c = config(env);
    if (!c.base) throw fail('TRILIUM_URL is not configured', 'config_error', 500);
    if (!c.token) throw fail('TRILIUM_TOKEN is not configured', 'config_error', 500);
    if (!ID_RE.test(c.root)) throw fail('TRILIUM_ROOT_NOTE_ID is not a valid note id', 'config_error', 500);
    if (typeof apiPath !== 'string' || !apiPath.startsWith('/') || apiPath.startsWith('//')) throw fail('invalid upstream path', 'internal_error', 500);
    const baseUrl = new URL(c.base);
    const expected = baseUrl.pathname.replace(/\/+$/, '') + '/etapi' + apiPath;
    const url = `${c.base}/etapi${apiPath}${qs(query)}`;
    const parsed = new URL(url);
    if (parsed.pathname !== expected || parsed.origin !== baseUrl.origin) throw bad('refused: the request path would leave the intended API endpoint');
    return { c, url };
  }

  async function raw(apiPath, { query, maxBytes = MAX_JSON_BYTES } = {}) {
    const { c, url } = target(apiPath, query);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(url, { method: 'GET', redirect: 'manual', signal: ctl.signal, headers: { Authorization: c.token, Accept: '*/*' } });
    } catch (e) {
      clearTimeout(timer);
      throw fail(`Trilium is not reachable: ${e.name === 'AbortError' ? 'timeout' : e.message}`, 'upstream_unreachable', 502);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) { clearTimeout(timer); throw fail(`Trilium answered a redirect (${res.status})`, 'trilium_error', 502); }
    try {
      const chunks = []; let n = 0; let over = false;
      await new Promise((resolve, reject) => {
        res.body.on('data', (d) => {
          if (over) return;
          if (n + d.length > maxBytes) { over = true; res.body.destroy(); reject(fail(`Trilium answer is larger than ${maxBytes} bytes`, 'too_large', 413)); return; }
          chunks.push(d); n += d.length;
        });
        res.body.on('end', resolve);
        res.body.on('close', resolve);
        res.body.on('error', (e) => (over ? resolve() : reject(e)));
      });
      return { res, buf: Buffer.concat(chunks) };
    } catch (e) {
      if (e.code === 'too_large') throw e;
      throw fail(`Trilium answer could not be read: ${e.message}`, 'trilium_error', 502);
    } finally { clearTimeout(timer); }
  }

  function upstreamError(res, buf) {
    let msg = ''; let code = '';
    try { const j = JSON.parse(buf.toString('utf8')); msg = typeof j.message === 'string' ? j.message : ''; code = typeof j.code === 'string' ? j.code : ''; } catch (_e) { msg = ''; }
    if (res.status === 401 || res.status === 403) return fail('Trilium refused the ETAPI token (401/403): check TRILIUM_TOKEN (deleted or expired?)', 'upstream_auth_error', 502);
    if (res.status === 404) return fail('Not found (or not visible to this sidecar)', 'not_found', 404);
    if (res.status === 429) return fail('Trilium rate limit reached (429) — try again in a minute', 'rate_limited', 429);
    if (res.status === 400 && code === 'NOTE_IS_PROTECTED') return fail('Not found (or not visible to this sidecar)', 'not_found', 404);
    if (res.status === 400) return fail(`Trilium refused the request (400): ${msg.slice(0, 200)}`, 'trilium_error', 422);
    return fail(msg.slice(0, 200) || `Trilium answered HTTP ${res.status}`, 'trilium_error', 502);
  }

  /** GET JSON → { data, bytes }. */
  async function get(apiPath, query, { maxBytes } = {}) {
    const { res, buf } = await raw(apiPath, { query, maxBytes });
    if (!res.ok) throw upstreamError(res, buf);
    let data;
    try { data = buf.length ? JSON.parse(buf.toString('utf8')) : null; } catch (_e) { throw fail('Trilium answered a non-JSON body', 'trilium_error', 502); }
    return { data, bytes: buf.length };
  }
  /** GET a body (note / revision / attachment content) → { buf, mime }. Capped at maxBytes. */
  async function getBody(apiPath, { maxBytes }) {
    const { res, buf } = await raw(apiPath, { maxBytes });
    if (!res.ok) throw upstreamError(res, buf);
    return { buf, mime: (res.headers.get('content-type') || '').split(';')[0].trim() };
  }

  return { get, getBody, cfg: () => config(env), publicBase: () => config(env).publicBase };
}

module.exports = { createClient, path, v, fail, bad, qs, config, ID_RE };
