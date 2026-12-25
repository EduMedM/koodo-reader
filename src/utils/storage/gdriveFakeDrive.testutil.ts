// In-memory Google Drive v3 used by the gdrive transport tests (not shipped:
// nothing in the app imports it). Implements only the requests the
// transports make; see src/utils/main/gdrive-sync-util.js.
import fs from "node:fs";
import crypto from "node:crypto";
import { GDriveHttpError } from "../main/gdrive-http.js";

const DRIVE = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const SESSION = "https://upload.fake/session/";
const FOLDER_MIME = "application/vnd.google-apps.folder";

export interface FakeFile {
  id: string;
  name: string;
  parents: string[];
  mimeType: string;
  content: Buffer;
  createdTime: string;
  modifiedTime: string;
  trashed: boolean;
  appProperties: Record<string, string>;
}

interface FakeRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Buffer;
}

interface FakeResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

interface FakeFailure {
  method?: string;
  match: string;
  status: number;
  reason?: string;
  times: number;
}

interface NodeSendOptions {
  token?: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  filePath?: string;
}

const jsonResponse = (status: number, value: unknown, headers: Record<string, string> = {}) => ({
  status,
  headers: { "content-type": "application/json", ...headers },
  body: Buffer.from(JSON.stringify(value)),
});

const lowerHeaders = (headers: unknown): Record<string, string> => {
  const result: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => (result[key.toLowerCase()] = value));
  } else if (headers && typeof headers === "object") {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      result[key.toLowerCase()] = String(value);
    }
  }
  return result;
};

export class FakeDrive {
  files = new Map<string, FakeFile>();
  requests: string[] = [];
  tokens: string[] = [];
  failures: FakeFailure[] = [];
  pageSize = 1000;
  private seq = 0;
  private clock = Date.parse("2026-01-01T00:00:00Z");
  private sessions = new Map<string, { fileId?: string; metadata: Record<string, unknown> }>();

