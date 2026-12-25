import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GDriveSyncUtil, ROOT_FOLDER_STORE_KEY } from "./gdrive-sync-util.js";
import { FakeDrive } from "../storage/gdriveFakeDrive.testutil";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const makeStore = () => {
  const values = new Map<string, unknown>();
  return {
    values,
    get: (key: string) => values.get(key),
    set: (key: string, value: unknown) => values.set(key, value),
    delete: (key: string) => values.delete(key),
  };
};

const setup = (options: { drive?: FakeDrive; store?: ReturnType<typeof makeStore> } = {}) => {
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), "koodo-gdrive-"));
  tempDirs.push(storagePath);
  for (const type of ["config", "book", "cover", "backup"]) {
    fs.mkdirSync(path.join(storagePath, type));
  }
  const drive = options.drive || new FakeDrive();
  const store = options.store || makeStore();
  const auth = {
    getAccessToken: vi.fn(async ({ forceRefresh = false } = {}) =>
      forceRefresh ? "fresh-token" : "cached-token"
    ),
  };
  const sleep = vi.fn(async () => undefined);
  const log = { error: vi.fn(), warn: vi.fn() };
  const util = new GDriveSyncUtil(
    { service: "gdrive", storagePath, rootFolderName: "KoodoReaderSync" },
    { auth, store, http: drive.asNodeHttp(), sleep, log }
  );
  const writeLocal = (type: string, name: string, content: string | Buffer) =>
    fs.writeFileSync(path.join(storagePath, type, name), content);
  const readLocal = (type: string, name: string) =>
    fs.readFileSync(path.join(storagePath, type, name), "utf8");
  return { util, drive, store, auth, sleep, storagePath, writeLocal, readLocal };
};

describe("GDriveSyncUtil folders", () => {
  it("creates the tagged root folder and type subfolder on first upload", async () => {
    const { util, drive, store, writeLocal } = setup();
    writeLocal("config", "sync.json", '{"a":1}');
    await expect(util.uploadFile("sync.json", "sync.json", "config")).resolves.toBe(true);

    const [root] = drive.find("KoodoReaderSync");
    expect(root.appProperties).toEqual({ koodoSyncRoot: "v1" });
    expect(store.get(ROOT_FOLDER_STORE_KEY)).toBe(root.id);
    const [configFolder] = drive.find("config", root.id);
    expect(configFolder).toBeDefined();
    const [file] = drive.find("sync.json", configFolder.id);
    expect(file.content.toString()).toBe('{"a":1}');
  });

  it("finds an existing root by its tag even after it was moved", async () => {
    const drive = new FakeDrive();
    const otherFolder = drive.addFile({ name: "My synced stuff", mimeType: "application/vnd.google-apps.folder" });
    const root = drive.addFile({
      name: "KoodoReaderSync",
      parents: [otherFolder.id],
      mimeType: "application/vnd.google-apps.folder",
      appProperties: { koodoSyncRoot: "v1" },
    });
    const { util, writeLocal, store } = setup({ drive });
    writeLocal("book", "K1.epub", "EPUB");
    await util.uploadFile("K1.epub", "K1.epub", "book");

    expect(drive.find("KoodoReaderSync")).toHaveLength(1);
    expect(store.get(ROOT_FOLDER_STORE_KEY)).toBe(root.id);
  });

  it("re-discovers the root when the stored id was deleted", async () => {
    const store = makeStore();
    store.set(ROOT_FOLDER_STORE_KEY, "gone");
    const { util, drive, writeLocal } = setup({ store });
    writeLocal("cover", "K1.png", "PNG");
    await expect(util.uploadFile("K1.png", "K1.png", "cover")).resolves.toBe(true);
    expect(store.get(ROOT_FOLDER_STORE_KEY)).toBe(drive.find("KoodoReaderSync")[0].id);
  });

  it("creates each subfolder once when operations run concurrently", async () => {
    const { util, drive, writeLocal } = setup();
    for (let i = 0; i < 6; i++) writeLocal("book", `K${i}.epub`, `book ${i}`);
    await Promise.all(
      Array.from({ length: 6 }, (_, i) => util.uploadFile(`K${i}.epub`, `K${i}.epub`, "book"))
    );
    expect(drive.find("KoodoReaderSync")).toHaveLength(1);
    expect(drive.find("book")).toHaveLength(1);
    expect(await util.listFiles("book")).toHaveLength(6);
  });
});

