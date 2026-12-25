import CryptoJS from "crypto-js";

// Google Drive transport for the web/phone build. Drop-in for the browser
// bundle's SyncUtil as called by ConfigUtil / BookUtil / CoverUtil:
//   uploadFile(name, type, data) · downloadFile(name, type) → ArrayBuffer | false
//   deleteFile · listFiles · isExist · getStats · resetCounters · clearQueue · getDownloadedSize
// Mirrors src/utils/main/gdrive-sync-util.js (desktop); keep the two in step.
// Remote layout: <root folder>/<type>/<name>. See docs/GDRIVE_SYNC_DESIGN.md §6.

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const ROOT_PROPERTY_KEY = "koodoSyncRoot";
const ROOT_PROPERTY_VALUE = "v1";
export const GDRIVE_ROOT_FOLDER_ITEM = "gdriveRootFolderId";
const SYNC_TYPES = new Set(["config", "book", "cover", "backup"]);
const FILE_FIELDS = "id,name,md5Checksum,size,modifiedTime";
const MULTIPART_LIMIT = 5 * 1024 * 1024;
const CONCURRENCY = 4;
const MAX_ATTEMPTS = 5;
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);

export interface DriveFile {
  id: string;
  name: string;
  md5Checksum?: string;
  size?: string;
  modifiedTime?: string;
  createdTime?: string;
  trashed?: boolean;
}

export interface GDriveBrowserDeps {
  getAccessToken: () => Promise<string>;
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  rootFolderName?: string;
}

export interface SyncStats {
  total: number;
  completed: number;
  pending: number;
  running: number;
  hasFailedTasks: boolean;
}

class DriveHttpError extends Error {
  status: number;
  reason: string;
  constructor(status: number, message: string, reason: string) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

interface QueuedTask {
  fn: () => Promise<unknown>;
  hasFallback: boolean;
  fallback: unknown;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

const assertType = (type: string) => {
  if (!SYNC_TYPES.has(type)) throw new TypeError(`Invalid sync type: ${type}`);
};

const assertFileName = (name: string) => {
  if (!name || name.length > 255 || /[\\/\0]/.test(name) || name.includes("..")) {
    throw new TypeError("Invalid file name");
  }
};

// Only called inside withRetry, after argument validation: any non-HTTP
// error there is a network failure (fetch rejects with TypeError).
const isRetryable = (error: unknown) => {
  if (!(error instanceof DriveHttpError)) return true;
  if (error.status === 429 || error.status >= 500) return true;
  return error.status === 403 && RATE_LIMIT_REASONS.has(error.reason);
};

const isAuthError = (error: unknown) =>
  typeof (error as { code?: unknown })?.code === "string" &&
  String((error as { code: string }).code).startsWith("GDRIVE_");

const md5ArrayBuffer = (buffer: ArrayBuffer) =>
  CryptoJS.MD5(CryptoJS.lib.WordArray.create(new Uint8Array(buffer))).toString();

const escapeQueryValue = (value: string) => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

export class GDriveBrowserSyncUtil {
  private deps: GDriveBrowserDeps;
  private fetchImpl: typeof fetch;
  private sleep: (ms: number) => Promise<void>;
  private rootFolderName: string;
  private queue: QueuedTask[] = [];
  private running = 0;
  private stats = { total: 0, completed: 0, failed: 0 };
  private rootPromise: Promise<string> | null = null;
  private childFoldersPromise: Promise<Map<string, string>> | null = null;
  private folderPromises: Record<string, Promise<string>> = {};
  private indexPromises: Record<string, Promise<Map<string, DriveFile>>> = {};
  private downloadedSize = 0;

  constructor(deps: GDriveBrowserDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl || ((input, init) => fetch(input, init));
    this.sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.rootFolderName = deps.rootFolderName?.trim() || "KoodoReaderSync";
  }

  // ---- public SyncUtil surface -------------------------------------------

  uploadFile(name: string, type: string, data: Blob | ArrayBuffer | Uint8Array): Promise<boolean> {
    return this.runTask(true, false, async () => {
      assertType(type);
      assertFileName(name);
      const buffer =
        data instanceof Blob
          ? await data.arrayBuffer()
          : data instanceof Uint8Array
            ? (data.slice().buffer as ArrayBuffer)
            : data;
      const index = await this.getIndex(type);
      const existing = index.get(name);
      if (
        existing?.md5Checksum &&
        Number(existing.size) === buffer.byteLength &&
        md5ArrayBuffer(buffer) === existing.md5Checksum
      ) {
        return true;
      }
      const folderId = await this.getFolderId(type);
      const file = await this.withRetry((token) =>
        this.uploadContent(token, existing, folderId, name, buffer)
      );
      index.set(name, file);
      return true;
    });
  }

