# Design: personal Google Drive folder sync

> Part of the fork docs ([index](README.md)). Builds on [EXISTING_SYNC_ANALYSIS.md](EXISTING_SYNC_ANALYSIS.md) and [DATA_AND_STORAGE.md](DATA_AND_STORAGE.md). Evidence marks: ✅ source read · 🔬 runtime probe · ⚠️ verify (mostly Google-side facts to confirm in milestone M0).

## 0. Goals and non-goals

**Goals**
- Sync books, covers, library metadata, reading progress, bookmarks, notes/highlights, shelves/collections and settings between a **desktop PC, a laptop (both Electron) and a phone**.
- Store everything in **one visible, dedicated folder in your personal Google Drive**.
- **Zero dependency** on Koodo's account, Pro plan or servers (`api.koodoreader.com`, `web.koodoreader.com`, `dl.koodoreader.com`).
- No edits to `src/assets/lib/*` (frozen bundles).

**Non-goals (v1)**
- Real-time collaboration, sharing with other users, interop with the official Koodo apps.
- Rewriting the merge engine (kept as an optional later phase).

## 1. Recommended architecture at a glance

| Decision | Recommendation | Section |
| --- | --- | --- |
| Integration level | **Transport swap.** New data source `gdrive` implementing the `SyncUtil` interface; keep `SyncHelper` (bundle) as the merge engine | §3 |
| Drive scope | **`https://www.googleapis.com/auth/drive.file`** (non-sensitive ⚠️) | §5 |
| OAuth client | **Your own** Google Cloud project: a *Desktop app* client (Electron) and a *Web application* client (phone/web) | §5 |
| Desktop auth | Authorization Code + PKCE over a **loopback** redirect in the main process; refresh token kept with Electron `safeStorage` | §5.2 |
| Web/phone auth | Google Identity Services **token client** (short-lived access tokens, no refresh token, no backend) | §5.3 |
| Where transport runs | Electron: **main process** (streams files from disk; tokens never reach the renderer). Web: renderer `fetch` | §6 |
| Drive layout | `My Drive/KoodoReaderSync/{config,book,cover,backup}`, **identical** to the upstream remote layout | §4 |
| Phone client | **Decided:** this web app's build **hosted on Vercel**, then a PWA manifest | §2, §2.1 |
| Book files | Upload once per book key (skip on MD5 match); download **on demand** | §8 |

```
 Desktop PC / Laptop (Electron)                               Phone (browser / PWA, same build)
┌───────────────────────────────────────────┐               ┌────────────────────────────────────────┐
│ Renderer (mostly unchanged)               │               │ Renderer                               │
│  header.handleCloudSync → SyncHelper ◄bundle│             │  header.handleCloudSync → SyncHelper    │
│  ConfigUtil / BookUtil / CoverUtil (ours) │               │  ConfigUtil / BookUtil / CoverUtil      │
│       │ invoke("cloud-*", {service:"gdrive"})              │       │ SyncService.getSyncUtil()       │
├───────▼───────────────────────────────────┤               │       ▼                                 │
│ Main: getSyncUtil() dispatch              │               │  GDriveBrowserSyncUtil (fetch)          │
│  GDriveSyncUtil  (Node streams, queue,    │               │  GIS token client (in-memory token)     │
│                   backoff, md5 skip)      │               └───────────────┬─────────────────────────┘
│  gdrive-auth     (PKCE loopback, refresh, │                               │ HTTPS · Drive API v3
│                   safeStorage)            │                               │
└───────────────┬───────────────────────────┘                               │
                └────────────── HTTPS · Drive API v3 ──────┐   ┌────────────┘
                                                      ┌─────▼───▼──────────────────────────┐
                                                      │ My Drive / KoodoReaderSync          │
                                                      │   config/ sync.json config.json *.db│
                                                      │   book/   cover/   backup/          │
                                                      └─────────────────────────────────────┘
```

## 2. Phone client options

