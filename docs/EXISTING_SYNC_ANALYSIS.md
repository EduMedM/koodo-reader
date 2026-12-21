# Existing cloud sync, backup and Google Drive plumbing

> Part of the fork docs ([index](README.md)). Evidence marks: ✅ source read · 🔬 runtime probe of public bundle exports · ⚠️ verify.

## 1. Summary

- Upstream ships **18 data sources** (`src/constants/driveList.tsx`), Google Drive (`value: "google"`) among them. **Every entry has `isPro: true`.**
- Using any of them requires a **Koodo account login** (`TokenService` `is_authed === "yes"`). It also requires a **round trip to Koodo's API** for OAuth code exchange, access-token refresh, and encrypting/decrypting the stored credential. Even "Local folder" credentials are encrypted by Koodo's server.
- Merge logic (`SyncHelper`) and transports (`SyncUtil`) are **inside the closed bundles**. Everything that constructs them, feeds them credentials, moves bytes for them, or decides *when* to sync is **editable** TypeScript/JS.
- The existing Google integration uses **Koodo's OAuth client ID**, scope `drive.file`, and redirect URI `https://web.koodoreader.com/` 🔬. A fork can't reuse it without Koodo's server and secret.

## 2. Component map: bundle vs editable

| Piece | Lives in | Editable? | Role |
| --- | --- | --- | --- |
| `SyncHelper.compareAll / startSync / runTasksWithLimit / syncBook / syncCover / syncConfig / CompareDatabase / CompareConfig` | `kookit-extra-browser.min.js` | ❌ | Diff local vs cloud sync records, pull rows/config, return upload tasks 🔬 |
| `SyncUtil` (per service): `uploadFile, downloadFile, deleteFile, listFiles, listFileInfos, isExist, downloadAllFiles, getAuthUrl, getStats, clearQueue, resetCounters, getDownloadedSize` | both kookit-extra bundles | ❌ | Transport for one data source 🔬 |
| `ThirdpartyRequest`: `encryptToken, decryptToken, authThirdToken, refreshThirdToken, getSyncDataByType, getSyncToken, updateSyncData` | bundles → `api.koodoreader.com` | ❌ | Koodo token server + "Koodo Sync" storage 🔬 |
| `ConfigService`, `SqlStatement`, `CommonTool`, `KookitConfig` | bundles | ❌ | Config storage + sync stamping, SQL, constants 🔬 |
| `main.js` `getSyncUtil` / `getPickerUtil` / `cloud-*` handlers | `main.js:485-509, 1263-1339` | ✅ | **Constructs** `SyncUtil` (Electron) |
| `SyncService.getSyncUtil / getPickerUtil` | `src/utils/storage/syncService.ts` | ✅ | **Constructs** `SyncUtil` (browser) |
| `getCloudConfig` / `getCloudToken` / `prepareThirdConfig` / `isTokenExpired` | `src/utils/file/common.ts:284-312`, `src/utils/common.ts:2059-2182` | ✅ | **Credential resolution** (calls the Koodo server) |
| `onSyncCallback`, `encryptToken`, `decryptToken`, `authThirdToken`, `refreshThirdToken` | `src/utils/request/thirdparty.ts` | ✅ | Wrappers around `ThirdpartyRequest` |
| `ConfigUtil` (`downloadConfig, uploadConfig, getCloudConfig, getCloudDatabase, uploadDatabase`) | `src/utils/file/configUtil.ts` | ✅ | Moves `sync.json`, `config.json`, `<db>.db` for `SyncHelper` |
| `BookUtil`, `CoverUtil` (`upload*/download*/delete*/getCloud*List/getLocal*List/isBookExistInCloud`) | `src/utils/file/bookUtil.ts`, `coverUtil.ts` | ✅ | Moves book/cover files |
| Orchestration: triggers, `handleCloudSync`, `beforeSync`, `handleSync`, `handleSuccess` | `src/containers/header/component.tsx` | ✅ | **When** sync runs and what wraps it |
| UI: add/remove data source, default source, toggles, backup/restore | `src/containers/settings/syncSetting/component.tsx` | ✅ | |
| Data-source catalog + input forms | `src/constants/driveList.tsx` | ✅ | |
| Google Picker import | `src/utils/file/googlePicker.ts`, `src/components/dialogs/importDialog/component.tsx:312-395` | ✅ | One-off import from Drive, not sync |