  private tick() {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  addFile(partial: Partial<FakeFile> & { name: string }): FakeFile {
    const time = this.tick();
    const file: FakeFile = {
      id: `id${++this.seq}`,
      parents: [],
      mimeType: "application/octet-stream",
      content: Buffer.alloc(0),
      createdTime: time,
      modifiedTime: time,
      trashed: false,
      appProperties: {},
      ...partial,
    };
    this.files.set(file.id, file);
    return file;
  }

  failNext(failure: Omit<FakeFailure, "times"> & { times?: number }) {
    this.failures.push({ times: 1, ...failure });
  }

  find(name: string, parentId?: string) {
    return [...this.files.values()].filter(
      (file) => file.name === name && !file.trashed && (!parentId || file.parents.includes(parentId))
    );
  }

  countRequests(fragment: string) {
    return this.requests.filter((request) => request.includes(fragment)).length;
  }

  private publicFile(file: FakeFile) {
    const isFolder = file.mimeType === FOLDER_MIME;
    return {
      id: file.id,
      name: file.name,
      createdTime: file.createdTime,
      modifiedTime: file.modifiedTime,
      trashed: file.trashed,
      ...(isFolder
        ? {}
        : {
            size: String(file.content.length),
            md5Checksum: crypto.createHash("md5").update(file.content).digest("hex"),
          }),
    };
  }

  private writeContent(fileId: string | undefined, metadata: Record<string, unknown>, content: Buffer) {
    if (fileId) {
      const file = this.files.get(fileId);
      if (!file) return jsonResponse(404, { error: { code: 404, message: "File not found" } });
      file.content = content;
      file.modifiedTime = this.tick();
      return jsonResponse(200, this.publicFile(file));
    }
    const file = this.addFile({
      name: String(metadata.name),
      parents: (metadata.parents as string[]) || [],
      content,
    });
    return jsonResponse(200, this.publicFile(file));
  }

  private parseMultipart(request: FakeRequest) {
    const boundary = /boundary=([^;]+)/.exec(request.headers["content-type"] || "")?.[1] || "";
    const parts = request.body.toString("latin1").split(`--${boundary}`);
    const partBody = (part: string) => part.slice(part.indexOf("\r\n\r\n") + 4).replace(/\r\n$/, "");
    return {
      metadata: JSON.parse(partBody(parts[1]) || "{}"),
      content: Buffer.from(partBody(parts[2]), "latin1"),
    };
  }

  handle(request: FakeRequest): FakeResponse {
    this.requests.push(`${request.method} ${request.url}`);
    const auth = request.headers.authorization;
    if (auth) this.tokens.push(auth.replace("Bearer ", ""));
    const failure = this.failures.find(
      (item) =>
        item.times > 0 &&
        (!item.method || item.method === request.method) &&
        request.url.includes(item.match)
    );
    if (failure) {
      failure.times -= 1;
      return jsonResponse(failure.status, {
        error: { code: failure.status, message: "fake failure", errors: [{ reason: failure.reason || "" }] },
      });
    }
    const url = new URL(request.url);
    const path = `${url.origin}${url.pathname}`;
    const uploadType = url.searchParams.get("uploadType");

    if (request.url.startsWith(SESSION) && request.method === "PUT") {
      const session = this.sessions.get(request.url);
      if (!session) return jsonResponse(404, { error: { code: 404, message: "No session" } });
      this.sessions.delete(request.url);
      return this.writeContent(session.fileId, session.metadata, request.body);
    }
    if (path === `${DRIVE}/files` && request.method === "GET") {
      const q = url.searchParams.get("q") || "";
      let result = [...this.files.values()];
      const parent = /'([^']+)' in parents/.exec(q);
      if (parent) result = result.filter((file) => file.parents.includes(parent[1]));
      const mime = /mimeType='([^']+)'/.exec(q);
      if (mime) result = result.filter((file) => file.mimeType === mime[1]);
      if (q.includes("trashed=false")) result = result.filter((file) => !file.trashed);
      const app = /appProperties has \{ key='([^']+)' and value='([^']+)' \}/.exec(q);
      if (app) result = result.filter((file) => file.appProperties[app[1]] === app[2]);
      if (url.searchParams.get("orderBy") === "createdTime") {
        result.sort((a, b) => a.createdTime.localeCompare(b.createdTime));
      }
      const offset = Number(url.searchParams.get("pageToken") || 0);
      const page = result.slice(offset, offset + this.pageSize);
      const next = offset + this.pageSize < result.length ? String(offset + this.pageSize) : undefined;
      return jsonResponse(200, { files: page.map((file) => this.publicFile(file)), nextPageToken: next });
    }
    if (path === `${DRIVE}/files` && request.method === "POST") {
      const metadata = JSON.parse(request.body.toString("utf8") || "{}");
      const file = this.addFile({
        name: metadata.name,
        parents: metadata.parents || [],
        mimeType: metadata.mimeType || "application/octet-stream",
        appProperties: metadata.appProperties || {},
      });
      return jsonResponse(200, { id: file.id });
    }
    const fileMatch = new RegExp(`^${DRIVE}/files/([^/?]+)$`).exec(path);
    if (fileMatch) {
      const file = this.files.get(decodeURIComponent(fileMatch[1]));
      if (!file) return jsonResponse(404, { error: { code: 404, message: "File not found" } });
      if (request.method === "GET" && url.searchParams.get("alt") === "media") {
        return { status: 200, headers: {}, body: file.content };
      }
      if (request.method === "GET") return jsonResponse(200, this.publicFile(file));
      if (request.method === "PATCH") {
        const patch = JSON.parse(request.body.toString("utf8") || "{}");
        if (patch.trashed === true) file.trashed = true;
        return jsonResponse(200, { id: file.id });
      }
    }
    const uploadMatch = new RegExp(`^${UPLOAD}/files(?:/([^/?]+))?$`).exec(path);
    if (uploadMatch) {
      const fileId = uploadMatch[1];
      if (uploadType === "multipart") {
        const { metadata, content } = this.parseMultipart(request);
        return this.writeContent(fileId, metadata, content);
      }
      if (uploadType === "resumable") {
        const location = `${SESSION}${++this.seq}`;
        this.sessions.set(location, {
          fileId,
          metadata: JSON.parse(request.body.toString("utf8") || "{}"),
        });
        return jsonResponse(200, {}, { location });
      }
    }
    return jsonResponse(400, { error: { code: 400, message: `Unhandled ${request.method} ${request.url}` } });
  }

  // Adapter for src/utils/main/gdrive-sync-util.js (gdrive-http's send/download)
  asNodeHttp() {
    return {
      send: async (method: string, url: string, options: NodeSendOptions = {}) => {
        const body = options.filePath
          ? fs.readFileSync(options.filePath)
          : options.body === undefined
            ? Buffer.alloc(0)
            : Buffer.isBuffer(options.body)
              ? options.body
              : Buffer.from(String(options.body));
        const headers = lowerHeaders(options.headers);
        if (options.token) headers.authorization = `Bearer ${options.token}`;
        const response = this.handle({ method, url, headers, body });
        if (response.status >= 200 && response.status < 300) return response;
        throw new GDriveHttpError(response.status, response.body);
      },
      download: async (
        url: string,
        options: { token?: string; destPath: string; onProgress?: (bytes: number) => void }
      ) => {
        const headers: Record<string, string> = options.token
          ? { authorization: `Bearer ${options.token}` }
          : {};
        const response = this.handle({ method: "GET", url, headers, body: Buffer.alloc(0) });
        if (response.status < 200 || response.status >= 300) {
          throw new GDriveHttpError(response.status, response.body);
        }
        fs.writeFileSync(options.destPath, response.body);
        options.onProgress?.(response.body.length);
        return response.body.length;
      },
    };
  }

  // Adapter for src/utils/storage/gdriveBrowserSyncUtil.ts
  asFetch(): typeof fetch {
    return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const raw = init.body;
      const body =
        raw === undefined || raw === null
          ? Buffer.alloc(0)
          : raw instanceof Blob
            ? Buffer.from(await raw.arrayBuffer())
            : typeof raw === "string"
              ? Buffer.from(raw)
              : Buffer.from(raw as ArrayBuffer);
      const response = this.handle({
        method: init.method || "GET",
        url: String(input),
        headers: lowerHeaders(init.headers),
        body,
      });
      return new Response(new Uint8Array(response.body), {
        status: response.status,
        headers: response.headers,
      });
    }) as typeof fetch;
  }
}
