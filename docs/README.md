# Koodo Reader fork: developer docs

In these docs, "Koodo" means upstream: its code, bundles, account and servers. What this fork removed: [ARCHITECTURE.md §11](ARCHITECTURE.md#11-what-this-fork-changed-in-the-ui).

Working reference for this fork. Its goal is a **self-owned Google Drive folder sync** that covers books, covers, reading progress, bookmarks, notes/highlights and library metadata across a desktop PC, a laptop and a phone. It must not depend on Koodo's account, Pro plan or cloud servers.

| Doc | Read it when you need… |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | The big picture: layers, IPC allowlists, Electron vs web/mobile runtime differences, commands, and the **developer rules** (English version of `AGENTS.md`) |
| [DATA_AND_STORAGE.md](DATA_AND_STORAGE.md) | Persistence details: SQLite tables (exact DDL), `localStorage` config namespaces, on-disk layout, web storage, tokens, backups |
| [EXISTING_SYNC_ANALYSIS.md](EXISTING_SYNC_ANALYSIS.md) | How upstream sync, backup and Google Drive work today, what is inside the bundles vs editable code, and every Koodo account/Pro gate |
| [GDRIVE_SYNC_DESIGN.md](GDRIVE_SYNC_DESIGN.md) | The plan: architecture, Drive folder layout, OAuth, conflict rules, exact files and IPC to add or change, milestones, open decisions |
| [FUTURE_FEATURES.md](FUTURE_FEATURES.md) | Koodo Pro features we don't have, how we could build our own, and a suggested order |

## TL;DR: facts that shape every decision

1. **The upstream Google Drive integration can't be reused as-is.** Every cloud data source, the "Local folder" one included, requires a Koodo login (`is_authed`). Google OAuth code exchange, token refresh and token encryption all run on `api.koodoreader.com` (`ThirdpartyRequest`), and Google's redirect URI is Koodo's own web app.
2. **The sync engine is a closed bundle, but its inputs aren't.** `SyncHelper` (merge logic) and `SyncUtil` (transport) live in `src/assets/lib/kookit-extra*.js`. Editable code constructs them and injects every dependency (`ConfigUtil`, `DatabaseService`, `BookUtil`, `CoverUtil`, `TokenService`). That means we can **swap the transport and credentials without touching the bundles**.
3. **Wire protocol:** timestamped per-record sync records in `config/sync.json`, plus whole-table SQLite snapshots `config/<table>.db`, plus `config/config.json`. Files live under `book/` and `cover/`.
4. **Reading progress, shelves, collections, reading time and settings live in `localStorage`** (`ConfigService`), not in SQLite.
5. **The web build has no PWA support.** On mobile browsers the library falls back to IndexedDB (`localforage`), which the browser may evict.
6. **Plan (decided 2026-12-20/22):** a new `gdrive` data source with our own Google OAuth client and scope `drive.file`. It uses a `SyncUtil`-compatible transport (Electron main process on desktop, `fetch` in the browser) and reuses `SyncHelper` unchanged. The phone runs the same web build, hosted on Vercel. Decision log and remaining questions: [GDRIVE_SYNC_DESIGN.md](GDRIVE_SYNC_DESIGN.md) §12.

## Evidence legend (used in all docs)

| Mark | Meaning |
| --- | --- |
| ✅ | Read in repo source; `path:line` cited |
| 🔬 | Observed by **calling public exports** of the bundles at runtime (never by reading minified code). Method: [DATA_AND_STORAGE.md › Appendix](DATA_AND_STORAGE.md#appendix-how-the--probes-were-done) |
| ⚠️ | Assumption, or a fact about an external system (Google, Chromium, Electron), to verify before relying on it |

## Snapshot

Written 2026-12-20 against branch `dev` @ `a2eab8df` (`package.json` version `2.5.1`). Line numbers drift, so re-grep before trusting them.