Dependency injection is the key seam. The bundle receives our objects as arguments ✅ (`header/component.tsx:358-364, 510-522`):

```ts
SyncHelper.compareAll(localSyncRecords, cloudSyncRecords, ConfigService, TokenService, ConfigUtil)
SyncHelper.startSync(compareResult, ConfigService, DatabaseService, ConfigUtil, BookUtil, CoverUtil) // → tasks[]
SyncHelper.runTasksWithLimit(tasks, 99, ConfigService.getItem("defaultSyncOption"))
```

## 3. IPC channels used by cloud features ✅

All are `ipcMain.handle`, allowlisted in `preload.js:13-24, 31-33`. The config object is `{...tokenConfig, service, fileName?, type?, storagePath, isTemp?, isUseCache?}`. The **renderer sends the decrypted provider credentials to main on every call**.

| Channel | Main handler (`main.js`) | Calls on `SyncUtil` (main signature) |
| --- | --- | --- |
| `cloud-upload` | `:1263-1271` | `uploadFile(fileName, fileName, type)`: reads `<storagePath>/<type>/<fileName>` 🔬 |
| `cloud-download` | `:1273-1281` | `downloadFile(fileName, (isTemp ? "temp-" : "") + fileName, type)`: writes `<storagePath>/<type>/<local>` 🔬 |
| `cloud-delete` | `:1310-1319` | `deleteFile(fileName, type)`, errors swallowed → `false` |
| `cloud-list` | `:1321-1325` | `listFiles(type)` → `string[]` of names 🔬 |
| `cloud-exist` | `:1331-1335` | `isExist(fileName, type)` → matching file name (prefix match) or falsy 🔬 |
| `cloud-progress` | `:1282-1286` | `getDownloadedSize()` (download progress toast) |
| `cloud-reset` / `cloud-stats` | `:1300-1309` | `resetCounters()` / `getStats()` → `{total, completed, pending, running, hasFailedTasks}` 🔬 |
| `cloud-close` | `:1336-1339` | `removeSyncUtil`: `clearQueue()` + drop from cache |
| `picker-list` / `picker-download` / `picker-progress` | `:1287-1299, 1326-1330` | `listFileInfos(path)` / `remote.downloadFile(src, dest)` / `getDownloadedSize()` on a separate cache with `baseFolder: ""` |
| `encrypt-data` / `decrypt-data` | `:1485-1510` | Token blob persistence (not transport) |
| `check-cloud-url` | `:1511-1514` | Connectivity diagnosis for Koodo's cloud URL |

`type` values seen: `config`, `book`, `cover`, `backup`. Events: `oauth-callback` and `picker-finished` come from deep links (`main.js:2608-2614`).

## 4. Data-source registration and credentials

### 4.1 OAuth providers (Google, OneDrive, Dropbox, …): add flow ✅🔬

```
Settings › Sync › Add data source › "Google Drive (Pro)"
  syncSetting.handleAddDataSource("google")                         syncSetting/component.tsx:147
    ├─ !isAuthed → toast "Please upgrade to Pro…" → Account tab      :165-170   ◄── GATE
    └─ openInBrowser(new SyncUtil("google",{}).getAuthUrl(callbackUrl))  :257-281
         🔬 https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https://web.koodoreader.com/
             &prompt=consent&response_type=code&access_type=offline
             &client_id=1051055003225-…apps.googleusercontent.com   (Koodo's client)
             &scope=https://www.googleapis.com/auth/drive.file     ("google_exp" → …/auth/drive)
Google consent → https://web.koodoreader.com/?code=…  (Koodo-hosted web app)
  pages/redirect AuthFlow shows "Authorisation successful · Copy token"   redirect/component.tsx:20-128
  (if `state` carries a deeplink, it redirects to koodo-reader://…?code=…)
User pastes the code into the textarea → "Bind"
  handleConfirmDrive → onSyncCallback("google", code)               :538-571 → thirdparty.ts:26
    authThirdToken(provider, code, redirectUri) ──► Koodo API (holds the client secret)  → {refresh_token}
    encryptToken("google", {refresh_token, region, auth_date, service, version:1}) ──► Koodo API → encrypted_token
    TokenService.setToken("google_token", encrypted_token);  ConfigService.setListConfig("google","dataSourceList")
  if isAuthed && no defaultSyncOption → setItem("defaultSyncOption","google")   :581-590
```