| Option | How | Pros | Cons | Effort |
| --- | --- | --- | --- | --- |
| **A. Hosted web build** *(recommended v1)* | `yarn build` → `build/` on an HTTPS static host (GitHub Pages, Cloudflare Pages, Netlify) or the repo's Caddy Docker image behind Tailscale or a tunnel. Open in mobile Chrome/Safari | Same code, same sync protocol, no app store | Desktop-first UI (`header/component.tsx:814,820`); IndexedDB only, so eviction risk (`common.ts:219-255`); no refresh token, so re-auth roughly hourly when the Google session lapses ⚠️; big PDFs held in memory | Medium |
| A+. A plus PWA | Add `public/manifest.webmanifest` + `<link rel="manifest">` in `index.html`, a small service worker, and `navigator.storage.persist()` | Home-screen icon, standalone window, more durable storage ⚠️ | iOS PWA quirks; `window.open` reader tabs in standalone mode ⚠️ | +Small |
| B. Capacitor/Cordova wrapper | Wrap `build/`; add native file and storage adapters (a third `isElectron`-style branch) | Native storage and OAuth, real app feel | New platform layer across `DatabaseService`/`BookUtil`/`CoverUtil` | High |
| C. KOReader (Android) | Point KOReader progress sync at `httpserver` (`koreader.go`) and get books onto the phone separately | Mature mobile reader | **Progress only**, matched by partial MD5; no notes/highlights; second library to manage | Low-Med |
| D. Official Koodo app | — | Polished | Needs Koodo account/Pro and Koodo's OAuth client. Under `drive.file`, apps from different Cloud projects can't see each other's files ⚠️, so it **can't read our folder** | n/a |

### 2.1 Hosting the phone build on Vercel (decided 2026-12-20)

The web build is a plain static site (`yarn build` → `build/`, relative base `./`, `HashRouter`), so Vercel serves it with no server code.

| Vercel setting | Value | Why |
| --- | --- | --- |
| Framework preset | Vite (or "Other") | |
| Build command | `yarn build` | Runs `vite build` ✅ |
| Output directory | **`build`** | `vite.config.mts` sets `outDir: "build"`, not Vite's default `dist` ✅ |
| Install command | `yarn install --ignore-scripts` ⚠️ | `postinstall` only patches `node_modules/nan/nan.h` and rebuilds native Electron modules (`scripts/patch-nan.js`, `electron-builder install-app-deps`) ✅. The web build needs neither, and the native rebuild would slow or break the Vercel build. Confirm the build still succeeds in M4 |
| Node.js version | 22.x | `package.json › engines.node >= 22.12.0` ✅ |
| Rewrites | none | `HashRouter` keeps routes after `#`, so every URL loads `index.html` ✅ |

- **Lockfile:** `yarn.lock` is git-ignored (`.gitignore`) ✅, so Vercel builds from GitHub would pick fresh dependency versions each time. Either commit the lockfile in this fork (recommended), or build locally and upload `build/` with the Vercel CLI.
- **Google sign-in origin:** register the **production** URL (`https://<project>.vercel.app` or a custom domain) as an *Authorized JavaScript origin* on the Web OAuth client (§5.1). Preview deployments get different URLs, so sign-in won't work on them unless each one is added ⚠️.
- **Size:** `public/` is about 13 MB with no file over 20 MB ✅; JS chunks are large (`chunkSizeWarningLimit: 4000`). Expect a slow first load on mobile data. The PWA service worker (A+) makes later loads fast.
- **Public URL is fine:** the site stores nothing on Vercel. A visitor's library lives in their own browser and their own Google Drive. ⚠️ Vercel's free Hobby plan is meant for personal, non-commercial use, which matches this project.
- **Alternatives** with the same static model and settings: Cloudflare Pages, Netlify, GitHub Pages.

## 3. Replacement strategy

| Level | What we replace | Keeps | Verdict |
| --- | --- | --- | --- |
| 0. Stopgap | Nothing on the wire. Use upstream "Local folder" (`folder`) pointed at a **Google Drive for desktop** synced folder (e.g. `G:\My Drive\KoodoReaderSync`) | Bundle `SyncUtil("folder")` (works offline 🔬) | PC↔laptop only; still needs gates G2–G8 removed for `folder` and local credential storage; Drive-for-desktop file conflicts on `.db` ⚠️. **Fallback only** |
| **1. Transport + credentials** *(recommended)* | `SyncUtil` construction for `service === "gdrive"`, credential resolution, gates | `SyncHelper` merge, `ConfigUtil`/`BookUtil`/`CoverUtil`, remote layout, UI flows | **v1** |
| 2. Engine | `SyncHelper` calls in `header/component.tsx:355-365, 508-558` replaced with our own merge (same injected utilities, or a new per-record protocol using the Drive Changes API) | UI, local storage | Later, only if level 1's limits hurt (§7.3) |