  // Throws for config files instead of returning false: ConfigUtil reads
  // false as "the cloud is empty", and merging against an empty cloud would
  // overwrite the remote library with this device's copy.
  downloadFile(name: string, type: string): Promise<ArrayBuffer | false> {
    return this.runTask(type !== "config", false, async () => {
      assertType(type);
      assertFileName(name);
      const entry = (await this.getIndex(type)).get(name);
      if (!entry) return false;
      return this.withRetry(async (token) => {
        this.downloadedSize = 0;
        const response = await this.request(`${DRIVE_API}/files/${entry.id}?alt=media`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const buffer = await response.arrayBuffer();
        this.downloadedSize = buffer.byteLength;
        return buffer;
      });
    });
  }

  deleteFile(name: string, type: string): Promise<boolean> {
    return this.runTask(true, false, async () => {
      assertType(type);
      assertFileName(name);
      const index = await this.getIndex(type);
      const entry = index.get(name);
      if (!entry) return true;
      await this.withRetry((token) => this.trash(token, entry.id));
      index.delete(name);
      return true;
    });
  }

  // Throws on failure: an empty listing would make the sync re-transfer everything.
  listFiles(type: string): Promise<string[]> {
    return this.runTask(false, [], async () => {
      assertType(type);
      return Array.from((await this.getIndex(type)).keys());
    });
  }

  isExist(prefix: string, type: string): Promise<string | false> {
    return this.runTask(true, false, async () => {
      assertType(type);
      assertFileName(prefix);
      for (const name of (await this.getIndex(type)).keys()) {
        if (name === prefix || name.startsWith(`${prefix}.`)) return name;
      }
      return false;
    });
  }

  getStats(): SyncStats {
    const { total, completed, failed } = this.stats;
    return {
      total,
      completed,
      pending: Math.max(0, total - completed - this.running),
      running: this.running,
      hasFailedTasks: failed > 0,
    };
  }

  resetCounters() {
    this.stats = { total: 0, completed: 0, failed: 0 };
    this.indexPromises = {};
    return true;
  }

  clearQueue() {
    for (const task of this.queue.splice(0)) {
      if (task.hasFallback) task.resolve(task.fallback);
      else task.reject(new Error("Google Drive queue cleared"));
    }
  }

  getDownloadedSize() {
    return this.downloadedSize;
  }

  // ---- task queue ---------------------------------------------------------

  private runTask<T>(hasFallback: boolean, fallback: T, fn: () => Promise<T>): Promise<T> {
    this.stats.total += 1;
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        fn,
        hasFallback,
        fallback,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.pump();
    });
  }