### 4.2 Credential resolution on every cloud operation ✅

```
ConfigUtil / BookUtil / CoverUtil op
  getCloudConfig(service)                                   file/common.ts:284  (serialized per service)
    getCloudToken(service)                                  :297
      configCache[service] || decryptToken(service) ──► Koodo API thirdpartyRequest.decryptToken
        → {refresh_token, access_token?, expires_at?, …}    (non-200 → null → config {})
    prepareThirdConfig(service, config)                     utils/common.ts:2059
      OAuth services (adrive, boxnet, dropbox, dubox, google, google_exp, microsoft, microsoft_exp, yandex, yiyiwu):
        if access_token valid > 15 min → use it
        else refreshThirdToken ──► Koodo API → access_token
             encryptToken(new config) ──► Koodo API; if Koodo Sync on → updateUserConfig ──► Koodo API
             failure → clear token, remove data source, reloadManager()        :2086-2112
  Electron: invoke("cloud-*", {...config, service, …}) → main getSyncUtil(config) → new SyncUtil(service, config)
  Web:      SyncService.getSyncUtil() → new SyncUtil(service, config)  (rebuilt when isTokenExpired)
```

Non-OAuth sources (WebDAV, S3, FTP, SFTP, MEGA, Docker, Local folder, iCloud) skip refresh. **They still go through `encryptToken`/`decryptToken` on Koodo's server** (`syncSetting/component.tsx:216-225, 559-567`).

## 5. The sync cycle

### 5.1 Triggers ✅

| Trigger | Where | Condition |
| --- | --- | --- |
| Koodo login completes (`isAuthed` false→true) | `header/component.tsx:726-769` | `isDisableAutoSync !== "yes"` and `defaultSyncOption` set |
| Reader window closes (Electron) | `main.js:1197-1199` sends `reading-finished` → `header:608-610` → `handleFinishReading` `:228-240` | same, plus not already syncing |
| Tab becomes visible (web) | `header:680-690` | `readerConfig.isFinishWebReading === "yes"` |
| Scheduled interval | `startScheduledSync` `header:132-165` | `scheduledSyncInterval > 0` minutes (setting only rendered when authed) |
| Sync button | `header:889-937` | `isAuthed`, otherwise Pro prompt (or KOReader-only sync if enabled) |
| Login with server-side default source | `pages/login/component.tsx:114-118` via `handleAutoCloudSync` (`utils/common.ts:1733-1777`) | Koodo returned `default_sync_option` + token |

### 5.2 `handleCloudSync` (`header/component.tsx:371-420`) ✅

```
isSyncingRef guard
showTaskProgress()           utils/common.ts:1558   needs defaultSyncOption; cloud-reset; polls cloud-stats each 1 s for the toast
beforeSync(userInfo)         header:288-353
  · defaultSyncOption exists
  · Koodo Sync on → cloud default source must equal local
  · getCloudConfig(...) must be non-empty                    ("Cannot get sync config")
  · checkMissingBook()  (Electron: copy books back from book.path)   utils/common.ts:1297
  · checkBrokenDatabase(): records say books exist but table empty → abort   utils/common.ts:1342
getCompareResult()           header:355-365
  local = ConfigService.getAllSyncRecord()
  cloud = ConfigUtil.getCloudConfig("sync")   → download config/sync.json (temp + atomic rename) or Koodo Sync API
  SyncHelper.compareAll(local, cloud, ConfigService, TokenService, ConfigUtil)
handleSync(compareResult)    header:508-558
  tasks = SyncHelper.startSync(compareResult, ConfigService, DatabaseService, ConfigUtil, BookUtil, CoverUtil)
  SyncHelper.runTasksWithLimit(tasks, 99, defaultSyncOption)
  getTaskStats().hasFailedTasks → error toast, stop
  handleSuccess()            header:422-506  refetch books/notes/bookmarks; Koodo Sync push; first-sync "Enable Koodo Sync" upsell
handleKOReaderSync()         header:251-286  (always attempted afterwards if enabled)
```