Level 1 works because `SyncHelper` only touches remote storage through the utilities we pass it (🔬 all remote calls in the probe went through `ConfigUtil.*`, `BookUtil.*`, `DatabaseService.*`). ⚠️ M0 must confirm that no bundle code builds its own `SyncUtil` internally during a full sync (inspect network/IPC traffic).

## 4. Google Drive folder structure

```
My Drive/
└── KoodoReaderSync/                     appProperties {koodoSyncRoot: "v1"}  (name configurable)
    ├── config/
    │   ├── sync.json                    sync-record map (the merge index)
    │   ├── config.json                  CommonTool.configList values (minus secrets, §7.2)
    │   ├── books.db  notes.db  bookmarks.db  words.db  plugins.db     whole-table SQLite images
    │   └── (transient) test.txt         connection test
    ├── book/     <bookKey>.<ext>        immutable per key
    ├── cover/    <bookKey>.<ext>
    └── backup/   data.zip               manual cloud backup
```

**Why this layout:** it's exactly what `ConfigUtil`/`BookUtil`/`CoverUtil` request (`type` ∈ `config|book|cover|backup`; names from `configUtil.ts`, `bookUtil.ts`, `coverUtil.ts`) and what upstream transports produce 🔬. The transport stays a thin name→file mapping.

**Drive specifics the transport must handle** ⚠️
- **Names aren't unique in Drive.** Keep a per-folder `name → {id, md5Checksum, size, modifiedTime}` index (`files.list` with `q: '<folderId>' in parents and trashed=false`, `pageSize=1000`, paginated). Overwrite with **`files.update` on the existing id** (keeps one file and its revisions). On duplicates, keep the newest `modifiedTime` and trash the rest.
- **Root discovery:** `q: appProperties has {key='koodoSyncRoot' and value='v1'} and trashed=false`, falling back to name + `'root' in parents`. Cache the id (Electron: `electron-store`; web: `localStorage`). Create subfolders lazily.
- **Deletes:** move to trash (`files.update {trashed:true}`) instead of permanent delete, so mistakes are recoverable.

## 5. Authentication

### 5.1 Google Cloud setup (one time)

1. Create a project and enable the **Google Drive API**.
2. OAuth consent screen: *External*, add yourself as a user, scope **`drive.file`** only. ⚠️ Apps left in *Testing* get refresh tokens that **expire after 7 days**. Move the app to *In production*; with only non-sensitive scopes this shouldn't need Google verification. Confirm in M0.
3. Create credentials: an **OAuth client "Desktop app"** for Electron and an **OAuth client "Web application"** with *Authorized JavaScript origins* = the Vercel production URL, e.g. `https://<project>.vercel.app` (+ `http://localhost:3000` for `yarn start`).
4. Config: git-ignored **`.env.local`** (already in `.gitignore`) holding `VITE_GDRIVE_DESKTOP_CLIENT_ID`, `VITE_GDRIVE_DESKTOP_CLIENT_SECRET`, `VITE_GDRIVE_WEB_CLIENT_ID`, read via `import.meta.env`. The renderer passes the desktop pair to `gdrive-auth-start`. ⚠️ Google treats desktop-app client secrets as non-confidential; they still don't belong in git.

### 5.2 `drive.file` vs `drive`

| | `drive.file` *(recommended)* | `drive` (full) |
| --- | --- | --- |
| Sees | Only files and folders **created by this app** (or opened through the Picker) ⚠️; visibility is per Cloud project, so desktop and web clients of the same project should share it ⚠️ verify in M0 | Everything in your Drive |
| Classification ⚠️ | Non-sensitive | Restricted (verification and security assessment for production; Testing mode means 7-day tokens) |
| Can adopt EPUBs you drop into the folder from the Drive website or phone app | ❌ (needs the Picker) | ✅ |
| Blast radius if a token leaks | This folder | Whole Drive |

### 5.3 Desktop (Electron): loopback + PKCE in main

```
Renderer (syncSetting)          Main: src/utils/main/gdrive-auth.js                       Google
 invoke("gdrive-auth-start",
        {clientId, clientSecret}) ──► validate strings; verifier + S256 challenge + state
                                      http server on 127.0.0.1:<random port>
                                      shell.openExternal(accounts.google.com/o/oauth2/v2/auth?
                                        client_id&redirect_uri=http://127.0.0.1:<port>&response_type=code
                                        &scope=drive.file&code_challenge&code_challenge_method=S256
                                        &state&access_type=offline&prompt=consent) ──────────► consent
                                      ◄──────── GET /?code&state ──────────────────────────────────
                                      check state; POST oauth2.googleapis.com/token
                                        (code, code_verifier, client_id, client_secret, redirect_uri) ─► tokens
                                      safeStorage.encryptString(refresh_token) → electron-store "gdriveAuth"
                                      access token kept in memory only; about.get?fields=user → email
 ◄── {ok: true, email}                close loopback server
```