  private pump() {
    while (this.running < CONCURRENCY && this.queue.length > 0) {
      const task = this.queue.shift() as QueuedTask;
      this.running += 1;
      task
        .fn()
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error })
        )
        .then((result) => {
          this.running -= 1;
          this.stats.completed += 1;
          if (result.ok) {
            task.resolve(result.value);
          } else {
            this.stats.failed += 1;
            console.error("Google Drive operation failed:", result.error);
            if (task.hasFallback) task.resolve(task.fallback);
            else task.reject(result.error);
          }
          this.pump();
        });
    }
  }

  private async withRetry<T>(fn: (token: string) => Promise<T>): Promise<T> {
    let retriedAuth = false;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await fn(await this.deps.getAccessToken());
      } catch (error) {
        if (isAuthError(error)) throw error;
        if (error instanceof DriveHttpError && error.status === 401 && !retriedAuth) {
          retriedAuth = true;
          continue;
        }
        if (!isRetryable(error) || attempt >= MAX_ATTEMPTS) throw error;
        await this.sleep(1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 500));
      }
    }
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const response = await this.fetchImpl(url, init);
    if (response.ok) return response;
    let message = `HTTP ${response.status}`;
    let reason = "";
    try {
      const body = await response.json();
      reason = body?.error?.errors?.[0]?.reason || body?.error?.status || "";
      message = body?.error?.message || message;
    } catch (error) {
      // non-JSON error body
    }
    throw new DriveHttpError(response.status, message, reason);
  }

  private requestJson<T>(method: string, url: string, body?: unknown): Promise<T> {
    return this.withRetry(async (token) => {
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      if (body !== undefined) headers["Content-Type"] = "application/json; charset=UTF-8";
      const response = await this.request(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return (await response.json()) as T;
    });
  }

  // ---- folders and listings ----------------------------------------------

  private async listAll(query: string, fields: string, orderBy?: string): Promise<DriveFile[]> {
    const files: DriveFile[] = [];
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
      const page = await this.requestJson<{ files?: DriveFile[]; nextPageToken?: string }>(
        "GET",
        `${DRIVE_API}/files?${params.toString()}`
      );
      files.push(...(page.files || []));
      pageToken = page.nextPageToken || "";
    } while (pageToken);
    return files;
  }

  private createFolder(name: string, parentId: string | null, appProperties: Record<string, string>) {
    const metadata: Record<string, unknown> = { name, mimeType: FOLDER_MIME, appProperties };
    if (parentId) metadata.parents = [parentId];
    return this.requestJson<DriveFile>("POST", `${DRIVE_API}/files?fields=id`, metadata);
  }

  private getRootId(): Promise<string> {
    if (!this.rootPromise) {
      this.rootPromise = this.resolveRootId().catch((error) => {
        this.rootPromise = null;
        throw error;
      });
    }
    return this.rootPromise;
  }

  private async resolveRootId(): Promise<string> {
    const storedId = this.deps.storage.getItem(GDRIVE_ROOT_FOLDER_ITEM);
    if (storedId) {
      try {
        const file = await this.requestJson<DriveFile>(
          "GET",
          `${DRIVE_API}/files/${encodeURIComponent(storedId)}?fields=id,trashed`
        );
        if (file?.id && !file.trashed) return file.id;
      } catch (error) {
        if (!(error instanceof DriveHttpError) || error.status !== 404) throw error;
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
    this.deps.storage.setItem(GDRIVE_ROOT_FOLDER_ITEM, root.id);
    return root.id;
  }

  private getChildFolders(): Promise<Map<string, string>> {
    if (!this.childFoldersPromise) {
      this.childFoldersPromise = (async () => {
        const rootId = await this.getRootId();
        const folders = await this.listAll(
          `'${escapeQueryValue(rootId)}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`,
          "id,name,createdTime",
          "createdTime"
        );
        const byName = new Map<string, string>();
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

  private getFolderId(type: string): Promise<string> {
    if (!this.folderPromises[type]) {
      this.folderPromises[type] = (async () => {
        const folders = await this.getChildFolders();
        const existing = folders.get(type);
        if (existing) return existing;
        const created = await this.createFolder(type, await this.getRootId(), {
          koodoSyncType: type,
        });
        folders.set(type, created.id);
        return created.id;
      })().catch((error) => {
        delete this.folderPromises[type];
        throw error;
      });
    }
    return this.folderPromises[type];
  }

  private getIndex(type: string): Promise<Map<string, DriveFile>> {
    if (!this.indexPromises[type]) {
      this.indexPromises[type] = this.buildIndex(type).catch((error) => {
        delete this.indexPromises[type];
        throw error;
      });
    }
    return this.indexPromises[type];
  }

  // name → newest file; duplicate names are trashed (see desktop version).
  private async buildIndex(type: string): Promise<Map<string, DriveFile>> {
    const folderId = await this.getFolderId(type);
    const files = await this.listAll(
      `'${escapeQueryValue(folderId)}' in parents and trashed=false`,
      FILE_FIELDS
    );
    const index = new Map<string, DriveFile>();
    const duplicates: DriveFile[] = [];
    for (const file of files) {
      const current = index.get(file.name);
      if (!current) {
        index.set(file.name, file);
      } else if (Date.parse(file.modifiedTime || "") > Date.parse(current.modifiedTime || "")) {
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
        console.warn("Could not trash duplicate Drive file:", error);
      }
    }
    return index;
  }

  // ---- file content -------------------------------------------------------

  private trash(token: string, fileId: string) {
    return this.request(`${DRIVE_API}/files/${fileId}?fields=id`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify({ trashed: true }),
    });
  }

  private async uploadContent(
    token: string,
    existing: DriveFile | undefined,
    folderId: string,
    name: string,
    buffer: ArrayBuffer
  ): Promise<DriveFile> {
    const metadata = existing ? {} : { name, parents: [folderId] };
    const method = existing ? "PATCH" : "POST";
    const base = existing ? `${UPLOAD_API}/files/${existing.id}` : `${UPLOAD_API}/files`;
    const fields = `fields=${FILE_FIELDS}`;
    if (buffer.byteLength <= MULTIPART_LIMIT) {
      const boundary = `koodo${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
      const body = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
          `${JSON.stringify(metadata)}\r\n--${boundary}\r\n` +
          "Content-Type: application/octet-stream\r\n\r\n",
        buffer,
        `\r\n--${boundary}--`,
      ]);
      const response = await this.request(`${base}?uploadType=multipart&${fields}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": `multipart/related; boundary=${boundary}`,
        },
        body,
      });
      return (await response.json()) as DriveFile;
    }
    const session = await this.request(`${base}?uploadType=resumable&${fields}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "application/octet-stream",
        "X-Upload-Content-Length": String(buffer.byteLength),
      },
      body: JSON.stringify(metadata),
    });
    const location = session.headers.get("Location");
    if (!location) throw new Error("Google Drive did not return an upload URL");
    const response = await this.request(location, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: buffer,
    });
    return (await response.json()) as DriveFile;
  }
}