describe("GDriveSyncUtil uploads", () => {
  it("skips unchanged files and overwrites changed ones in place", async () => {
    const { util, drive, writeLocal } = setup();
    writeLocal("config", "books.db", "v1");
    await util.uploadFile("books.db", "books.db", "config");
    const uploadsAfterFirst = drive.countRequests("/upload/drive/v3/files");

    await util.uploadFile("books.db", "books.db", "config");
    expect(drive.countRequests("/upload/drive/v3/files")).toBe(uploadsAfterFirst);

    writeLocal("config", "books.db", "v2");
    await util.uploadFile("books.db", "books.db", "config");
    const copies = drive.find("books.db");
    expect(copies).toHaveLength(1);
    expect(copies[0].content.toString()).toBe("v2");
    expect(drive.countRequests("PATCH https://www.googleapis.com/upload/drive/v3/files/")).toBe(1);
  });

  it("uses a resumable upload for files larger than 5 MiB", async () => {
    const { util, drive, writeLocal } = setup();
    const big = Buffer.alloc(6 * 1024 * 1024, 7);
    writeLocal("book", "BIG.pdf", big);
    await expect(util.uploadFile("BIG.pdf", "BIG.pdf", "book")).resolves.toBe(true);
    expect(drive.countRequests("uploadType=resumable")).toBe(1);
    expect(drive.find("BIG.pdf")[0].content.equals(big)).toBe(true);
  });

  it("returns false without counting a failure when the local file is missing", async () => {
    const { util } = setup();
    await expect(util.uploadFile("nope.epub", "nope.epub", "book")).resolves.toBe(false);
    expect(util.getStats().hasFailedTasks).toBe(false);
  });

  it("rejects unsafe names and unknown types", async () => {
    const { util } = setup();
    await expect(util.uploadFile("../x", "../x", "book")).resolves.toBe(false);
    await expect(util.uploadFile("a.epub", "a.epub", "evil")).resolves.toBe(false);
    await expect(util.listFiles("evil")).rejects.toThrow("Invalid sync type");
    expect(util.getStats().hasFailedTasks).toBe(true);
  });
});

describe("GDriveSyncUtil downloads and listings", () => {
  it("downloads into <storage>/<type>/<localName> and reports missing files as false", async () => {
    const { util, writeLocal, readLocal, storagePath } = setup();
    writeLocal("config", "sync.json", '{"k":1}');
    await util.uploadFile("sync.json", "sync.json", "config");

    await expect(util.downloadFile("sync.json", "temp-sync.json", "config")).resolves.toBe(true);
    expect(readLocal("config", "temp-sync.json")).toBe('{"k":1}');
    expect(fs.existsSync(path.join(storagePath, "config", "temp-sync.json.part"))).toBe(false);
    await expect(util.downloadFile("notes.db", "temp-notes.db", "config")).resolves.toBe(false);
  });

  it("throws on config download errors but returns false for books", async () => {
    const { util, drive, writeLocal } = setup();
    writeLocal("config", "sync.json", "{}");
    writeLocal("book", "K1.epub", "EPUB");
    await util.uploadFile("sync.json", "sync.json", "config");
    await util.uploadFile("K1.epub", "K1.epub", "book");

    drive.failNext({ match: "alt=media", status: 403, reason: "forbidden", times: 2 });
    await expect(util.downloadFile("sync.json", "temp-sync.json", "config")).rejects.toThrow();
    await expect(util.downloadFile("K1.epub", "K1.epub", "book")).resolves.toBe(false);
  });

  it("matches isExist by key prefix followed by an extension", async () => {
    const { util, writeLocal } = setup();
    writeLocal("book", "123.epub", "a");
    writeLocal("book", "1234.pdf", "b");
    await util.uploadFile("123.epub", "123.epub", "book");
    await util.uploadFile("1234.pdf", "1234.pdf", "book");
    await expect(util.isExist("123", "book")).resolves.toBe("123.epub");
    await expect(util.isExist("12", "book")).resolves.toBe(false);
  });

  it("pages through large listings", async () => {
    const { util, drive, writeLocal } = setup();
    drive.pageSize = 2;
    for (let i = 0; i < 5; i++) {
      writeLocal("cover", `C${i}.png`, `c${i}`);
      await util.uploadFile(`C${i}.png`, `C${i}.png`, "cover");
    }
    util.resetCounters();
    expect((await util.listFiles("cover")).sort()).toEqual(["C0.png", "C1.png", "C2.png", "C3.png", "C4.png"]);
  });

  it("keeps the newest of duplicate names and trashes the rest", async () => {
    const { util, drive, writeLocal } = setup();
    writeLocal("config", "sync.json", "seed");
    await util.uploadFile("sync.json", "sync.json", "config");
    const folderId = drive.find("config")[0].id;
    drive.addFile({ name: "sync.json", parents: [folderId], content: Buffer.from("newest") });

    util.resetCounters();
    await util.downloadFile("sync.json", "temp-sync.json", "config");
    expect(fs.readFileSync(path.join(util.storagePath, "config", "temp-sync.json"), "utf8")).toBe("newest");
    expect(drive.find("sync.json")).toHaveLength(1);
  });

  it("deletes by moving the file to the trash", async () => {
    const { util, drive, writeLocal } = setup();
    writeLocal("book", "K1.epub", "EPUB");
    await util.uploadFile("K1.epub", "K1.epub", "book");
    await expect(util.deleteFile("K1.epub", "book")).resolves.toBe(true);
    expect(drive.find("K1.epub")).toHaveLength(0);
    expect([...drive.files.values()].some((file) => file.name === "K1.epub" && file.trashed)).toBe(true);
    await expect(util.deleteFile("K1.epub", "book")).resolves.toBe(true);
  });
});