- **Refresh:** before each request batch, if the access token expires within 5 min, `POST /token grant_type=refresh_token`. On `invalid_grant`, clear `gdriveAuth` and return a typed error so the UI can ask the user to reconnect.
- **Sign out:** `POST https://oauth2.googleapis.com/revoke`, then delete `gdriveAuth` and the cached folder ids.
- **No secrets on the renderer side or in logs** (AGENTS rule). This also fixes the upstream "credentials cross IPC on every call" issue for our source.
- ⚠️ If `safeStorage.isEncryptionAvailable()` is false (some Linux setups), refuse to persist and stay session-only.
- Network: use axios or Node `https` (they honor the proxy agents set at `main.js:539-540`) or `net.fetch`. **Not** Node's global `fetch`.

### 5.4 Web / phone: Google Identity Services token client

- Load `https://accounts.google.com/gsi/client` on demand (same pattern as `googlePicker.ts:14-35`), then `google.accounts.oauth2.initTokenClient({client_id, scope: drive.file, callback})`.
- First connect needs a user gesture (`requestAccessToken({prompt: "consent"})`). After that, use `requestAccessToken({prompt: ""})` whenever the token is missing or expired (about 1 h ⚠️). This is usually silent if the Google session is alive.
- Keep the token **in memory** (optionally `sessionStorage`). Persist only a non-secret hint (`gdriveAccountEmail`) for `login_hint`.
- Auth-code + refresh tokens on the web would need a backend holding the web client secret (e.g. a small `/oauth/token` endpoint added to `httpserver/`). Defer unless hourly re-auth turns out to be annoying.

## 6. Transport: `SyncUtil`-compatible classes

### 6.1 Contract (derived from call sites ✅ and probes 🔬)

| Member | Electron main (`GDriveSyncUtil`) | Browser (`GDriveBrowserSyncUtil`) | Must reproduce |
| --- | --- | --- | --- |
| `constructor(service, config)` | `config` = `{service, storagePath, …}` from `cloud-*` payloads (`main.js:485-491`) | `config` from `getCloudConfig` (`syncService.ts:16-19`) | Ignore credential fields; get tokens from the auth module |
| `uploadFile` | `(remoteName, localName, type)` → `boolean`; reads `<storagePath>/<type>/<localName>` (`main.js:1265`) | `(name, type, Blob \| ArrayBuffer)` → `boolean` (`configUtil.ts:115`, `bookUtil.ts:525`, `coverUtil.ts:408`) | Create or overwrite `<root>/<type>/<name>` |
| `downloadFile` | `(remoteName, localName, type)` → `boolean`; writes `<storagePath>/<type>/<localName>` (`localName` may be `temp-…`, `main.js:1275-1279`) | `(name, type)` → `ArrayBuffer \| false` (`configUtil.ts:59`, `bookUtil.ts:474`) | Missing file → `false` (callers treat it as "empty cloud") |
| `deleteFile(name, type)` | → `boolean` | same | Trash |
| `listFiles(type)` | → `string[]` | same | Names only |
| `isExist(prefix, type)` | → matching name or `false` 🔬 (`"K1"` → `"K1.epub"`) | same | Prefix match on the index |
| `getStats()` / `resetCounters()` | `{total, completed, pending, running, hasFailedTasks}` 🔬 | same | Count every op since reset; `hasFailedTasks` after retries are exhausted (`header:526-538`) |
| `getDownloadedSize()` | bytes of the active download | same | Progress toast (`common.ts:1486-1557`) |
| `clearQueue()` | cancel pending | same | Called by `cloud-close` / `removeSyncUtil` |
| `listFileInfos`, `remote.downloadFile`, `remote.config.access_token`, `getAuthUrl` | Picker / OAuth only | | **Not needed v1.** Our UI uses its own connect flow; Picker import is optional (M5) |

### 6.2 Mechanics

