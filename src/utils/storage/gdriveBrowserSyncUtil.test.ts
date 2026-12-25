import { describe, expect, it, vi } from "vitest";
import { GDRIVE_ROOT_FOLDER_ITEM, GDriveBrowserSyncUtil } from "./gdriveBrowserSyncUtil";
import { FakeDrive } from "./gdriveFakeDrive.testutil";

const setup = (drive = new FakeDrive()) => {
  const items = new Map<string, string>();
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
  const getAccessToken = vi.fn(async () => "web-token");
  const sleep = vi.fn(async () => undefined);
  const util = new GDriveBrowserSyncUtil({
    getAccessToken,
    storage,
    fetchImpl: drive.asFetch(),
    sleep,
    rootFolderName: "KoodoReaderSync",
  });
  return { util, drive, items, getAccessToken, sleep };
};

const text = (buffer: ArrayBuffer | false) =>
  buffer ? new TextDecoder().decode(buffer) : buffer;

describe("GDriveBrowserSyncUtil", () => {
  it("uploads, lists and downloads through the shared folder layout", async () => {
    const { util, drive, items } = setup();
    await expect(
      util.uploadFile("sync.json", "config", new Blob(['{"a":1}']))
    ).resolves.toBe(true);

    const [root] = drive.find("KoodoReaderSync");
    expect(root.appProperties).toEqual({ koodoSyncRoot: "v1" });
    expect(items.get(GDRIVE_ROOT_FOLDER_ITEM)).toBe(root.id);
    expect(await util.listFiles("config")).toEqual(["sync.json"]);
    expect(text(await util.downloadFile("sync.json", "config"))).toBe('{"a":1}');
    await expect(util.downloadFile("books.db", "config")).resolves.toBe(false);
  });

  it("skips unchanged uploads and patches changed ones", async () => {
    const { util, drive } = setup();
    const bytes = new TextEncoder().encode("cover-v1");
    await util.uploadFile("K1.png", "cover", bytes.buffer);
    const uploads = drive.countRequests("/upload/drive/v3/files");
    await util.uploadFile("K1.png", "cover", new Uint8Array(bytes));
    expect(drive.countRequests("/upload/drive/v3/files")).toBe(uploads);

    await util.uploadFile("K1.png", "cover", new Blob(["cover-v2"]));
    expect(drive.find("K1.png")).toHaveLength(1);
    expect(drive.find("K1.png")[0].content.toString()).toBe("cover-v2");
  });

  it("uses a resumable session for large books", async () => {
    const { util, drive } = setup();
    const big = new Uint8Array(6 * 1024 * 1024).fill(3);
    await expect(util.uploadFile("BIG.pdf", "book", big)).resolves.toBe(true);
    expect(drive.countRequests("uploadType=resumable")).toBe(1);
    expect(drive.find("BIG.pdf")[0].content.length).toBe(big.length);
  });

  it("finds a root folder created by another device", async () => {
    const drive = new FakeDrive();
    const root = drive.addFile({
      name: "KoodoReaderSync",
      mimeType: "application/vnd.google-apps.folder",
      appProperties: { koodoSyncRoot: "v1" },
    });
    const { util, items } = setup(drive);
    await util.listFiles("book");
    expect(items.get(GDRIVE_ROOT_FOLDER_ITEM)).toBe(root.id);
    expect(drive.find("KoodoReaderSync")).toHaveLength(1);
  });

  it("throws on config download errors and returns false for books", async () => {
    const { util, drive } = setup();
    await util.uploadFile("sync.json", "config", new Blob(["{}"]));
    await util.uploadFile("K1.epub", "book", new Blob(["EPUB"]));
    drive.failNext({ match: "alt=media", status: 404, times: 2 });
    await expect(util.downloadFile("sync.json", "config")).rejects.toThrow();
    await expect(util.downloadFile("K1.epub", "book")).resolves.toBe(false);
    expect(util.getStats().hasFailedTasks).toBe(true);
  });

  it("retries server errors and reports an expired session as a failure", async () => {
    const { util, drive, sleep, getAccessToken } = setup();
    drive.failNext({ method: "POST", match: "uploadType=multipart", status: 503 });
    await expect(util.uploadFile("K1.epub", "book", new Blob(["x"]))).resolves.toBe(true);
    expect(sleep).toHaveBeenCalledTimes(1);

    getAccessToken.mockRejectedValue(
      Object.assign(new Error("GDRIVE_AUTH_REQUIRED"), { code: "GDRIVE_AUTH_REQUIRED" })
    );
    await expect(util.uploadFile("K2.epub", "book", new Blob(["y"]))).resolves.toBe(false);
    expect(util.getStats().hasFailedTasks).toBe(true);
  });

  it("matches isExist by key prefix and trashes on delete", async () => {
    const { util, drive } = setup();
    await util.uploadFile("123.epub", "book", new Blob(["a"]));
    await expect(util.isExist("123", "book")).resolves.toBe("123.epub");
    await expect(util.isExist("12", "book")).resolves.toBe(false);
    await expect(util.deleteFile("123.epub", "book")).resolves.toBe(true);
    expect(drive.find("123.epub")).toHaveLength(0);
  });
});