describe("GDriveSyncUtil retries and stats", () => {
  it("retries rate limits with backoff", async () => {
    const { util, drive, sleep, writeLocal } = setup();
    writeLocal("book", "K1.epub", "EPUB");
    drive.failNext({ method: "POST", match: "uploadType=multipart", status: 429, times: 2 });
    await expect(util.uploadFile("K1.epub", "K1.epub", "book")).resolves.toBe(true);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(util.getStats().hasFailedTasks).toBe(false);
  });

  it("does not retry non-rate-limit 403s", async () => {
    const { util, drive, sleep, writeLocal } = setup();
    writeLocal("book", "K1.epub", "EPUB");
    drive.failNext({ method: "POST", match: "uploadType=multipart", status: 403, reason: "storageQuotaExceeded" });
    await expect(util.uploadFile("K1.epub", "K1.epub", "book")).resolves.toBe(false);
    expect(sleep).not.toHaveBeenCalled();
    expect(util.getStats().hasFailedTasks).toBe(true);
  });

  it("refreshes the access token once after a 401", async () => {
    const { util, drive, auth, writeLocal } = setup();
    writeLocal("book", "K1.epub", "EPUB");
    drive.failNext({ method: "POST", match: "uploadType=multipart", status: 401 });
    await expect(util.uploadFile("K1.epub", "K1.epub", "book")).resolves.toBe(true);
    expect(auth.getAccessToken).toHaveBeenCalledWith({ forceRefresh: true });
    expect(drive.tokens.at(-1)).toBe("fresh-token");
  });

  it("fails fast when the user is not connected", async () => {
    const { util, auth, writeLocal } = setup();
    const notConnected = Object.assign(new Error("not connected"), { code: "GDRIVE_NOT_CONNECTED" });
    auth.getAccessToken.mockRejectedValue(notConnected);
    writeLocal("book", "K1.epub", "EPUB");
    await expect(util.uploadFile("K1.epub", "K1.epub", "book")).resolves.toBe(false);
    await expect(util.listFiles("book")).rejects.toMatchObject({ code: "GDRIVE_NOT_CONNECTED" });
  });

  it("counts operations and rebuilds listings after resetCounters", async () => {
    const { util, drive, writeLocal } = setup();
    writeLocal("book", "K1.epub", "EPUB");
    await util.uploadFile("K1.epub", "K1.epub", "book");
    await util.listFiles("book");
    expect(util.getStats()).toEqual({ total: 2, completed: 2, pending: 0, running: 0, hasFailedTasks: false });

    const listingsBefore = drive.countRequests("in+parents+and+trashed%3Dfalse");
    util.resetCounters();
    expect(util.getStats().total).toBe(0);
    await util.listFiles("book");
    expect(drive.countRequests("in+parents+and+trashed%3Dfalse")).toBe(listingsBefore + 1);
  });

  it("tracks the size of the current download", async () => {
    const { util, writeLocal } = setup();
    writeLocal("book", "K1.epub", "12345");
    await util.uploadFile("K1.epub", "K1.epub", "book");
    await util.downloadFile("K1.epub", "K1-copy.epub", "book");
    expect(util.getDownloadedSize()).toBe(5);
  });
});