| Concern | Design |
| --- | --- |
| Concurrency | Internal semaphore (default **4**) regardless of `runTasksWithLimit(tasks, 99, …)` |
| Retries | `401` → refresh once, retry. `403 rateLimitExceeded/userRateLimitExceeded`, `429`, `5xx`, network errors → exponential backoff + jitter, up to 5 tries ⚠️ (Drive error reasons) |
| Upload | Index hit → `PATCH /upload/drive/v3/files/{id}`, else `POST /upload/drive/v3/files` with `parents`. ≤ 5 MiB `uploadType=multipart`; larger `uploadType=resumable` in 8 MiB chunks (multiples of 256 KiB ⚠️) |
| **MD5 skip** | Before uploading, compare the local file's MD5 (stream hash in main; `CryptoJS`/`crypto.subtle` digest on web) with the index's `md5Checksum`. Equal → count as completed, skip. Avoids re-uploading books, covers and unchanged `.db` files |
| Download | `GET /drive/v3/files/{id}?alt=media`; Electron streams to `<target>.part`, then renames (atomic, like `configUtil.ts:33-55`) |
| Index freshness | Rebuild each folder index on `resetCounters()`, which runs at the start of every sync (`common.ts:1577`), so other devices' changes are seen |
| Validation | Main validates `fileName` (no `/ \ ..`, length ≤ 255), `type ∈ {config, book, cover, backup}`, and `storagePath` (string, absolute) before any fs or network op (AGENTS rule) |
| Clock-skew guard | Compare the `Date` response header with `Date.now()`; warn if skew > 2 min, because the protocol is last-writer-wins on device clocks |

## 7. Sync strategy and conflict resolution

### 7.1 Per data type (level 1 inherits `SyncHelper` semantics 🔬)

| Data | Unit | Rule | Notes / mitigation |
| --- | --- | --- | --- |
| Book metadata (`books`) | row | LWW by sync-record time; deletes are tombstones in `sync.json` | Same file imported on two devices before syncing gives **two keys** (key generation is opaque). v1: import each book on one device; M5: optional MD5 de-dup tool |
| Book file | file `book/<key>.<ext>` | Immutable per key; upload when missing in the cloud listing | MD5 skip; on-demand download (§8) |
| Cover | file | Last upload wins | Small |
| **Reading position** (`recordLocation[bookKey]`) | entry | LWW | Requires sane clocks (§6.2). "Furthest position wins" would need level 2 |
| Reading time (`readingTime[bookKey]`) | entry | LWW | ⚠️ Reading the same book on two devices between syncs likely loses one side's increment. Level 2 could sum per-device counters |
| Notes / highlights / annotations | row | LWW; local update vs cloud delete → cloud wins unless `isKeepLocal` | Keys are ms timestamps (tiny collision risk) |
| Bookmarks, words, plugins | row | LWW | |
| Shelves (`shelfList[name]`) | entry | LWW per shelf | A rename is delete + add |
| Collections (`bookCollection[key]`) | entry | LWW | |
| Lists (`recentBooks`, `favoriteBooks`, `deletedBooks`, `noteTags`, `themeColors`) | **whole list** | LWW | Concurrent edits on two devices: one list wins |
| Settings (`readerConfig[k]`) | key | LWW | Per-device keys (e.g. storage paths) shouldn't sync. ⚠️ Check which keys `SyncHelper` applies |

### 7.2 Fork-side rules (our code, no bundle edits)

1. **Never enable Koodo Sync** for `gdrive`. Force `isEnableKoodoSync = "no"` and skip `updateUserConfig`/`resetKoodoSync`.
2. **Strip secrets from `config.json`**. In `ConfigUtil.uploadConfig("config")`, drop `aiModelConfig` and `thirdpartyToken` when the service is `gdrive` (`configUtil.ts:75-81`).
3. **Don't re-stamp unrelated records** (the resurrection bug class documented in `databaseService.ts:140-163`). New code writes through `DatabaseService`/`ConfigService` only.
4. **Single-flight per device**: keep the existing `isSyncingRef` guard. A cross-device lock file is optional (Drive has no atomic create-if-absent) ⚠️.
5. **Triggers** stay as upstream (startup, reader close, tab visible, interval, button) but no longer require `isAuthed` (§9).

### 7.3 When to move to level 2 (own engine)

Consider it if whole-table `.db` uploads get slow on mobile, list-level LWW loses data you care about, reading time drifts, or you want furthest-progress-wins. The level 2 sketch is per-record JSON files or per-device append-only change logs under `KoodoReaderSync/records/`, incremental pulls via `changes.list` + `startPageToken`, and the same local storage APIs. That's a substantial project; defer.