### 5.3 Wire protocol and remote layout 🔬

Probed with the main bundle's `SyncUtil("folder", {drivePath, storagePath})`. Each `type` is a subfolder of the data source's base folder, mirroring the local `<data>` folders:

```
<remote base>/              ("folder": the chosen path; cloud services use a base folder. UI text refers to "KoodoReader/config")
├── config/
│   ├── sync.json           all sync records {recordKey: {operation, time}}
│   ├── config.json         CommonTool.configList values (see DATA_AND_STORAGE §3)
│   └── books.db notes.db bookmarks.db words.db plugins.db     whole-table SQLite images
├── book/   <bookKey>.<ext>   (cache-<bookKey>.zip may be downloaded as fallback; never uploaded by sync, bookUtil.ts:491-493)
├── cover/  <bookKey>.<ext>
└── backup/ data.zip        (manual "Backup library" to cloud)
```

### 5.4 Merge semantics (observed, not exhaustive) 🔬

One scenario was run through `compareAll` → `startSync` → `runTasksWithLimit` with recording fakes:

| Case | Example | Result |
| --- | --- | --- |
| Key only in cloud | `notes.N2`, `books.B2` | `save` → row pulled from cloud `<db>.db` and `DatabaseService.saveRecord(...)` |
| Key only in local | `notes.N3`, `books.B1` | `upload` |
| Both, cloud newer | `objectConfig.recordLocation.B1` (cloud 5000 > local 1000) | `update` → value pulled from cloud `config.json` |
| Both, local newer | `notes.N1` (local 2000 > cloud 1000) | no explicit action; the local row rides along in the next whole-table upload |
| Conflict (local update vs cloud delete) | not exercised | Per UI text, cloud wins unless `isKeepLocal === "yes"` (`settingList.tsx` `syncSettingList`) |

Shape of `compareResult`: per table `{save, update, delete, conflict, upload}`; `readerConfig`/`listConfig` `{update, upload}`; `objectConfig`/`mapConfig` `{update, delete, conflict, save, upload}`.

`startSync` side effects: it downloads each table's cloud `<db>.db` (`ConfigUtil.getCloudDatabase`), saves pulled rows, applies `config.json` (`ConfigUtil.getCloudConfig("config")`), **merges cloud sync records into the local `syncRecord`**, and writes `cloudSyncTime[service] = {time, conflictMode:"cloud"}`. The returned tasks (5 in the probe) were `uploadDatabase("books")`, `uploadDatabase("notes")`, `uploadConfig("config")`, `uploadConfig("sync")`, `uploadBook("B1","epub")`. So only changed tables are uploaded, plus config and sync records, plus local book files missing from the cloud listing. **Cloud-only book files are not downloaded** (on demand only).

Consequences:
- Granularity is the **row** for tables, the **entry** for object/map configs, and the **whole list** for list configs (`recentBooks`, `favoriteBooks`, `deletedBooks`, `noteTags`, `themeColors`).
- All times are device clocks (`Date.now()`), so clock skew affects last-writer-wins.
- Two devices syncing at once can overwrite each other's `<db>.db` / `sync.json`. Sync records persist locally, so the next sync re-uploads missing keys, which makes the protocol largely self-healing for additions. Concurrent edits to the same record are last-writer-wins.

### 5.5 Book and cover transfers outside the cycle ✅

