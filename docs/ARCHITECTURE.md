# Architecture and developer guide

> Part of the fork docs ([index](README.md)). Evidence marks: ✅ source read · 🔬 runtime probe of public bundle exports · ⚠️ verify.

## 1. Tech stack

| Area | Technology | Where |
| --- | --- | --- |
| Desktop shell | Electron 35 (`main.js` CommonJS main process, sandboxed renderers) | `package.json` devDependencies ✅ |
| Renderer | React 19 + TypeScript 5.9, Vite 6, `react-router-dom` v7 (`HashRouter`) | `vite.config.mts`, `src/router/index.tsx` ✅ |
| State | Zustand 5: one store, `src/store/useAppStore.ts` | ✅ |
| i18n | `i18next` + `react-i18next`, 40+ locales in `src/assets/locales/` | ✅ |
| Desktop DB | `better-sqlite3` (WAL mode), one `.db` file per table | `main.js:402`, `main.js:463-484` ✅ |
| Web DB | `localforage` (IndexedDB), or `sql.js` `.db` files in a user-picked folder | `src/utils/storage/databaseService.ts` ✅ |
| Settings and progress | `localStorage` via bundle `ConfigService` | 🔬 (see [DATA_AND_STORAGE.md §3](DATA_AND_STORAGE.md#3-configservice-localstorage-namespaces)) |
| Main-process settings | `electron-store` | `main.js:21-24` ✅ |
| Reading engine | `src/assets/lib/kookit.min.js` (closed, minified) | ✅ |
| Sync/SQL/config engine | `kookit-extra.min.mjs` (main process), `kookit-extra-browser.min.js` (renderer) | ✅ |
| WASM helpers | `public/lib/*` (7z, unrar, pdfjs, sql.js, tesseract, onnxruntime, …) loaded globally by `index.html` | ✅ |
| Optional server | Go 1.25 `httpserver/` (file server for the "Docker" data source, KOReader sync, OPDS) | `httpserver/go.mod` ✅ |
| Tests | Vitest (`src/**/*.test.ts`, node env); Playwright config present | `vitest.config.ts`, `playwright.config.ts` ✅ |

## 2. Layer diagram

```
┌──────────────────────────────────────── Electron main process (main.js) ─────────────────────────────────────────┐
│ windows: mainWin · readerWindow (open-book) · mainView WebContentsView (new-tab) · dict/trans/link aux · chat       │
│ IPC handlers (~110)   SQLite: getDBConnection() → <data>/config/<table>.db (better-sqlite3, WAL)                    │
│ cloud: getSyncUtil()/getPickerUtil() → new SyncUtil(service, config)  ← kookit-extra.min.mjs (dynamic import)      │
│ backup/restore streaming (src/utils/main/backup-util.js) · fs bridge (src/utils/main/fs-util.js)                   │
│ electron-store · electron-log · proxy (system/HTTP/SOCKS) · permissive CORS injection · koodo-reader:// deep links │
└───────────────▲──────────────────────────────────────────────────────────────────────────────────────────────────┘
                │ ipcRenderer.invoke / send / sendSync / on   (allowlisted in preload.js)
┌───────────────┴──────────────── preload.js (contextBridge → window.electronAPI) ─────────────────────────────────┐
│ invoke/send/sendSync/on/once/removeListener · fs (sync+async over file-command) · path/os/crypto (node-command)   │
└───────────────▲──────────────────────────────────────────────────────────────────────────────────────────────────┘
┌───────────────┴──────────────────────────── Renderer (src/, React 19 + Vite) ────────────────────────────────────┐
│ router → pages (manager, reader, login, redirect, stats) → containers/components (function components + hooks)   │
│ Zustand useAppStore (8 namespaces)                                                                                │
│ utils/storage: DatabaseService · SyncService · TokenService      utils/file: BookUtil · CoverUtil · ConfigUtil …   │
│ bundle: kookit-extra-browser.min.js (ConfigService, SyncHelper, SyncUtil, SqlStatement, CommonTool, …)            │
│         kookit.min.js (BookHelper, renditions/parsers)                                                            │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
        │ web/browser mode: same renderer without electronAPI (isElectron === false)
        ▼
  IndexedDB (localforage) or File System Access folder · localStorage · fetch() to cloud APIs

  httpserver/ (Go, optional, Docker): /upload /download /delete /list (Basic auth) · KOReader sync · OPDS
```

## 3. Directory structure (annotated)

```
main.js                  Electron main (2.6k lines): windows, IPC, SQLite, cloud transport host, backup, deep links
preload.js               contextBridge API + IPC allowlists (read this before adding any channel)
chat-preload.js          tiny preload for the support-chat window (exposes window.chatAPI.send)
index.html               Vite entry; loads public/lib WASM/UMD libs globally; mounts /src/index.tsx
vite.config.mts          dev server :3000 on 0.0.0.0; build → build/ (base "./", chunks "kookit"/"vendor", target chrome130)
httpserver/              Go server: main.go (file API), koreader.go (KOReader sync), opds.go
Dockerfile, docker-compose*.yml   Caddy serving prebuilt build/ + httpserver binary (ports 80, 8080, 7200)
src/
  index.tsx              theme/font init → <Router/>
  router/                HashRouter; /manager/*, /login, /stats, /<format>/* reader routes, / redirect
  pages/                 manager (library shell), reader (HtmlReader), login (Koodo account), redirect (OAuth landing), stats
  containers/            header (sync orchestration lives here!), lists, panels, settings/*, sidebar, viewer
  components/            dialogs (importDialog = Google Picker import), importLocal (book import), …
  store/useAppStore.ts   the only state store
  models/                Book, Note, Bookmark, DictHistory, Plugin, Collection, BookLocation, HtmlBook
  constants/             driveList.tsx (data sources), settingList.tsx (syncSettingList, …), …
  utils/
    common.ts            grab-bag helpers (getStorageLocation, generateSyncRecord, prepareThirdConfig, throttle…)
    storage/             databaseService.ts · syncService.ts · tokenService.ts
    file/                bookUtil · coverUtil · configUtil · sqlUtil · backup · restore · localFile (web FS API) · googlePicker · import · export …
    request/             Koodo API wrappers: user.ts, thirdparty.ts (OAuth/token server), reader.ts, common.ts
    main/                CommonJS modules required by main.js (fs-util, backup-util, network-util, proxy, OCR, …) + *.test.ts
    reader/              iframe reading helpers (manual regression needed after edits)
    plugins/             TTS/dict/AI plugin system (main/ part runs in Electron main)
  assets/lib/            closed minified bundles: kookit.min.js, kookit-extra.min.mjs, kookit-extra-browser.min.js
  assets/locales/        i18n JSON (add new keys to en.json)
public/lib/              WASM/UMD libraries served at /lib/*
scripts/                 patch-nan.js (postinstall), i18n-script.js, delete-branches.sh
```

## 4. Electron main process (`main.js`)

| Responsibility | Where | Notes |
| --- | --- | --- |
| Paths | `main.js:82-94` ✅ | `configDir = app.getPath("userData")`, `dirPath = <userData>/uploads`, `dataPath = <userData>/uploads/data` (default library), caches `tts/ comic/ ocr/ trans/ data/temp` |
| Main window | `createMainWin` `main.js:676-777` ✅ | Loads `http://127.0.0.1:3000` in dev, `file://…/build/index.html` packaged (`main.js:705-707`) |
| Renderer hardening | `main.js:382-401`, `hardenAppContents` `main.js:288-302` ✅ | `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: !isDev`; blocks `window.open` and external navigation |
| Reader windows | `open-book` `main.js:1079-1211` ✅ | `BrowserWindow`; two-phase close `before-reader-close` → `reader-close-ready`, then `reading-finished` to the main window (which triggers auto-sync) |
| In-app tabs | `new-tab` `main.js:2205-2220`, `exit-tab` `main.js:2232` ✅ | `WebContentsView` overlay (used when `isOpenInMain === "yes"`) |
| Aux windows | `open-url` `main.js:2296-2318`, `new-chat` `main.js:2159-2187` ✅ | dict / trans / link windows without preload; chat window with `chat-preload.js` |
| Reader fs sandbox | `createReaderFileAccess` `src/utils/main/fs-util.js:122-347` ✅ | Reader `webContents` may only read/write inside the data root, `storagePath`, `markdownSyncPath`, and read the book file |
| SQLite | `getDBConnection` `main.js:463-484`; `database-command` `main.js:1685-1714` ✅ | Schema and statements come from bundle `SqlStatement` |
| Cloud transport host | `getSyncUtil`/`getPickerUtil` `main.js:485-509`; `cloud-*` handlers `main.js:1263-1339` ✅ | One cached `SyncUtil` per `config.service` |
| Token blob | `encrypt-data`/`decrypt-data` `main.js:1485-1510` ✅ | XOR with machine id → `electron-store.encryptedToken` |
| Backup/restore | `backup-path`/`restore-path` `main.js:1736-1751` → `src/utils/main/backup-util.js` ✅ | Streaming zip (yazl/yauzl) |
| Network | `applyProxyToSession` `main.js:523-572`; `applyCorsToRendererRequests` `main.js:2484-2513` ✅ | System proxy by default (also sets Node `http/https.globalAgent`). CORS headers forced to `*` for **all** renderer HTTP(S) responses |
| Deep links | `setAsDefaultProtocolClient("koodo-reader")` `main.js:2539`; `handleCallback` `main.js:2580-2638` ✅ | `?code=` → `oauth-callback`; `?pickerData=` → `picker-finished`; `bookKey`/`noteKey`/`importUrl` |

> ⚠️ Node's built-in `fetch` (undici) does **not** use `http(s).globalAgent`. Main-process code that must honor the proxy should use `https`/axios (which use the agents set in `main.js:539-540`) or Electron `net.fetch` (`net` is already imported at `main.js:15`).

## 5. `preload.js` and the IPC allowlists

`window.electronAPI.invoke` is **not a passthrough**. Each wrapper calls `assertChannel` (`preload.js:129-132`) and throws `IPC channel is not allowed: <name>` for unlisted channels. ✅

| Set | Lines | Channels (grouped) |
| --- | --- | --- |
| `INVOKE_CHANNELS` | `preload.js:3-96` | **Cloud:** `cloud-upload`, `cloud-download`, `cloud-progress`, `cloud-reset`, `cloud-stats`, `cloud-delete`, `cloud-list`, `cloud-exist`, `cloud-close`, `picker-download`, `picker-progress`, `picker-list`, `check-cloud-url` · **Secrets:** `encrypt-data`, `decrypt-data`, `get-mac`, `get-device-name` · **DB:** `database-command`, `custom-database-command`, `close-database` · **Files:** `file-command`, `select-path`, `select-file`, `select-import-file`, `select-zip-file`, `select-book`, `open-explorer-folder`, `partial-md5`, `crypto-file-md5`, `backup-path`, `restore-path`, `list-zip-file`, `unzip-file`, `list-tar-file`, `untar-file`, `clear-temp-cache`, `get-cache-size` · **Windows:** `open-book`, `new-tab`, `reload-tab`, `adjust-tab-size`, `exit-tab`, `exit-reader`, `hide-reader`, `reader-window-*`, `reload-reader`, `reload-main`, `enter/exit-(tab-)fullscreen`, `open-url`, `new-chat`, `switch-moyu`, `set-always-on-top`, `set-auto-maximize`, `toggle-auto-launch`, `toggle-minimize-to-tray`, `set-system-title-bar`, `reset-reader-position`, `reset-main-position`, `open-console`, `capture-reader-page` · **Misc:** TTS (`generate-tts`, `get-tts-voices`, `get-cached-tts`, `save-tts-audio`, `clear-tts`), dict (`dict-*`), `system-ocr`, proxy (`get/set-proxy-config`, `test-proxy-connection`), biometric, Discord RPC, `update-win-app`, `cancel-download-app`, `clear-all-data`, `consume-pending-open-files`, `has-external-open-request`, `set-native-theme-source`, `open-external`, `get-debug-logs` |
| `SEND_CHANNELS` | `preload.js:97-101` | `reader-close-ready`, `tab-close-ready`, `reader-mouse-watch` |
| `SEND_SYNC_CHANNELS` | `preload.js:102-110` | `storage-location`, `url-window-status`, `get-dirname`, `system-color`, `user-data`, `file-command-sync`, `clipboard-read-text-sync` |
| `EVENT_CHANNELS` (main → renderer) | `preload.js:111-127` | `oauth-callback`, `picker-finished`, `before-reader-close`, `before-tab-close`, `reader-window-state`, `reader-mouse-leave`, `reading-finished`, `chat-message`, `import-url-from-link`, `open-file-request`, `open-book-from-link`, `open-note-from-link`, `download-app-progress`, `backup-progress`, `restore-progress` |

Exposed API (`preload.js:283-307`) ✅: `invoke, send, sendSync, on, once, removeListener, getPathForFile, fs, path, os, runtime, crypto, shell.openExternal, clipboard.readText`.

- `fs.*` is a Node-like facade over `file-command` / `file-command-sync` (`preload.js:203-255`). Operations: `exists, mkdir, read, write, append, readdir, stat, unlink, copyFile, rename, rm, emptyDir, copy` (`src/utils/main/fs-util.js:285-336`).
- `path`/`os.homedir`/`crypto.md5` use `ipcRenderer.sendSync("node-command-sync")` **directly** (`preload.js:257-281`). This internal channel is not in the allowlists. Its handler is `main.js:798-861`.
- Types: `src/react-app-env.d.ts` declares `Window.electronAPI`, with `invoke<T>(channel: string, …)` typed generically.

## 6. Renderer (`src/`)

- **Entry:** `index.html` → `src/index.tsx` (theme/font init, then `<Router/>`). ✅
- **Routes** (`src/router/index.tsx`) ✅: `/manager/*` (library; sub-routes in `src/router/routes.tsx`: `home, shelf, favorite, note, highlight, trash, empty`), `/login`, `/stats`, `/<format>/*` → `HtmlReader` for 30 format prefixes (incl. `/href/*`), `/` → `pages/redirect` (also the OAuth landing page).
- **Store** (`src/store/useAppStore.ts`) ✅: namespaces `manager, book, reader, progressPanel, viewArea, sidebar, backupPage, collection` (initial state `:77-217`). Type `AppState` (`:346`) = `stateType` (`:219`) + actions. Sync-relevant fields: `manager.isAuthed`, `manager.userInfo`, `manager.settingDrive`, `backupPage.dataSourceList`, `backupPage.defaultSyncOption`, `book.cloudSyncFunc`.
- **Where sync runs:** `src/containers/header/component.tsx` owns the whole sync cycle (`handleCloudSync`, triggers, timers). See [EXISTING_SYNC_ANALYSIS.md §5](EXISTING_SYNC_ANALYSIS.md#5-the-sync-cycle).
- **Persistence facades:** `DatabaseService` (tables), `ConfigService` (bundle; `localStorage`), `BookUtil`/`CoverUtil` (files), `ConfigUtil` (cloud config/db transfer), `TokenService` (secrets).

### The closed bundles (treat as frozen)

| Bundle | Imported by | Public exports 🔬 |
| --- | --- | --- |
| `kookit-extra.min.mjs` | `main.js` via dynamic `import()` (`main.js:487, 500, 1672, 1686, 1716`) | `ConfigService, SqlStatement, SyncUtil, ThirdpartyRequest` |
| `kookit-extra-browser.min.js` | renderer (`import … from "…/kookit-extra-browser.min"`) | `CollectionUtil, CommonTool, ConfigService, HighlightUtil, KOReaderUtil, KookitConfig, LoginHelper, NoteSyncManager, ReaderRequest, ReadingTimeUtil, SqlStatement, SyncHelper, SyncUtil, ThirdpartyRequest, UserRequest, WordSyncManager` |
| `kookit.min.js` | renderer (`BookHelper`, renditions) | not probed (reading engine, out of scope) |

External packages they import (from import statements only): main bundle uses `@aws-sdk/client-s3, axios, basic-ftp, electron-store, form-data, megajs, sse.js, ssh2-sftp-client, webdav` plus Node builtins. The browser bundle uses `@aws-sdk/client-s3, axios, buffer, crypto-js, megajs, sse.js, webdav/dist/web`.

> **Fork reality:** `AGENTS.md` says to change bundle behavior in the source repos `D:\Project\kookit` / `D:\Project\kookit-extra` and rebuild. **Those repos are not on this machine** (checked 2026-12-20). In this fork the bundles are frozen black boxes. All new behavior must be added by wrapping, bypassing or replacing what editable code passes into or constructs from them.

## 7. `httpserver/` (Go, optional)

| Feature | Enable with | Routes | Source |
| --- | --- | --- | --- |
| File server (Koodo's "Docker" data source) | `ENABLE_HTTP_SERVER=true`, `SERVER_USERNAME`, `SERVER_PASSWORD`/`_FILE`, `ALLOWED_ORIGINS` | `POST /upload`, `GET /download`, `DELETE /delete`, `GET /list` (Basic auth, `?dir=`) | `httpserver/main.go:524-540` ✅ |
| KOReader progress sync | `ENABLE_KOREADER_SERVER=true`, `ENABLE_KOREADER_REGISTRATION` | `/users/create`, `/users/auth`, `PUT /syncs/progress`, `GET /syncs/progress/{doc}`, `/healthcheck` | `httpserver/koreader.go:95-99` ✅ |
| OPDS catalog | `ENABLE_OPDS=true` (needs file server) | `/opds…` | `httpserver/opds.go`, `main.go:536` ✅ |

Docker: `Dockerfile` copies a **prebuilt** `build/` into Caddy (`/usr/share/caddy`) and the cross-compiled Go binary. Ports are 80 (web app), 8080 (file server) and 7200 (KOReader).

## 8. Runtime differences: desktop (Electron) vs web/mobile

`isElectron` (from `react-device-detect`) is the single switch; 48 files import it. Almost every storage and transport function has two branches.

| Concern | Electron (`yarn dev` / packaged) | Web (`yarn start` dev server / `yarn build` static) | Evidence ✅ |
| --- | --- | --- | --- |
| App URL / origin | dev `http://127.0.0.1:3000`; packaged `file://…/build/index.html` | whatever host serves `build/` (HashRouter, relative base) | `main.js:705-707`, `vite.config.mts` |
| Library tables | `better-sqlite3` files via `database-command` | `localforage` arrays, **or** sql.js `.db` files in a folder picked via File System Access (`isUseLocal === "yes"`) | `databaseService.ts:16-45` |
| Book files | `<data>/book/<key>.<ext>` (falls back to original `book.path`) | `localforage` item keyed by book key, or `book/` in the picked folder | `bookUtil.ts:50-89, 166-211` |
| Covers | `<data>/cover/<key>.<ext>` | base64 inside `books.cover`, or `cover/` in the picked folder | `coverUtil.ts:62-102, 216-257` |
| Settings and progress | `localStorage` (Chromium, per origin) | `localStorage` | 🔬 `ConfigService` |
| Secrets | `electron-store.encryptedToken` (XOR with machine id) | `localStorage.encryptedToken` (HS256-signed JWT, payload readable) | `tokenService.ts`, `main.js:1485-1510` |
| Opening a book | `open-book` (BrowserWindow) or `new-tab` (WebContentsView) | `window.open(…#/<format>/<key>)` new tab | `bookUtil.ts:338-379` |
| Cloud transport | `SyncUtil` in **main** (Node libs, reads/writes disk directly) | `SyncUtil` in **renderer** (fetch; Blobs/ArrayBuffers) | `main.js:485-504`, `syncService.ts` |
| CORS | bypassed: main injects `Access-Control-Allow-Origin: *` | enforced. WebDAV/S3 need server CORS or the Koodo browser extension (`needExtension`) | `main.js:2484-2513`, `driveList.tsx` |
| Data sources offered | entries whose `support` includes `"desktop"` | only `"browser"` ones (no iCloud, local folder, Dubox, Aliyun, Yandex, 115, pCloud, FTP, SFTP) | `driveList.tsx`, `syncSetting/component.tsx:152-164` |
| Backups | streaming zip in main (no full in-memory copy) | JSZip in memory → `file-saver` download | `backup.ts:24-96, 262-287` |
| Snapshots | one per app start in `<data>/snapshot/`, keeps 30 | none | `backup.ts:97-149`, `header/component.tsx:568-574` |
| Native extras | OCR, SAPI TTS, Discord RPC, biometric lock, tray, file associations, `koodo-reader://` deep links, auto-import folders, proxy | none | `main.js` |

### What breaks or changes in a **mobile** browser

| Issue | Why | Evidence |
| --- | --- | --- |
| No folder storage, so IndexedDB only | `LocalFileManager.isSupported()` = `"showDirectoryPicker" in window`; mobile browsers don't ship it ⚠️. The app falls back to `localforage` and warns "data … may be cleared by the system at any time" | `localFile.ts:70-72`, `common.ts:219-255`, `header/component.tsx:656-675` |
| Storage eviction / quota | IndexedDB is best-effort storage; iOS Safari is especially aggressive ⚠️. Whole books are stored as ArrayBuffers | `bookUtil.ts:85` |
| Not installable | No web manifest, no service worker anywhere in `index.html`/`public/` | `public/` listing ✅ |
| Heavy startup | `index.html` eagerly loads 7z, unrar, pdf.js, sql.js, tesseract, onnxruntime, pdf-lib, fabric… | `index.html` |
| Desktop-first layout | Fixed pixel offsets in the manager header (e.g. `width: "369px"`, `marginLeft: "430px"`) | `header/component.tsx:814, 820` |
| Reader opens a new tab | `window.open` per book. In a home-screen web app this may jump to the browser ⚠️ | `bookUtil.ts:374-378` |
| LAN dev server isn't a secure context | `http://192.168.x.x:3000` lacks `crypto.subtle` (TokenService falls back to `CommonTool.simpleEncrypt`) and File System Access; Google OAuth JS origins must be HTTPS except `localhost` ⚠️ | `tokenService.ts:51-54` |
| Touch | Some gesture support exists (`hammerjs`, `gesture()` pan up/down/left/right) | `src/utils/reader/mouseEvent.ts:482-495` |

### Options for reading synced books on a phone (detail in [GDRIVE_SYNC_DESIGN.md §2](GDRIVE_SYNC_DESIGN.md#2-phone-client-options))

| Option | Effort | Verdict |
| --- | --- | --- |
| **Hosted web build over HTTPS** (`yarn build` → **Vercel**, see GDRIVE_SYNC_DESIGN §2.1), with a browser Drive transport | Medium | **Chosen 2026-12-20**; same code and sync protocol |
| Same, plus PWA manifest/service worker + `navigator.storage.persist()` | +Small | Recommended follow-up |
| Capacitor/Cordova wrapper of `build/` | High | Only if mobile-browser limits hurt (needs a third storage branch) |
| KOReader (Android) + `httpserver` KOReader sync | Low-Med | Progress only (no notes/highlights); separate library |
| Official Koodo mobile app | n/a | Needs Koodo account/Pro and Koodo's OAuth client; can't see files our client creates under `drive.file` ⚠️ |

## 9. Commands

| Command | What it does (`package.json` scripts) ✅ |
| --- | --- |
| `yarn` | Install deps. `postinstall` runs `scripts/patch-nan.js` and `electron-builder install-app-deps`. Node ≥ 22.12 required. See "Installing on this machine" below |
| `yarn dev` | `concurrently`: Vite on :3000 (`BROWSER=none`), then `wait-on http://127.0.0.1:3000/` and `nodemon` restarting `electron .` on changes to `main.js` / `src/utils/plugins/main` |
| `yarn start` | Vite dev server only (web mode), bound to `0.0.0.0:3000`, so it's reachable from a phone on the LAN (but not a secure context) |
| `yarn build` | `vite build` → `build/` (relative base `./`, assets in `build/static`) |
| `yarn preview` | Serve `build/` locally |
| `yarn typecheck` | `tsc --noEmit` over `src` (`allowJs`, strict, `noImplicitAny: false`) |
| `yarn test` / `yarn test:watch` | Vitest, `src/**/*.test.ts`, node environment |
| `yarn test:e2e` | Builds, then Playwright |
| `yarn release` | `yarn build` then `electron-builder` (NSIS/zip/portable on Windows) |
| `yarn rebuild` | `electron-rebuild -f -w better-sqlite3` |
| `yarn analyze` | Bundle visualizer → `build/stats.html` |

> **Installing on this machine (Windows, Node 26, no Visual Studio), as done on 2026-12-22:**
> - Node 26 no longer bundles corepack, so run Yarn 1 as `npx --yes yarn@1.22.22 install`.
> - The install ends with a `better-sqlite3` node-gyp error (no Visual Studio). It's harmless: v13 ships a prebuilt N-API binary (`prebuilds/win32-x64.node`) that loads in Node and Electron 35 (verified).
> - Electron's postinstall unpacks only `dist/locales` on Node 26 and exits 0. Fix: extract the cached `%LOCALAPPDATA%\electron\Cache\…\electron-v35.7.5-win32-x64.zip` (checksum matched `checksums.json`) into `node_modules/electron/dist` with Windows `tar -xf`, then write `electron.exe` into `node_modules/electron/path.txt`. Then run `node scripts/patch-nan.js`.
> - Packaged-mode smoke run without the Vite server: `ELECTRON_IS_DEV=0 node_modules/electron/dist/electron.exe .` (loads `build/`, so run `vite build` first).

> **Packaging gotcha** ✅: `package.json › build.files` ships only `build/**`, `main.js`, `preload.js`, `chat-preload.js`, `src/utils/main/**/*.js`, `src/utils/plugins/main/**/*.js` and `src/assets/lib/kookit-extra.min.mjs`. **New main-process modules must live under `src/utils/main/`** (or be added to `build.files`), or the packaged app crashes on `require`.

## 10. Developer rules (English translation of `AGENTS.md`)

`AGENTS.md` (Chinese) is the authoritative rule set. `.github/instructions/*.md` and `.github/copilot-instructions.md` predate the Zustand migration (they still mention Redux `connect`/`stateType`). **Where they conflict, follow `AGENTS.md` and this section.**

### 10.1 Mandatory working method (all code-producing tasks)

`AGENTS.md` requires loading the `karpathy-guidelines` skill before touching code. The referenced files (`D:\Software\magpie\…\SKILL.md`, `~/.pi/agent/skills/…`) **don't exist on this machine**. Apply its four principles directly:

1. **Think before coding:** state assumptions explicitly; ask when something is ambiguous.
2. **Simplest solution:** no speculative design.
3. **Surgical changes:** touch only the lines that must change.
4. **Verifiable success criteria:** say how the change will be proven to work.

Exempt: pure Q&A, information lookups, plain commands (`ls`, `git status`).

### 10.2 Minified libraries (`src/assets/lib/`)

- Don't read or hand-edit them. Upstream rule: change the source repo, run `yarn build` (which writes the bundles back into this repo and into `koodo-reader-expo` / `koodo-reader-hmos`), byte-compare a HEAD build against the checked-in bundle first, and describe the source change in the commit.
- Generic behavior (parsing, MIME, SQL, sync utilities) belongs in the library. Caller-specific behavior that doesn't affect other platforms may live in `koodo-reader`.
- **In this fork** the source repos are unavailable (§6), so the bundles are frozen. Wrap, bypass or replace them from our own code.

### 10.3 IPC

- `window.electronAPI.invoke` is not a passthrough. A new channel needs **all of**: the `ipcMain.handle`/`ipcMain.on` in `main.js`, the entry in the right `preload.js` allowlist, and types in `src/react-app-env.d.ts` if needed.
- Read the top of `preload.js` before adding anything; don't trust summaries.
- Validate every IPC argument before any filesystem, database or shell operation.
- New window channels follow the pattern `new-tab` → `WebContentsView`, `open-book` → `BrowserWindow`.
- Key channels: `open-book` / `new-tab` / `exit-tab` (window lifecycle), `database-command` (all DB access), `cloud-upload` / `cloud-download` (sync), `before-reader-close` → `reader-close-ready` (two-phase reader close).

### 10.4 State, components, routing

- The only state source is `src/store/useAppStore.ts` with its 8 namespaces. Use **field-level selectors**, never whole-store subscription:
  ```ts
  const books = useAppStore((s) => s.manager.books);
  const handleFetchBooks = useAppStore((s) => s.handleFetchBooks);
  ```
  Outside components: `useAppStore.getState().handleXxx()`.
- Don't use `connect` / `mapStateToProps` / `src/store/actions` / `src/store/reducers`. Use the `AppState` type; don't add new CRA/Redux-era `stateType` imports.
- Container pattern: `index.tsx` contains only `export { default } from "./component";`. `component.tsx` is a function component using hooks (state, translation, routing). Local Props/State types go in `component.tsx`; cross-file shared types go in a sibling `types.ts`. No `withRouter` / `withTranslation` HOCs.
- Router v7 matches exactly by default, so routes with sub-paths need `/*`. Use `useNavigate` / `useLocation`.

### 10.5 General conventions

- **Never commit or push unless explicitly asked.** Show the diff and explanation; the user decides.
- **Search before writing:** reuse existing logic (event listeners, helpers, ref patterns). Example: if a throttled `window` `mousemove` listener exists, extend it instead of adding a second one.
- **No new util files** in `src/utils/` unless the feature needs at least 3 functions; otherwise put it in `src/utils/common.ts`.
- **Throttle high-frequency events** (`mousemove`, `scroll`, `resize`) with `throttle` from `src/utils/common.ts` (leading + trailing). Inside handlers, avoid resetting timers or calling `setState` on every event; compare against a ref first.
- **User-visible text** must use `useTranslation()` + `t("key")`; add new keys to `src/assets/locales/en.json`.
- **TypeScript:** avoid `any`.
- **CSS:** import component CSS explicitly in `component.tsx` or `index.tsx`; don't rely on side-effect imports elsewhere.
- **Database:** never touch SQLite from the renderer directly; go through `database-command` IPC.
- **Reader utils** (`src/utils/reader/`) affect iframe rendering, so manually regression-test after changes.
- **Logging:** never log tokens, passwords or full book paths at info level.
- **Tests:** Vitest unit tests live at `src/**/*.test.ts`; Playwright E2E is planned.

## 11. What this fork changed in the UI

The name, logo, app id (`xyz.960960.koodo`), data folder and `koodo-reader://` links are upstream's, so **don't install this build next to the official Koodo Reader**: they would replace each other and share data. Only `repository` and the publish target in `package.json` point to this fork.

**Updater removed:** upstream's update dialog downloads and runs the official Koodo installer. `UpdateInfo` is no longer mounted in `header/component.tsx`, and the related General setting is gone. The dialog's stylesheet is also used by the detail, OPDS and support dialogs, which now import it themselves. The `update-win-app` IPC handler is still in `main.js` but nothing calls it.

**About page, Koodo account and Pro removed (2026-12-24).** The rule in code: *Pro items render only when `isAuthed`*, and nothing in the UI can log in to Koodo any more.
- Not mounted: `aboutSetting`, `accountSetting`, `pages/login` (route removed). The files stay so upstream merges are easy.
- Header: account button, "Pro version" link and TEST badge removed. Without a data source, the sync button opens *Settings › Sync and backup*.
- Behind `isAuthed`: official AI translation/dictionary/assistant/voices (`useAppStore.handleFetchPlugins`), official OCR, full-text translation + word definitions (reader toolbar), multi-role speech, "Get metadata" and "Recognize title with AI" (edit dialog), "From cloud storage" import, and every upstream data source.
- Free alternatives still work: translation/dictionary/voice plugins, local dictionaries, system voices, system/Paddle OCR, and the user's own AI key (*AI service*).
- "Get debug logs" and "Open console" moved to *More settings*. The settings sidebar shows version, "Modified version" and a link to our source code.

**License (AGPL-3.0):** keep `LICENSE`, the notice at the top of `README.md`, the copyright line, and the credit + source link in the settings sidebar (§13 asks for a source offer to anyone who uses the web version).
