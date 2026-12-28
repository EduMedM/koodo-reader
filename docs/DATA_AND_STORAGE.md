# Local data model and storage layout

> Part of the fork docs ([index](README.md)). Evidence marks: ✅ source read · 🔬 runtime probe of public bundle exports · ⚠️ verify.

## 1. Inventory: what is stored where

| User data | Electron | Web (non-local, default) | Web with folder (`isUseLocal === "yes"`) | Tracked by sync records? |
| --- | --- | --- | --- | --- |
| Book files | `<data>/book/<bookKey>.<ext>` (or the original file at `books.path`) | IndexedDB (`localforage`) item, key = `<bookKey>` | `<folder>/book/<bookKey>.<ext>` | No (files are diffed by listing) |
| Pre-rendered cache | `<data>/book/cache-<bookKey>.zip` | localforage key `cache-<bookKey>` | `book/cache-<bookKey>.zip` | No |
| Covers | `<data>/cover/<bookKey>.<ext>` | base64 data-URL inside `books.cover` | `<folder>/cover/<bookKey>.<ext>` | No |
| Library metadata | SQLite `books` table | localforage key `books` (array) | `<folder>/config/books.db` (sql.js) | Yes: `database.sqlite.books.<key>` |
| Notes / highlights / annotations | SQLite `notes` | localforage `notes` | `config/notes.db` | Yes |
| Bookmarks | SQLite `bookmarks` | localforage `bookmarks` | `config/bookmarks.db` | Yes |
| Dictionary lookups | SQLite `words` | localforage `words` | `config/words.db` | Yes |
| Plugins (TTS/dict/AI) | SQLite `plugins` | localforage `plugins` | `config/plugins.db` | Yes |
| **Reading position** | `localStorage.recordLocation` | same | same | Yes: `config.objectConfig.recordLocation.<bookKey>` |
| Reading time | `localStorage.readingTime` | same | same | Yes |
| Shelves | `localStorage.shelfList` (+ `sortedShelfList`) | same | same | Yes: `config.mapConfig.shelfList.<shelf>` |
| Collections | `localStorage.bookCollection` | same | same | Yes |
| Recent / favorite / trash / note tags / theme colors | `localStorage` list configs | same | same | Yes: `config.listConfig.general.<name>` |
| App and reader settings | `localStorage.readerConfig` (JSON map) | same | same | Yes: `config.readerConfig.<platform>.<key>` 🔬 |
| Window geometry, proxy, token blob | `electron-store` (main process) | n/a | n/a | No |
| Secrets (Koodo + data-source tokens) | `electron-store.encryptedToken` | `localStorage.encryptedToken` | same | No |

`<data>` = storage location. The default is `<userData>/uploads/data` (`main.js:85`, served by `storage-location` at `main.js:2422-2424`). The user can override it, and the override is kept in `localStorage.storageLocation` (`getStorageLocation`, `src/utils/common.ts:650-658`). ✅

## 2. SQLite tables (exact DDL) 🔬

Source: `SqlStatement.sqlStatement.createTableStatement[db]`. The DDL is identical in both bundles; each table has a `temp-<db>` twin used for downloaded cloud copies. `CommonTool.databaseList = ["books","notes","bookmarks","plugins","words"]`. Each table is a **separate file** `<data>/config/<db>.db` (`main.js:463-484`), opened with `journal_mode = WAL`. Migrations run on first open and errors are swallowed.

```sql
CREATE TABLE IF NOT EXISTS "books" (
  "key" text PRIMARY KEY, "name" text, "author" text, "description" text, "md5" text,
  "cover" text, "format" text, "publisher" text, "size" integer, "page" integer,
  "path" text, "charset" text, "published" text, "modified" text, "identifier" text,
  "language" text, "subject" text, "rights" text, "isbn" text, "layout" text);

CREATE TABLE IF NOT EXISTS "notes" (
  "key" text PRIMARY KEY, "bookKey" text, "date" object, "chapter" text,
  "chapterIndex" integer, "text" text, "cfi" text, "range" text, "notes" text,
  "percentage" text, "color" integer, "tag" array, "type" text DEFAULT 'text');

CREATE TABLE IF NOT EXISTS "bookmarks" (
  "key" text PRIMARY KEY, "bookKey" text, "cfi" text, "label" text,
  "percentage" text, "chapter" text);

CREATE TABLE IF NOT EXISTS "words" (
  "key" text PRIMARY KEY, "bookKey" text, "date" object, "word" text,
  "sentence" text, "chapter" text);

CREATE TABLE IF NOT EXISTS "plugins" (
  "key" text PRIMARY KEY, "type" text, "displayName" text, "icon" text, "version" text,
  "config" object, "autoValue" string, "langList" text, "voiceList" text,
  "scriptSHA256" text, "script" text);
```