## 8. Avoiding unnecessary large transfers

| Rule | Where |
| --- | --- |
| Book files never download during sync. They download when opened (`BookUtil.redirectBook` → `downloadBook`) or via the explicit "Auto download cloud books" toggle | `bookUtil.ts:242-334`, `syncSetting:635-671` |
| Upload book files only when missing from `listFiles("book")`, with MD5 skip on top | §6.2 |
| `cache-<key>.zip` is never uploaded by sync (`uploadBook` returns for `cache*`) | `bookUtil.ts:491-493` |
| Whole-table `.db` uploads happen only for tables with changes 🔬; MD5 skip catches no-op re-uploads | §5.4 of EXISTING_SYNC_ANALYSIS |
| Phone: keep `autoOffline` off; offer "Remove offline copy" (`deleteOfflineBook`) to free IndexedDB space | `bookUtil.ts:575-583` |
| Resumable uploads for large books; show progress via `getDownloadedSize` / stats | §6.2 |

## 9. Files and IPC to add or change

### 9.1 New IPC channels (all `invoke`)

| Channel | `main.js` | `preload.js` | Payload → result |
| --- | --- | --- | --- |
| `gdrive-auth-start` | `ipcMain.handle` → `gdrive-auth.js` | add to `INVOKE_CHANNELS` (`preload.js:3-96`) | `{clientId, clientSecret}` → `{ok, email?, error?}` |
| `gdrive-auth-status` | same | same | `—` → `{connected, email?}` |
| `gdrive-auth-signout` | same | same | `—` → `{ok}` |

**Transport needs no new channels.** The existing `cloud-upload/download/delete/list/exist/progress/reset/stats/close` dispatch on `config.service === "gdrive"`. `src/react-app-env.d.ts` needs no change (`invoke<T>` is generic); add result interfaces next to the caller.

### 9.2 New files

| File | Purpose |
| --- | --- |
| `src/utils/main/gdrive-auth.js` | Main-process OAuth: PKCE loopback, refresh, revoke, `safeStorage` persistence, `getAccessToken()` |
| `src/utils/main/gdrive-sync-util.js` | Main-process `GDriveSyncUtil` (§6). Lives under `src/utils/main/` so `package.json › build.files` ships it |
| `src/utils/main/gdrive-sync-util.test.ts` | Vitest contract tests with a mocked Drive HTTP layer (pattern: `fs-util.test.ts`) |
| `src/utils/storage/gdriveBrowserSyncUtil.ts` | Browser `GDriveBrowserSyncUtil` (§6) |
| `src/utils/storage/gdriveBrowserAuth.ts` | GIS token client wrapper |
| *(M5)* `public/manifest.webmanifest` (+ icons, service worker) | PWA |

### 9.3 Modified files (surgical)

| File | Change |
| --- | --- |
| `main.js:485-509` | `getSyncUtil`/`getPickerUtil`: when `config.service === "gdrive"`, return a cached `GDriveSyncUtil` instead of the bundle `SyncUtil`. Add the three `gdrive-auth-*` handlers |
| `preload.js:3-96` | Allowlist the three channels |
| `src/constants/driveList.tsx` | Add `{label: "Google Drive (personal folder)", value: "gdrive", icon: "icon-googledrive", isPro: false, support: ["desktop","browser","phone"], scoped: true}` |
| `src/utils/storage/syncService.ts:11-40` | `getSyncUtil`: `service === "gdrive"` → `GDriveBrowserSyncUtil` (skip `isTokenExpired`) |
| `src/utils/file/common.ts:284-312` | `getCloudConfig`/`getCloudToken`: for `gdrive`, return `{service: "gdrive", rootFolderName}` locally, with **no** `decryptToken` |
| `src/utils/common.ts` | Add `isCloudSyncAllowed()` (`is_authed === "yes" \|\| defaultSyncOption === "gdrive"`). `testConnection` web branch dispatch (`:1413`). Make `resetKoodoSync` a no-op for `gdrive` |
| `src/containers/header/component.tsx` | G5/G6: allow the sync button and startup auto-sync via `isCloudSyncAllowed()`. Guard `handleFetchUserInfo()` behind `isAuthed` (`:161, :235, :904`) to avoid the `handleExitApp` wipe. Skip the Koodo Sync upsell (`:457-503`) for `gdrive` |
| `src/containers/settings/syncSetting/component.tsx` | G2/G3/G4 for `gdrive`. New add-flow branch: call `gdrive-auth-start` (Electron) or GIS (web), then `setListConfig("gdrive","dataSourceList")` and set the default if empty (mirroring `:226-255` without `encryptToken`). Delete-flow: `gdrive-auth-signout`. Show sync toggles and the interval when `isCloudSyncAllowed()` |
| `src/utils/file/bookUtil.ts:277, 494, 539` / `coverUtil.ts:381, 484` | Replace `is_authed` checks with `isCloudSyncAllowed()` |
| `src/utils/file/configUtil.ts:70-117` | Strip `aiModelConfig`/`thirdpartyToken` from `config.json` for `gdrive` |
| `src/assets/locales/en.json` | New keys: "Google Drive (personal folder)", "Connect Google Drive", "Reconnect Google Drive", "Device clock is off by {{min}} minutes", … |

