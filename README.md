# Trilium AI Connect 2.0.0

Goldnat **Servio sidecar** for **Trilium Notes** (TriliumNext 0.9x+, tested on 0.108.1). 23 **read-only** tools over the ETAPI: search with Trilium's own search syntax, notes and their
content (HTML or plain text), the tree (children, parents, path, a branch of the tree), labels and relations, notes by label / relation, revisions and their content, attachments,
recent notes and changes, day notes (looked up, never created), server version. Write / admin tools (create, change, delete, import, backup) are in `trilium-ai-connect-pro`
(separate package, user confirmation needed there).

## Why the sidecar hides things itself
A Trilium ETAPI token has **no scopes and no per-note permissions** — it sees and can change everything in the database. So the sidecar adds the limits (all verified live, see the QA plan):
- **Exposed subtree** — `TRILIUM_ROOT_NOTE_ID` (default `root` = everything): only that note and its descendants are visible. A cloned note is visible when one of its parents is inside.
- **Protected notes are never shown, not even their titles.** While *any* protected session is open on the server (someone is logged in with the protected session), ETAPI returns protected
  titles in lists and a search matches text inside protected notes; only `/content` answers 400. The sidecar drops them.
- **`#aiHidden`** — put the label `aiHidden` on any note to hide it together with everything beneath it (the owner's switch, no config change needed).
- System notes (ids starting with `_`) are never shown.
- A hidden note answers exactly like a missing one (404). Anything the sidecar cannot decide (a lookup fails, too many lookups) is hidden (fail closed).
`getAccessSummary` tells the agent which root is exposed and which rules apply.

## Security
- Inbound: OAuth 2 + PKCE (S256), per-tool scope check, per-user rate limit, RFC 7009 revocation — `servio-sidecar-kit` 1.2.0 (vendored in `src/lib`, do not edit). Binds `127.0.0.1` unless
  `SERVIO_BIND_HOST` is set — put a TLS reverse proxy in front. 1.x had no inbound auth at all: anyone who reached the port could create, change and delete notes.
- Upstream: **GET only**, ids validated against the Trilium alphabet and encoded, the final URL is re-parsed and must equal the path that was built, 20 s timeout, size caps on every body, redirects
  never followed. No URL from an agent is ever fetched (no SSRF surface), no upload in the core.
- Three ETAPI GETs **write**: `/inbox/{date}` and `/calendar/days|weeks|months|years/{date}` create the note when it is missing (verified). They are not used; `findDayNote` looks the day up by its
  `#dateNote` label. `/notes/{id}/export` (a zip of a whole subtree, cannot be filtered) and `/metrics` (database-wide counts) are not offered either.
- Search: the query is length-limited and passed as Trilium's read-only search expression (no scripting in search; backend scripts and the SQL console are off by default in Trilium). Label / relation
  names are validated and values with quotes or backslashes are refused, so a helper tool cannot be turned into an arbitrary expression.
- 1.x tools that wrote (createNote, updateNote, updateNoteContent, deleteNote, createAttribute, deleteAttribute, createBranch) are deprecated in the core and move to Pro.

## Run
```
TRILIUM_URL=http://127.0.0.1:8080 TRILIUM_TOKEN=… [TRILIUM_ROOT_NOTE_ID=<note id>] [TRILIUM_PUBLIC_URL=https://notes.example.com] \
SERVIO_PUBLIC_URL=https://ai.example.com SERVIO_USERS_FILE=/etc/servio/users.json \
node src/index.js            # 127.0.0.1:3240 (PORT to change)
```
Token: Trilium → Options → ETAPI → Create new token. Users who may connect an agent: see the kit README (`SERVIO_ADMIN_USER` + `SERVIO_ADMIN_PASSWORD_HASH`, or `SERVIO_USERS_FILE`).
For goldnat: `SERVIO_CLIENTS_FILE` with `https://goldnat.ai/oauth/callback` for client `goldnat`, and `SERVIO_MANIFEST_REDIRECT_URI=https://goldnat.ai/oauth/callback`.
The page `{SERVIO_PUBLIC_URL}/ai-connect/` generates the ready-to-paste goldnat prompt (kit 1.2.0).

## Tests
`npm test` (unit, fake ETAPI). Live QA: `/workspace/platforms/sidecar-instances/qa/plans/trilium.js` against Trilium 0.108.1 (`bin/trilium.sh`, seed `qa/setup/trilium-seed.py`: an exposed workspace,
a private folder, protected notes outside and inside it, an #aiHidden branch, a clone, revisions, an attachment) — run via `qa/live-qa.js`.