| Event | Code | Gate |
| --- | --- | --- |
| Import → upload book | `BookUtil.addBook` → `uploadBook` (`bookUtil.ts:37-89, 490-537`) | `is_authed === "yes"` and `defaultSyncOption` |
| Import → upload cover | `CoverUtil.addCover` → `uploadCover` (`coverUtil.ts:216-257, 380-420`) | `is_authed` |
| Open a book not on device | `BookUtil.redirectBook`: `isBookExistInCloud` → `downloadBook` (fallback `downloadCacheBook`) + covers matching the key (`bookUtil.ts:242-334`) | `is_authed` (`:277`) |
| Delete book / cover | `deleteCloudBook`, `deleteCloudCover` (`bookUtil.ts:538-563`, `coverUtil.ts:483-512`) | `is_authed` |
| "Auto download cloud books" toggle | `SyncHelper.syncBook(ConfigService, BookUtil)` → tasks (`syncSetting/component.tsx:635-671`) | Setting is only shown when authed |
| "Remove offline copy" | `BookUtil.deleteOfflineBook` (`bookUtil.ts:575-583`) | — |

## 6. Backup and restore to cloud ✅

Manual "Backup library" / "Restore library" (`syncSetting/component.tsx:394-495`) build the zip described in [DATA_AND_STORAGE.md §9](DATA_AND_STORAGE.md#9-backups-snapshots-restore). The zip goes up as `backup/data.zip` through `cloud-upload type:"backup"` and comes back the same way. **`local` backup/restore isn't gated.** Cloud targets only need a stored `<service>_token`, which in turn needed Koodo to create it. After either operation, `generateSyncRecord()` re-stamps everything.

## 7. "Koodo Sync" (server-side sync data)

`readerConfig.isEnableKoodoSync === "yes"` (mirrored from the server's `userInfo.is_enable_koodo_sync`, `useAppStore.ts:586-615`) redirects **all records and config** to Koodo's cloud. `ConfigUtil.getCloudConfig/getCloudDatabase` then read via `ThirdpartyRequest.getSyncDataByType`, `uploadConfig/uploadDatabase` buffer into `ConfigUtil.updateData`, and `handleSuccess` pushes them with `updateSyncData` (`configUtil.ts:83-86, 118-164, 166-177, 219-229`). Only book and cover files still go to the user's data source. After the first successful sync, `handleSuccess` shows an "Enable Koodo Sync" upsell (`header:457-503`). **Our fork must keep this permanently off.**

## 8. Google Picker import (not sync) ✅

`importDialog/component.tsx:312-351`: requires a bound `google` source (`SyncService.getPickerUtil("google")` → token via Koodo).
- **Web:** `GooglePickerUtil({accessToken, apiKey: "", appId: "1051055003225"})` loads `https://apis.google.com/js/api.js`, shows the Picker (ebook MIME types), then `downloadFile(id)` → `GET https://www.googleapis.com/drive/v3/files/{id}?alt=media` (`googlePicker.ts:101-116`).
- **Electron:** opens `https://dl.koodoreader.com/websites/google-picker.html?access_token=<token>` in the system browser (**the access token is placed in a URL**). Results come back through `koodo-reader://?pickerData=…` → `picker-finished` → the same `downloadFile`.

## 9. Other sync-adjacent features ✅

| Feature | Notes |
| --- | --- |
| KOReader progress sync | `KOReaderUtil.syncKOReaderProgress(getBookPartialMd5)` after every cloud sync, or alone when not authed (`header:251-286, 907-919`). Config lives in `thirdpartyToken.koReaderSyncConfig`. Works with this repo's `httpserver` KOReader server. **Not Koodo-gated** (web mode asks for the browser extension) |
| "Docker" data source | Koodo's `SyncUtil("docker")` against `httpserver` `/upload /download /list /delete` (Basic auth) |
| Markdown note sync | Writes notes to a folder (`isEnableMarkdownSync`, `dataSetting/component.tsx:305-390`) |
| Local backup / snapshots | Not gated (see DATA_AND_STORAGE §9) |

## 10. Account, license and paywall gates (exhaustive for sync paths) ✅

| # | Gate | Location | Effect for a non-logged-in user |
| --- | --- | --- | --- |
| G1 | `isPro: true` on every data source | `driveList.tsx` | "(Pro)" label; `isPro && !isAuthed` → blocked (`syncSetting:179-187, 373-381`) |
| G2 | `!isAuthed` in `handleAddDataSource` | `syncSetting/component.tsx:165-170` | Can't add any data source |
| G3 | `!isAuthed` in `handleSetDefaultSyncOption` | `syncSetting:314-319` | Can't choose a default |
| G4 | `{isAuthed && …}` around sync toggles, interval, reset | `syncSetting:1239-1355` | Options hidden |
| G5 | Sync button requires `isAuthed` | `header:891-920` | "Please upgrade to Pro" |
| G6 | Auto-sync only on `isAuthed` false→true | `header:726-769` | Startup auto-sync never runs |
| G7 | `is_authed !== "yes"` early return | `bookUtil.ts:494-497` (upload), `:539-542` (delete), `:277` (cloud download on open); `coverUtil.ts:381-384, 484-487` | Silent no-op |
| G8 | Credentials need Koodo API (`encryptToken`/`decryptToken`/`authThirdToken`/`refreshThirdToken`) | `thirdparty.ts:87-200`, `file/common.ts:297-309`, `utils/common.ts:2059-2153` | Fails without a valid Koodo session; **code `20004`** = "Please login again to update your membership on this device" (server-side membership check) |
| G9 | `401` from any Koodo API → `handleExitApp` | `request/common.ts:45-67` | **Wipes `dataSourceList`, `defaultSyncOption`, all `<service>_token`s**, then reloads |
| G10 | `fetchUserInfo` 401/10002 → `handleExitApp` | `request/user.ts:134-140` | Same wipe |
| G11 | Membership expiry UI | `useAppStore.ts:616-621` (`valid_until` → support dialog), `header:972-1056` (renew/trial banners) | Nags, not hard blocks |

**Answer: yes.** Cloud sync, auto-sync, scheduled sync and cloud book/cover transfer are all gated client-side on the Koodo login (G2–G7). They depend server-side on Koodo's token service and membership (G8). Only local backup/restore, snapshots, KOReader sync and Markdown note sync work without an account.

## 11. Pitfalls for the fork

1. **`handleExitApp` data loss (G9/G10).** `handleFinishReading` (`header:228-240`) and the scheduled timer (`header:160-162`) call `handleFetchUserInfo()` without checking `isAuthed` ⚠️. Once we let non-Koodo users set `defaultSyncOption`, a 401 from `getUserInfo` would wipe our data-source config. These calls must be guarded.
2. **Upsell dialog.** `handleSuccess` offers "Enable Koodo Sync" after the first sync unless `config.url` looks local (`header:457-503`). Suppress it for our source.
3. **`prepareThirdConfig` service list.** Reusing the id `"google"` would route refreshes to Koodo's server and delete the source on failure (`utils/common.ts:2060-2112`). Use a new id.
4. **Concurrency 99.** `runTasksWithLimit(tasks, 99, …)` relies on the transport to throttle; Drive will rate-limit.
5. **Secrets in `config.json`.** `aiModelConfig` and `thirdpartyToken` are in `CommonTool.configList` and get uploaded.
6. **Credentials cross IPC on every call** (`...tokenConfig` spread). A main-owned token store avoids that.
7. **Whole-table uploads.** `close-database` must run before uploading a `.db` (`ConfigUtil.uploadDatabase` already does it, `configUtil.ts:231-235`).

## 12. Seams our fork can use (no bundle edits)

| Level | Seam | Files |
| --- | --- | --- |
| **Credentials (required)** | Short-circuit `getCloudToken`/`getCloudConfig` for our service; never call `encryptToken`/`decryptToken`/`refreshThirdToken` | `src/utils/file/common.ts:284-312` |
| **Transport (recommended)** | Construct our own `SyncUtil`-compatible class when `service === "gdrive"` | `main.js:485-509`, `src/utils/storage/syncService.ts:11-40`, `src/utils/common.ts:1413` (`testConnection` web) |
| **Gates** | Replace `isAuthed`/`is_authed` checks with "authed **or** our source is the default" | G2–G7 locations above |
| **Koodo Sync** | Force `isEnableKoodoSync` off; skip upsell and `updateUserConfig` | `header`, `syncSetting`, `configUtil` |
| **Engine (optional, later)** | Bypass `SyncHelper` with our own merge over the same injected utils, or a new protocol | `header/component.tsx:355-365, 508-558` |