## 10. Milestones (each ends with a verifiable check)

| # | Scope | Done when |
| --- | --- | --- |
| **M0. Spike** (no app code) | Cloud project + both clients. A throwaway Node script: PKCE loopback, create `KoodoReaderSync`, upload/list/download. Repeat the listing with the **web** client. Check token lifetime and status in Production. Run one full upstream sync against a recording fake transport to confirm every remote op goes through injected utils | Both clients list the same folder. A refresh still works after Production publish. No unexpected network calls found |
| **M1. Desktop auth** | `gdrive-auth.js`, IPC, allowlist, settings "Connect" button, status display, sign-out | Connect, restart the app, still connected. The refresh token is not visible in renderer devtools or logs. Sign-out revokes (next refresh fails) |
| **M2. Desktop transport** | `gdrive-sync-util.js` + vitest contract tests; `main.js` dispatch; Test-connection button | `yarn test` passes (upload/overwrite/duplicate-cleanup/download-missing/isExist-prefix/stats/backoff). "Test" in settings uploads and deletes `config/test.txt` |
| **M3. Desktop sync end-to-end** | Credential bypass, gates, Koodo Sync suppression, secret stripping, guards | PC: import a book, highlight, bookmark, read to 40%, sync. Laptop: sync → same book (metadata + cover), highlight, bookmark; opening downloads the file and resumes at 40%. Delete a highlight on the laptop, sync both, and it stays deleted on the PC. **Zero requests to `*.koodoreader.*`** (check devtools network and the main log) |
| **M4. Web/phone** | `gdriveBrowserSyncUtil.ts`, `gdriveBrowserAuth.ts`, `syncService` dispatch, Vercel deployment (§2.1) | Phone browser: connect, sync, the library appears, opening a book downloads and renders it, and progress round-trips to the desktop within one sync each way |
| **M5. Hardening** | Duplicate-name cleanup, clock-skew warning, resumable uploads for big books, PWA manifest + `storage.persist()`, optional Picker import, optional MD5 book de-dup | 1,000-book library syncs without rate-limit failures; phone survives a browser restart without losing data |

## 11. Testing approach

- **Unit (Vitest, `src/**/*.test.ts`):** transport contract against a fake Drive HTTP layer (index build, pagination, duplicates, PATCH vs POST, MD5 skip, retry/backoff, 401 refresh, path validation).
- **Protocol regression:** keep a probe-style test that runs `SyncHelper.compareAll/startSync/runTasksWithLimit` with fakes (DATA_AND_STORAGE appendix). It catches behavior changes if the bundles are ever updated.
- **Manual matrix:** {PC, laptop, phone} × {add book, add/edit/delete note, bookmark, progress, shelf, delete book} × {online, offline-then-sync, both devices offline then sync}.

## 12. Open questions: decide before coding