Migrations (`migrateStatement`) 🔬: `notes` gains `type`; `books` gains `published, modified, identifier, language, subject, rights, isbn, layout`; `words` gains `sentence`.

Statement keys available to `database-command` 🔬: `createTableStatement, migrateStatement, getAllStatement, getPagedStatement, getCountStatement, saveStatement, deleteAllStatement, updateStatement, deleteStatement, dropStatement, getStatement, getByBookKeyStatement, getByBookKeysStatement, getKeysStatement, getWithSortAndPageStatement, getByKeysStatement, deleteByBookKeyStatement`. `saveStatement` is `INSERT OR REPLACE … VALUES (@key, …)`, and `updateStatement` is `UPDATE … WHERE key = @key`.

### Models ↔ tables (`src/models/`) ✅

| Model | Table | Key generation | Notes |
| --- | --- | --- | --- |
| `Book` (20 fields, `Book.ts`) | `books` | Inside `BookHelper.generateBook` (kookit.min.js, opaque) | `md5` = content hash used for duplicate detection (`importLocal/component.tsx:239, 450`). `cover` is blanked in sql.js exports (`sqlUtil.ts:57-59`). `path` = original file path (Electron) |
| `Note` (`Note.ts`) | `notes` | `new Date().getTime() + ""` | `notes === ""` → highlight; `notes === "annotation"` → annotation; otherwise a note (`configUtil.ts:265-285`). `cfi` may be a JSON-encoded location. `type ∈ text/markdown/html`. `date = {year,month,day}`, `tag: string[]` |
| `Bookmark` (`Bookmark.ts`) | `bookmarks` | ms timestamp | |
| `DictHistory` (`DictHistory.ts`) | `words` | ms timestamp | |
| `Plugin` (`Plugin.ts`) | `plugins` | caller-provided | `script` + `scriptSHA256` for custom voice plugins |
| `BookLocation` (`BookLocation.ts`) | none, it's the shape of `recordLocation[bookKey]` | — | `{bookKey,text,chapterTitle,chapterDocIndex,chapterHref,count,percentage,cfi,page}`; the actual object comes from `rendition.getPosition()` |
| `Collection` (`Collection.ts`) | none, lives in `bookCollection` config | — | `{key,name,books[]}` (managed by bundle `CollectionUtil`) |
| `HtmlBook` | runtime only | — | parsed chapters + rendition |

> ⚠️ Note, bookmark and word keys are client millisecond timestamps. Collisions across devices are unlikely but possible. Non-standard column types (`object`, `array`) hold JSON, converted by `SqlStatement.jsonToSqlite` / `sqliteToJson` on every `database-command` save/update and read (`main.js:1699-1713`).

## 3. `ConfigService` (`localStorage`) namespaces

`ConfigService` is a bundle class with static methods: `get/setReaderConfig`, `*ListConfig`, `*ObjectConfig`, `*MapConfig`, `*SyncRecord`, plus `getItem/setItem/removeItem` for raw keys. **Every setter also stamps a sync record.** Probe output 🔬:

| Call | `localStorage` effect |
| --- | --- |
| `setReaderConfig("theme","dark")` | `readerConfig = {"theme":"dark"}`; `syncRecord["config.readerConfig.browser.theme"] = {operation:"update", time}` (`browser` was the platform segment in the probe's non-Electron runtime) |
| `setObjectConfig("B1", {…}, "recordLocation")` | `recordLocation = {"B1": {…}}`; `syncRecord["config.objectConfig.recordLocation.B1"]` |
| `setObjectConfig("B1", 1234, "readingTime")` | `readingTime = {"B1": 1234}`; `syncRecord["config.objectConfig.readingTime.B1"]` |
| `setListConfig("B1","recentBooks")` | `recentBooks = ["B1"]`; `syncRecord["config.listConfig.general.recentBooks"]` (**whole list is one record**) |
| `setMapConfig("Shelf A","B1","shelfList")` | `shelfList = {"Shelf A":["B1"]}`; `syncRecord["config.mapConfig.shelfList.Shelf A"]` |
| `setItem("defaultSyncOption","google")` | raw key, **no** sync record |

**Sync record format:** key = `<type>.<catergory>.<name>.<key>` (note the upstream typo `catergory`), value = `{operation: "save"|"update"|"delete", time: <epoch ms>}`. `DatabaseService` writes `database.sqlite.<table>.<rowKey>` on every save/update/delete (`databaseService.ts:46-445`). `generateSyncRecord()` rebuilds the whole map from current data (`src/utils/common.ts:1067-1168`) ✅.

| Key | Shape | Content |
| --- | --- | --- |
| `readerConfig` | `{[k]: string}` | All settings read via `getReaderConfig` (theme, `isDisableAutoSync`, `scheduledSyncInterval`, `isEnableKoodoSync`, `autoOffline`, `isKeepLocal`, `isOpenInMain`, …) |
| `recordLocation` | `{[bookKey]: position}` | Reading position, written by `handleLocation` (`src/utils/reader/mouseEvent.ts:497-500`), `readerBottomToolbar/component.tsx:41,47`, `cardList/component.tsx:176` |
| `readingTime` | `{[bookKey]: number}` | Reading time (unit not verified ⚠️) |
| `pdfCrop` | `{[bookKey]: …}` | PDF crop settings |
| `bookCollection` | `{[collectionKey]: Collection}` | Collections |
| `shelfList` / `sortedShelfList` | `{[shelf]: bookKey[]}` / `string[]` | Shelves and their order |
| `recentBooks`, `favoriteBooks`, `deletedBooks` (trash), `noteTags`, `themeColors` | `string[]` | Lists |
| `thirdpartyToken` | `{[name]: object}` | e.g. `koReaderSyncConfig` (server URL, username, **password hash**), `markdownSyncConfig` (`dataSetting/component.tsx:208-281`, `bookUtil.ts:339-347`) |
| `aiModelConfig` | object | AI provider config (may contain API keys ⚠️) |
| `syncRecord` | `{[recordKey]: {operation,time}}` | Local sync state |
| `cloudSyncTime` | `{[service]: {time, conflictMode}}` | Written by `SyncHelper.startSync` 🔬 |
| `dataSourceList` | `string[]` | Bound data sources |
| raw items | string | `defaultSyncOption`, `storageLocation`, `isUseLocal`, `serverRegion`, `fingerPrint` (web), `encryptedToken` (web), `isUpgradedStorage`, `isUpgradedConfig`, `isFinshReading`, … |

`CommonTool.configList` 🔬 is the set uploaded to the cloud as `config/config.json` by `ConfigUtil.uploadConfig("config")` (`configUtil.ts:70-117`): `themeColors, readingTime, appVersion, cloudSyncTime, lastSyncTime, recentBooks, koreaderBooks, recentAdd, deletedBooks, favoriteBooks, bookCollection, shelfList, txtParsers, aiModelConfig, readingStats, noteTags, recordLocation, thirdpartyToken, sortedShelfList, kindleDeviceList, opdsCatalogs, opdsCatalogList` (`thirdpartyToken` is listed twice). **This includes `aiModelConfig` and `thirdpartyToken`, so secrets can leave the device in plaintext.** `readerConfig` isn't in the list.

> ⚠️ Origin scoping: `localStorage` belongs to the page origin. Electron dev (`http://127.0.0.1:3000`) and packaged (`file://`) builds use **different** `localStorage`, so dev and installed builds have separate progress and settings.

## 4. `electron-store` (main process) ✅

Default file `<userData>/config.json` ⚠️ (electron-store default name). Keys used in `main.js`: `fingerPrint, encryptedToken, proxyConfig, appSkin, appVersion, appPlatform, url, isMergeWord, isPreventSleep, isAlwaysOnTop, isAutoMaximizeWin, isMinimizeToTray, isUseSystemTitleBar, mainWin{Width,Height,X,Y,DisplayScale}, window{Width,Height,X,Y,DisplayScale}`. `clear-all-data` wipes the store (`main.js:2193-2204`).

## 5. Secrets (`TokenService`, `src/utils/storage/tokenService.ts`) ✅

All tokens are held in **one JSON map** that is saved and loaded as a whole (`saveAllToken`/`getAllToken` `:8-29`, `setToken`/`getToken`/`deleteToken` `:31-46`).

| Map key | Meaning |
| --- | --- |
| `is_authed` | `"yes"` after a Koodo account login: **the gate for all cloud features** |
| `access_token`, `refresh_token` | Koodo account tokens (`src/utils/request/user.ts:87-89`) |
| `<service>_token` | Data-source credentials **encrypted by Koodo's server** (`encrypted_token`, `src/utils/request/thirdparty.ts:87-111`) |

| Runtime | At rest |
| --- | --- |
| Electron | `encrypt-data` XORs the JSON with the device fingerprint (`get-mac` → `node-machine-id`), base64-encodes it, and stores it in `electron-store.encryptedToken` (`main.js:599-618, 1485-1510`). This is obfuscation, not real encryption. `decrypt-data` has a legacy `safeStorage` migration branch |
| Web | `generateJWT(payload, SHA-256(fingerprint))` → `localStorage.encryptedToken` (`tokenService.ts:47-60, 112-144`). HS256 **signs** but doesn't encrypt, so the payload is readable base64url |

## 6. On-disk layout (Electron)

```
<userData>/                         app.getPath("userData")  (main.js:82)
│                                   = %APPDATA%\koodo-reader, from `package.json › name`. Dev and
│                                   installed builds share it (installer.nsh removes the same path on uninstall)
├── config.json                     electron-store (§4) ⚠️ default filename
├── logs/debug.log                  electron-log, 1 MB cap (main.js:352-354) ⚠️ default location
├── Local Storage/leveldb/          Chromium localStorage → ConfigService data (§3) ⚠️ Chromium default
├── IndexedDB/                      legacy localforage data (pre-"upgradeStorage" versions)
└── uploads/                        dirPath (main.js:83)
    ├── tts/  comic/  ocr/  trans/  caches (main.js:87-94; cleared by clear-tts / clear-temp-cache)
    └── data/                       DEFAULT storage location (dataPath, main.js:85)
        ├── book/                   <bookKey>.<ext>, cache-<bookKey>.zip
        ├── cover/                  <bookKey>.<ext>   (listing cached in CoverUtil, coverUtil.ts:45-61)
        ├── config/                 books.db notes.db bookmarks.db words.db plugins.db (+ -wal/-shm while open)
        │                           config.json, sync.json (written before backup/upload)
        │                           temp-<db>.db, temp-<name>.json (cloud copies during sync), test.txt (connection test)
        ├── backup/data.zip         staging file for cloud backup/restore (backup.ts:43-45, restore.ts:278-279)
        ├── snapshot/<epochMs>.zip  config-only snapshot at each app start, newest 30 kept (backup.ts:97-149)
        ├── dict/  background/  font/   custom assets (font/ is restored but not in the Electron backup dir list, backup.ts:216)
        └── temp/                   import temp files
```

- **Change location** (`dataSetting/component.tsx:480-499` → `changePath`, `src/utils/file/common.ts:26-52`): closes all DBs, copies the old folder to the new (empty) one, empties the old one, and stores `storageLocation`.
- **Switch library** (`changeLibrary`, `common.ts:53-67`): points at an existing folder that contains `config/`.
- **`close-database`** (`main.js:1715-1733`) runs `wal_checkpoint(TRUNCATE)` and switches to `journal_mode = DELETE`, so the `.db` file is self-contained (required before upload/backup; the comment there mentions Expo app compatibility).

## 7. Web storage layout

| Store | Contents |
| --- | --- |
| `localStorage` | Everything in §3, plus `encryptedToken`, `fingerPrint` |
| IndexedDB via `localforage` (default DB/store names ⚠️) | keys `books`, `notes`, `bookmarks`, `words`, `plugins` → arrays of records; `<bookKey>` / `cache-<bookKey>` → `ArrayBuffer`. Covers live inside `books[].cover` as base64 (`coverUtil.ts:421-431`) |
| IndexedDB `KoodoFileSystemDB` / store `handles` | Persisted `FileSystemDirectoryHandle` for folder mode (`localFile.ts:236-281`) |
| Picked folder (`isUseLocal === "yes"`, Chromium desktop only) | `book/`, `cover/`, `config/<db>.db` (sql.js images): the same layout as Electron's `<data>` |

Web `DatabaseService` writes are **read-modify-write of the whole table** (`databaseService.ts:140-163`). Comments there document a fixed bug class: re-stamping every row's sync record on single-row writes resurrected deleted books across devices. Any new sync code must not re-stamp unrelated records.

## 8. Access paths

| Path | Payload / behavior | Where |
| --- | --- | --- |
| `database-command` (invoke) | `{statement, statementType: "string"\|"function", executeType: "all"\|"get"\|"run", dbName, data?, storagePath}`. `save*`/`update*` data passes through `jsonToSqlite`; results through `sqliteToJson` | `main.js:1685-1714` ✅ |
| `custom-database-command` (invoke) | **Raw SQL** from the renderer: `{query, data[], dbName, storagePath, executeType}` (used for searches and sorted key lists) | `main.js:1671-1684`; callers in `configUtil.ts`, `bookUtil.ts` ✅ |
| `close-database` (invoke) | Checkpoint + close (must be called before copying, uploading or backing up a `.db`) | `main.js:1715` ✅ |
| `file-command` / `file-command-sync` | fs facade (§5 of ARCHITECTURE). Reader windows are confined to allowed roots | `fs-util.js:122-347` ✅ |
| sql.js (renderer) | `SqlUtil.dbBufferToJson(buffer, db)` / `JsonToDbBuffer(records, db)` convert between `.db` images and records (WASM from `build/lib/sqljs-wasm` or `./lib/sqljs-wasm`) | `src/utils/file/sqlUtil.ts` ✅ |

### Book import → storage (happy path) ✅

`importLocal` computes the MD5 and rejects duplicates (`getBookByMd5`), builds the record with `BookHelper.generateBook(...)` (bundle), then calls `BookUtil.addBook(key, ext, buffer, sourcePath)`. That **copies the file** to `<data>/book/` and calls `uploadBook` (cloud, only if `is_authed`) (`bookUtil.ts:37-89, 490-537`). `CoverUtil.addCover(book)` writes `cover/<key>.<ext>`, `uploadCover`, and blanks `book.cover` (`coverUtil.ts:216-257`). Finally `DatabaseService.saveRecord(book, "books")` stamps the sync record.

## 9. Backups, snapshots, restore ✅

| Feature | Format | Code |
| --- | --- | --- |
| Backup (Electron) | zip with `book/ cover/ dict/ background/ snapshot/` + `config/{config.json,sync.json,<db>.db}`, streamed by main via yazl to `<target>/<name>.zip` (`.tmp` + rename) | `backup.ts:182-261`, `backup-util.js:8-155` |
| Backup (web) | JSZip with `config/<db>.db` (sql.js), `config.json`, `sync.json`, `book/`, `cover/`, `background/`, `font/` | `backup.ts:262-415` |
| Cloud backup | Same zip named `data.zip`, uploaded with `type: "backup"` → remote `backup/data.zip` | `backup.ts:63-81` |
| Snapshot | Config-only zip (`config/<db>.db`, `config/config.json`) per startup; keep 30 | `backup.ts:97-149` |
| Restore (Electron) | Main streams `book/ cover/ dict/ background/ font/ snapshot/` to disk and returns the `config/*` buffers. The renderer applies `config.json` (string values only, skipping `BACKUP_SKIP_CONFIG_KEYS = ["allowScriptBooks"]`), stores `sync.json` as `syncRecord`, and `saveAllRecords` each `.db` | `restore.ts:344-441`, `backup-util.js:161-364`, `configUtil.ts:20` |
| Restore (web) | Same with JSZip; `.db` rows are **merged** into local (backup wins per key) | `restore.ts:62-68, 87-238` |
| After any restore | `generateSyncRecord()` re-stamps everything as fresh `save`/`update` | `restore.ts:246, 260, 284` |

## Appendix: how the 🔬 probes were done

We never read the bundles. We imported them in Node and called their **public exports**:

1. A Node module-loader hook resolves the bundles' npm imports (`axios`, `webdav`, `@aws-sdk/client-s3`, `megajs`, `electron-store`, …) to stub modules that export Proxies. Only the import statements were scanned, to learn which names to export.
2. `globalThis.window` and an in-memory `localStorage` are defined.
3. The bundle is imported (`kookit-extra.min.mjs` directly; the browser bundle was copied to a `.mjs` file first). The probe printed `Object.keys(module)`, `SqlStatement.sqlStatement.*`, `CommonTool.databaseList/configList`, and `KookitConfig.ThirdpartyConfig/DriveAuthRequest`. It also called `ConfigService` setters and dumped `localStorage`, called `new SyncUtil("folder", {drivePath, storagePath})` upload/list/download against temp dirs, and ran `SyncHelper.compareAll/startSync/runTasksWithLimit` with recording fakes.

Re-run the probes after any bundle update. The scripts were kept outside the repo (scratchpad), so recreate them from this description when needed.
