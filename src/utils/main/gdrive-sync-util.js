// Google Drive transport for the desktop app (main process only).
// Drop-in for the bundle's SyncUtil as called by main.js cloud-* handlers:
//   uploadFile(remoteName, localName, type)  reads  <storagePath>/<type>/<localName>
//   downloadFile(remoteName, localName, type) writes <storagePath>/<type>/<localName>
//   deleteFile(name, type) · listFiles(type) · isExist(prefix, type)
//   getStats() · resetCounters() · clearQueue() · getDownloadedSize()
// Remote layout: <root folder>/<type>/<name>, the same layout the upstream
// transports use, so the bundle's SyncHelper merge logic works unchanged.
// See docs/GDRIVE_SYNC_DESIGN.md §4 and §6.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const httpDefault = require("./gdrive-http");

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const ROOT_PROPERTY_KEY = "koodoSyncRoot";
const ROOT_PROPERTY_VALUE = "v1";
const ROOT_FOLDER_STORE_KEY = "gdriveRootFolderId";
const DEFAULT_ROOT_FOLDER_NAME = "KoodoReaderSync";
const SYNC_TYPES = new Set(["config", "book", "cover", "backup"]);
const FILE_FIELDS = "id,name,md5Checksum,size,modifiedTime";
const MULTIPART_LIMIT = 5 * 1024 * 1024;
const CONCURRENCY = 4;
const MAX_ATTEMPTS = 5;
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);

const assertType = (type) => {
  if (!SYNC_TYPES.has(type)) throw new TypeError(`Invalid sync type: ${type}`);
};

const assertFileName = (name) => {
  if (
    typeof name !== "string" ||
    !name ||
    name.length > 255 ||
    /[\\/\0]/.test(name) ||
    name.includes("..")
  ) {
    throw new TypeError("Invalid file name");
  }
};

const isRetryable = (error) => {
  if (!error) return false;
  if (typeof error.status !== "number") return true; // network/timeout
  if (error.status === 429 || error.status >= 500) return true;
  return error.status === 403 && RATE_LIMIT_REASONS.has(error.reason);
};

const isAuthError = (error) =>
  Boolean(error && typeof error.code === "string" && error.code.startsWith("GDRIVE_"));

const md5File = (filePath) =>
  new Promise((resolve, reject) => {
    const hash = crypto.createHash("md5");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });

const replaceFile = (source, destination) => {
  try {
    fs.renameSync(source, destination);
  } catch (error) {
    // Windows refuses to rename over a file that is busy or read-only
    fs.rmSync(destination, { force: true });
    fs.renameSync(source, destination);
  }
};

const parseJson = (buffer) => JSON.parse(Buffer.from(buffer || "").toString("utf8") || "{}");

const escapeQueryValue = (value) => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

class GDriveSyncUtil {
  constructor(config, deps) {
    if (!config || typeof config.storagePath !== "string" || !path.isAbsolute(config.storagePath)) {
      throw new TypeError("Invalid storage path");
    }
    this.storagePath = config.storagePath;
    this.rootFolderName =
      typeof config.rootFolderName === "string" && config.rootFolderName.trim()
        ? config.rootFolderName.trim()
        : DEFAULT_ROOT_FOLDER_NAME;
    this.auth = deps.auth;
    this.store = deps.store;
    this.http = deps.http || httpDefault;
    this.sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.log = deps.log || console;
    this.queue = [];
    this.running = 0;
    this.rootPromise = null;
    this.childFoldersPromise = null;
    this.folderPromises = {};
    this.indexPromises = {};
    this.downloadedSize = 0;
    // Picker integration is Google-Picker specific and not supported here.
    this.remote = { downloadFile: async () => false };
    this.resetCounters();
  }

  // ---- public SyncUtil surface -------------------------------------------