| # | Question | Options | Recommendation |
| --- | --- | --- | --- |
| Q1 | **How will you read on the phone?** | A hosted web/PWA · B Capacitor wrapper · C KOReader (progress only) · D official app (incompatible) | ✅ **Decided 2026-12-20: A** (hosted web build), A+ later |
| Q2 | Where will the web build be hosted (fixes the OAuth JS origin)? | Vercel · Cloudflare Pages · Netlify · GitHub Pages · home server | ✅ **Decided 2026-12-20: Vercel** (§2.1) |
| Q3 | How much of your Drive may the app access? | "Only files it created itself" (`drive.file`) · "Everything in my Drive" (`drive`) | **`drive.file`**. The cost: books must be added through the app's import, not by dropping files into the folder from the Drive website/app. *Asked again in plain language 2026-12-20; awaiting answer* |
| Q4 | Reuse Koodo's existing sync logic (the closed `SyncHelper`), or write our own? | Level 1 (reuse) · Level 2 (own protocol) | **Level 1**; revisit after M4 if its fixed rules (§7.1: latest-saved position wins, reading-time and list edits can be lost) bother you. *Asked again in plain language 2026-12-20; awaiting answer* |
| Q5 | Keep upstream Koodo login and data sources working? | Keep (isolated changes, easier upstream merges) · strip | **Keep**; add our source alongside |
| Q6 | Phone book policy? | On demand · auto-download all · size cap | **On demand** |
| Q7 | Encrypt content in Drive client-side? | No · yes (breaks Drive previews, adds key management) | **No** for v1 |
| Q8 | Folder name/location; allow picking an existing folder? | Fixed `KoodoReaderSync` at root · configurable name · Picker-chosen folder | Configurable name at root |
| Q9 | Conflict-policy changes (furthest progress, summed reading time)? | Accept LWW · level 2 later | Accept LWW for v1 |
| Q10 | Same-book-imported-on-two-devices duplicates? | Accept · MD5 de-dup tool (M5) | Accept, plus a habit of importing on one device |
| Q11 | Ship the desktop app how? | `yarn dev` only · `yarn release` installers on both PCs | Installers (dev and packaged builds don't share `localStorage`) |

### 12.1 Pending decisions, in plain language

Q3 and Q4 as put to the project owner on 2026-12-20, written for someone who doesn't know the codebase.

#### Q3: How much of your Google Drive should the app be allowed to see?

When you connect the app, Google asks what it may access. There are two choices:

- **A. Only the files the app creates itself (recommended).** The app makes its own "KoodoReaderSync" folder and sees only what it puts there. Everything else in your Drive stays invisible to it.
  - *Gain:* safer, and Google's setup is simple. You sign in once and stay signed in.
  - *Lose:* you can't add a book by dropping an EPUB into that folder from the Google Drive website or app. You add books with the app's own Import button, on any device.
- **B. Your whole Google Drive.**
  - *Gain:* you could drop books into the folder from anywhere.
  - *Lose:* Google treats full-Drive access as high-risk. For a personal app that likely means signing in again every 7 days, or clicking through "unverified app" warnings ⚠️ (exact rules to be confirmed in M0).

**The real question:** are you fine always adding books through the app's Import button? If yes, choose A.

#### Q4: Reuse Koodo's existing sync logic, or write our own?

Every sync has to work out what changed on each device and which version wins. For example, you highlight something on the laptop and delete a note on the PC. Koodo already has a piece of code that does this. It's sealed (we can't read or change it), but it works, and we can connect it to Google Drive.

- **A. Reuse it (recommended).** We only build the Google sign-in and the connection to your Drive.
  - *Gain:* much less work, and the same proven behavior Koodo users already have.
  - *Lose:* a few rules we can't change:
    - If you read the same book on two devices without syncing in between, the most recently saved position wins, not the furthest one.
    - Reading-time statistics can lose some minutes.
    - If you edit Favorites (or Recent, Trash, note tags) on two devices at the same time, one device's changes win.
- **B. Write our own.**
  - *Gain:* we could change any of those rules.
  - *Lose:* weeks of extra work, and more risk of bugs that lose notes.

**Suggestion:** A now. Switch to B only if one of those rules actually bothers you after real use.

## 13. Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| A bundle internally builds its own `SyncUtil` | Traffic bypasses our transport | M0 traffic inspection; if hit, wrap at the IPC/`SyncService` level or go to level 2 |
| `drive.file` visibility differs between the desktop and web clients ⚠️ | Phone can't see the desktop folder | M0 check; fallback: same client type everywhere, or `drive` scope |
| Testing-mode 7-day refresh tokens ⚠️ | Silent desktop disconnects weekly | Publish to Production |
| Accidental Koodo API 401 → `handleExitApp` | Wipes data-source config | Guard every `handleFetchUserInfo`/Koodo request behind `isAuthed` |
| Device clock skew | Wrong LWW winner | Skew warning (§6.2); keep devices on network time |
| Mobile storage eviction | Lost local data on the phone | Drive is the source of truth; PWA + `storage.persist()`; on-demand books |
| Drive rate limits / duplicate names | Failed tasks, duplicates | Semaphore + backoff; index de-dup |
| Upstream merges touch the same files | Merge conflicts | Keep changes small and isolated in new files; this doc lists every touched line range |