  uploadFile(remoteName, localName, type) {
    return this.runTask(false, async () => {
      assertType(type);
      assertFileName(remoteName);
      assertFileName(localName);
      const localPath = path.join(this.storagePath, type, localName);
      if (!fs.existsSync(localPath)) return false;
      const size = fs.statSync(localPath).size;
      const index = await this.getIndex(type);
      const existing = index.get(remoteName);
      if (existing && existing.md5Checksum && Number(existing.size) === size) {
        if ((await md5File(localPath)) === existing.md5Checksum) return true;
      }
      const folderId = await this.getFolderId(type);
      const file = await this.withRetry((token) =>
        this.uploadContent(token, { existing, folderId, name: remoteName, localPath, size })
      );
      index.set(remoteName, file);
      return true;
    });
  }

  // Throws (instead of returning false) when a config file can't be fetched:
  // ConfigUtil treats `false` as "the cloud is empty", and a merge against an
  // empty cloud would overwrite the remote library with this device's copy.
  downloadFile(remoteName, localName, type) {
    return this.runTask(type === "config" ? undefined : false, async () => {
      assertType(type);
      assertFileName(remoteName);
      assertFileName(localName);
      const index = await this.getIndex(type);
      const entry = index.get(remoteName);
      if (!entry) return false;
      const destination = path.join(this.storagePath, type, localName);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      const partPath = `${destination}.part`;
      try {
        await this.withRetry((token) => {
          this.downloadedSize = 0;
          return this.http.download(`${DRIVE_API}/files/${entry.id}?alt=media`, {
            token,
            destPath: partPath,
            onProgress: (bytes) => {
              this.downloadedSize += bytes;
            },
          });
        });
        replaceFile(partPath, destination);
      } finally {
        fs.rmSync(partPath, { force: true });
      }
      return true;
    });
  }

  deleteFile(name, type) {
    return this.runTask(false, async () => {
      assertType(type);
      assertFileName(name);
      const index = await this.getIndex(type);
      const entry = index.get(name);
      if (!entry) return true;
      // Trash instead of delete so mistakes stay recoverable in Drive.
      await this.withRetry((token) => this.trash(token, entry.id));
      index.delete(name);
      return true;
    });
  }

  // Throws on failure: an empty listing would make the sync re-upload or
  // re-download everything.
  listFiles(type) {
    return this.runTask(undefined, async () => {
      assertType(type);
      return Array.from((await this.getIndex(type)).keys());
    });
  }

  // Returns the first file named "<prefix>" or "<prefix>.<ext>", else false.
  isExist(prefix, type) {
    return this.runTask(false, async () => {
      assertType(type);
      assertFileName(prefix);
      for (const name of (await this.getIndex(type)).keys()) {
        if (name === prefix || name.startsWith(`${prefix}.`)) return name;
      }
      return false;
    });
  }

  listFileInfos() {
    return Promise.resolve([]);
  }

  getStats() {
    const { total, completed, failed } = this.stats;
    return {
      total,
      completed,
      pending: Math.max(0, total - completed - this.running),
      running: this.running,
      hasFailedTasks: failed > 0,
    };
  }

  // Called at the start of every sync (showTaskProgress → cloud-reset), so
  // the per-folder listings are rebuilt and other devices' changes are seen.
  resetCounters() {
    this.stats = { total: 0, completed: 0, failed: 0 };
    this.indexPromises = {};
    return true;
  }

  clearQueue() {
    const pending = this.queue.splice(0);
    for (const task of pending) {
      if (task.fallback === undefined) task.reject(new Error("Google Drive queue cleared"));
      else task.resolve(task.fallback);
    }
  }

  getDownloadedSize() {
    return this.downloadedSize;
  }

  // ---- task queue ---------------------------------------------------------

  // fallback: value resolved on failure; undefined means "re-throw".
  runTask(fallback, fn) {
    this.stats.total += 1;
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, fallback, resolve, reject });
      this.pump();
    });
  }

  pump() {
    while (this.running < CONCURRENCY && this.queue.length > 0) {
      const task = this.queue.shift();
      this.running += 1;
      Promise.resolve()
        .then(task.fn)
        .then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error })
        )
        .then((result) => {
          this.running -= 1;
          this.stats.completed += 1;
          if (result.ok) {
            task.resolve(result.value);
          } else {
            this.stats.failed += 1;
            this.log.error("Google Drive operation failed:", result.error && result.error.message);
            if (task.fallback === undefined) task.reject(result.error);
            else task.resolve(task.fallback);
          }
          this.pump();
        });
    }
  }

  async withRetry(fn) {
    let forceRefresh = false;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const token = await this.auth.getAccessToken({ forceRefresh });
        return await fn(token);
      } catch (error) {
        if (isAuthError(error)) throw error;
        if (error && error.status === 401 && !forceRefresh) {
          forceRefresh = true;
          continue;
        }
        if (!isRetryable(error) || attempt >= MAX_ATTEMPTS) throw error;
        const delay = 1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 500);
        await this.sleep(delay);
      }
    }
  }

  // ---- folders and listings ----------------------------------------------

  async requestJson(method, url, body) {
    return this.withRetry(async (token) => {
      const response = await this.http.send(method, url, {
        token,
        headers: body ? { "Content-Type": "application/json; charset=UTF-8" } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      return parseJson(response.body);
    });
  }

  async listAll(query, fields, orderBy) {
    const files = [];
    let pageToken = "";
    do {
      const params = new URLSearchParams({
        q: query,
        fields: `nextPageToken,files(${fields})`,
        pageSize: "1000",
        spaces: "drive",
      });
      if (orderBy) params.set("orderBy", orderBy);
      if (pageToken) params.set("pageToken", pageToken);
      const page = await this.requestJson("GET", `${DRIVE_API}/files?${params.toString()}`);
      files.push(...(page.files || []));
      pageToken = page.nextPageToken || "";
    } while (pageToken);
    return files;
  }

  async createFolder(name, parentId, appProperties) {
    const metadata = { name, mimeType: FOLDER_MIME, appProperties };
    if (parentId) metadata.parents = [parentId];
    return this.requestJson("POST", `${DRIVE_API}/files?fields=id`, metadata);
  }

  getRootId() {
    if (!this.rootPromise) {
      this.rootPromise = this.resolveRootId().catch((error) => {
        this.rootPromise = null;
        throw error;
      });
    }
    return this.rootPromise;
  }

  // The root folder is found by its appProperties tag, not its location, so
  // the user may move it anywhere in their Drive.
  async resolveRootId() {
    const storedId = this.store.get(ROOT_FOLDER_STORE_KEY);
    if (typeof storedId === "string" && storedId) {
      try {
        const file = await this.requestJson(
          "GET",
          `${DRIVE_API}/files/${encodeURIComponent(storedId)}?fields=id,trashed`
        );
        if (file && file.id && !file.trashed) return file.id;
      } catch (error) {
        if (!error || error.status !== 404) throw error;
      }
    }
    const matches = await this.listAll(
      `appProperties has { key='${ROOT_PROPERTY_KEY}' and value='${ROOT_PROPERTY_VALUE}' } ` +
        `and mimeType='${FOLDER_MIME}' and trashed=false`,
      "id,name,createdTime",
      "createdTime"
    );
    const root =
      matches[0] ||
      (await this.createFolder(this.rootFolderName, null, {
        [ROOT_PROPERTY_KEY]: ROOT_PROPERTY_VALUE,
      }));
    this.store.set(ROOT_FOLDER_STORE_KEY, root.id);
    return root.id;
  }

  async getChildFolders() {
    if (!this.childFoldersPromise) {
      this.childFoldersPromise = (async () => {
        const rootId = await this.getRootId();
        const folders = await this.listAll(
          `'${escapeQueryValue(rootId)}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`,
          "id,name,createdTime",
          "createdTime"
        );
        const byName = new Map();
        for (const folder of folders) {
          if (!byName.has(folder.name)) byName.set(folder.name, folder.id);
        }
        return byName;
      })().catch((error) => {
        this.childFoldersPromise = null;
        throw error;
      });
    }
    return this.childFoldersPromise;
  }

  getFolderId(type) {
    if (!this.folderPromises[type]) {
      this.folderPromises[type] = (async () => {
        const folders = await this.getChildFolders();
        if (folders.has(type)) return folders.get(type);
        const rootId = await this.getRootId();
        const created = await this.createFolder(type, rootId, { koodoSyncType: type });
        folders.set(type, created.id);
        return created.id;
      })().catch((error) => {
        delete this.folderPromises[type];
        throw error;
      });
    }
    return this.folderPromises[type];
  }

  getIndex(type) {
    if (!this.indexPromises[type]) {
      this.indexPromises[type] = this.buildIndex(type).catch((error) => {
        delete this.indexPromises[type];
        throw error;
      });
    }
    return this.indexPromises[type];
  }

  // name → newest file. Drive allows duplicate names; extra copies (e.g. from
  // two devices uploading at once) are trashed so later lookups stay stable.
  async buildIndex(type) {
    const folderId = await this.getFolderId(type);
    const files = await this.listAll(
      `'${escapeQueryValue(folderId)}' in parents and trashed=false`,
      FILE_FIELDS
    );
    const index = new Map();
    const duplicates = [];
    for (const file of files) {
      const current = index.get(file.name);
      if (!current) {
        index.set(file.name, file);
      } else if (Date.parse(file.modifiedTime) > Date.parse(current.modifiedTime)) {
        duplicates.push(current);
        index.set(file.name, file);
      } else {
        duplicates.push(file);
      }
    }
    for (const duplicate of duplicates) {
      try {
        await this.withRetry((token) => this.trash(token, duplicate.id));
      } catch (error) {
        this.log.warn("Could not trash duplicate Drive file:", error && error.message);
      }
    }
    return index;
  }

  // ---- file content -------------------------------------------------------

  trash(token, fileId) {
    return this.http.send("PATCH", `${DRIVE_API}/files/${fileId}?fields=id`, {
      token,
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ trashed: true }),
    });
  }

  async uploadContent(token, { existing, folderId, name, localPath, size }) {
    const metadata = existing ? {} : { name, parents: [folderId] };
    const method = existing ? "PATCH" : "POST";
    const base = existing ? `${UPLOAD_API}/files/${existing.id}` : `${UPLOAD_API}/files`;
    const fields = `fields=${FILE_FIELDS}`;
    if (size <= MULTIPART_LIMIT) {
      const boundary = `koodo${crypto.randomBytes(12).toString("hex")}`;
      const body = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
            `${JSON.stringify(metadata)}\r\n--${boundary}\r\n` +
            "Content-Type: application/octet-stream\r\n\r\n"
        ),
        fs.readFileSync(localPath),
        Buffer.from(`\r\n--${boundary}--`),
      ]);
      const response = await this.http.send(method, `${base}?uploadType=multipart&${fields}`, {
        token,
        headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
        body,
      });
      return parseJson(response.body);
    }
    // Large files (books): resumable session, file streamed from disk.
    const session = await this.http.send(method, `${base}?uploadType=resumable&${fields}`, {
      token,
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "application/octet-stream",
        "X-Upload-Content-Length": String(size),
      },
      body: JSON.stringify(metadata),
    });
    const location = session.headers && session.headers.location;
    if (!location) throw new Error("Google Drive did not return an upload URL");
    const response = await this.http.send("PUT", location, {
      token,
      headers: { "Content-Type": "application/octet-stream" },
      filePath: localPath,
      contentLength: size,
    });
    return parseJson(response.body);
  }
}

module.exports = { GDriveSyncUtil, ROOT_FOLDER_STORE_KEY, DEFAULT_ROOT_FOLDER_NAME };
