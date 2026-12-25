// End-to-end protocol test: two devices sync through the bundle's real
// SyncHelper (closed source) over GDriveBrowserSyncUtil and an in-memory
// Drive. The injected ConfigUtil/DatabaseService/BookUtil/CoverUtil fakes
// mirror the web branches of the real ones, except that table snapshots are
// JSON instead of sql.js images (the transport doesn't care about content).
import { beforeAll, describe, expect, it, vi } from "vitest";
import { GDriveBrowserSyncUtil } from "./gdriveBrowserSyncUtil";
import { FakeDrive } from "./gdriveFakeDrive.testutil";

// Any request outside the fake Drive (e.g. to Koodo's servers) is blocked and
// recorded, so it fails the test even if the bundle swallows the error.
const blockedCalls = vi.hoisted(() => [] as string[]);
vi.mock("axios", () => {
  const blocked = (...args: unknown[]) => {
    blockedCalls.push(`axios ${String(args[0])}`);
    throw new Error("Unexpected axios request during gdrive sync");
  };
  const instance = Object.assign(blocked, {
    get: blocked,
    post: blocked,
    put: blocked,
    delete: blocked,
    request: blocked,
    create: () => instance,
    defaults: { headers: { common: {} } },
    interceptors: { request: { use: () => 0 }, response: { use: () => 0 } },
  });
  return { default: instance };
});

type DbRecord = { key: string; [field: string]: unknown };
type Bundle = typeof import("../../assets/lib/kookit-extra-browser.min");

let activeStorage = new Map<string, string>();
let bundle: Bundle;

beforeAll(async () => {
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.window = globalThis;
  globals.localStorage = {
    getItem: (key: string) => activeStorage.get(key) ?? null,
    setItem: (key: string, value: string) => void activeStorage.set(key, String(value)),
    removeItem: (key: string) => void activeStorage.delete(key),
    clear: () => activeStorage.clear(),
  };
  globals.fetch = (input: unknown) => {
    blockedCalls.push(`fetch ${String(input)}`);
    throw new Error("Unexpected global fetch during gdrive sync");
  };
  bundle = await import("../../assets/lib/kookit-extra-browser.min");
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeDatabase {
  private tables = new Map<string, Map<string, DbRecord>>();
  private table(db: string) {
    if (!this.tables.has(db)) this.tables.set(db, new Map());
    return this.tables.get(db) as Map<string, DbRecord>;
  }
  private stamp(db: string, key: string, operation: string) {
    bundle.ConfigService.setSyncRecord(
      { type: "database", catergory: "sqlite", name: db, key },
      { operation, time: Date.now() }
    );
  }
  async getAllRecords(db: string) {
    return [...this.table(db).values()].map((record) => ({ ...record }));
  }
  async saveAllRecords(records: DbRecord[], db: string, isRecord = true) {
    for (const record of records) await this.saveRecord(record, db, isRecord);
  }
  async saveRecord(record: DbRecord, db: string, isRecord = true) {
    this.table(db).set(record.key, { ...record });
    if (isRecord) this.stamp(db, record.key, "save");
  }
  async updateRecord(record: DbRecord, db: string, isRecord = true) {
    this.table(db).set(record.key, { ...record });
    if (isRecord) this.stamp(db, record.key, "update");
  }
  async updateAllRecords(records: DbRecord[], db: string, isRecord = true) {
    for (const record of records) await this.updateRecord(record, db, isRecord);
  }
  async deleteRecord(key: string, db: string, isRecord = true) {
    this.table(db).delete(key);
    if (isRecord) this.stamp(db, key, "delete");
  }
  async deleteAllRecords(db: string, isRecord = true) {
    for (const key of [...this.table(db).keys()]) await this.deleteRecord(key, db, isRecord);
  }
  async getRecord(key: string, db: string) {
    return this.table(db).get(key) ?? null;
  }
  async getAllRecordKeys(db: string) {
    return [...this.table(db).keys()];
  }
  async getRecordsByKeys(keys: string[], db: string) {
    return keys.map((key) => this.table(db).get(key)).filter(Boolean);
  }
  async getRecordsByBookKey(bookKey: string, db: string) {
    return [...this.table(db).values()].filter((record) => record.bookKey === bookKey);
  }
  async getRecordsByBookKeys(bookKeys: string[], db: string) {
    return [...this.table(db).values()].filter((record) => bookKeys.includes(String(record.bookKey)));
  }
  async deleteRecordsByBookKey(bookKey: string, db: string) {
    for (const record of await this.getRecordsByBookKey(bookKey, db)) {
      await this.deleteRecord(record.key, db);
    }
  }
  async dumpDatabase() {
    return;
  }
}

const createDevice = (name: string, drive: FakeDrive) => {
  const storage = new Map<string, string>();
  const files = new Map<string, Uint8Array>(); // "book/<name>" | "cover/<name>"
  const db = new FakeDatabase();
  const syncUtil = new GDriveBrowserSyncUtil({
    getAccessToken: async () => `${name}-token`,
    storage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => void storage.set(key, value),
    },
    fetchImpl: drive.asFetch(),
    sleep: async () => undefined,
  });
  const decode = (buffer: ArrayBuffer | false) => (buffer ? new TextDecoder().decode(buffer) : "");

  const configUtil = {
    async downloadConfig(type: string) {
      return decode(await syncUtil.downloadFile(`${type}.json`, "config")) || "{}";
    },
    async getCloudConfig(type: string) {
      return JSON.parse((await configUtil.downloadConfig(type)) || "{}");
    },
    async uploadConfig(type: string) {
      let config: Record<string, unknown> = {};
      if (type === "sync") {
        config = bundle.ConfigService.getAllSyncRecord();
      } else {
        for (const item of bundle.CommonTool.configList) {
          const value = bundle.ConfigService.getItem(item);
          if (value) config[item] = value;
        }
      }
      await syncUtil.uploadFile(`${type}.json`, "config", new Blob([JSON.stringify(config)]));
    },
    async getCloudDatabase(database: string) {
      const raw = decode(await syncUtil.downloadFile(`${database}.db`, "config"));
      return raw ? JSON.parse(raw) : [];
    },
    async uploadDatabase(type: string) {
      const records = await db.getAllRecords(type);
      await syncUtil.uploadFile(`${type}.db`, "config", new Blob([JSON.stringify(records)]));
    },
  };
  const bookUtil = {
    async getLocalBookList() {
      return [...files.keys()].filter((key) => key.startsWith("book/")).map((key) => key.slice(5));
    },
    async getCloudBookList() {
      return syncUtil.listFiles("book");
    },
    async uploadBook(key: string, format: string) {
      const data = files.get(`book/${key}.${format}`);
      if (data) await syncUtil.uploadFile(`${key}.${format}`, "book", data);
    },
    async downloadBook(key: string, format: string) {
      const data = await syncUtil.downloadFile(`${key}.${format.toLowerCase()}`, "book");
      if (!data) return false;
      files.set(`book/${key}.${format.toLowerCase()}`, new Uint8Array(data));
      return true;
    },
    async isBookExist(key: string, format: string) {
      return files.has(`book/${key}.${format}`);
    },
  };
  const coverUtil = {
    async getLocalCoverList() {
      return [...files.keys()].filter((key) => key.startsWith("cover/")).map((key) => key.slice(6));
    },
    async getCloudCoverList() {
      return syncUtil.listFiles("cover");
    },
    async uploadCover(cover: string) {
      const data = files.get(`cover/${cover}`);
      if (data) await syncUtil.uploadFile(cover, "cover", data);
    },
    async downloadCover(cover: string) {
      const data = await syncUtil.downloadFile(cover, "cover");
      if (data) files.set(`cover/${cover}`, new Uint8Array(data));
    },
  };
  const tokenService = {
    getFingerprint: async () => `${name}-fingerprint`,
    getToken: async () => null,
  };

  const activate = () => {
    activeStorage = storage;
  };
  // Same steps as header/component.tsx handleCloudSync → handleSync
  const sync = async () => {
    activate();
    syncUtil.resetCounters();
    const local = bundle.ConfigService.getAllSyncRecord();
    const cloud = await configUtil.getCloudConfig("sync");
    const result = await bundle.SyncHelper.compareAll(
      local,
      cloud,
      bundle.ConfigService,
      tokenService,
      configUtil
    );
    const tasks = await bundle.SyncHelper.startSync(
      result,
      bundle.ConfigService,
      db,
      configUtil,
      bookUtil,
      coverUtil
    );
    await bundle.SyncHelper.runTasksWithLimit(tasks, 99, "gdrive");
    expect(syncUtil.getStats().hasFailedTasks).toBe(false);
    await sleep(5); // keep the next edit's timestamps strictly later
  };
  return { db, files, activate, sync };
};

describe("gdrive sync through the bundle's SyncHelper", () => {
  it("converges books, notes, progress and deletions across two devices", async () => {
    const drive = new FakeDrive();
    const pc = createDevice("pc", drive);
    const laptop = createDevice("laptop", drive);
    const { ConfigService } = bundle;

    // PC: import a book, highlight a passage, read to 40%
    pc.activate();
    pc.files.set("book/B1.epub", new TextEncoder().encode("EPUB-BYTES"));
    await pc.db.saveRecord({ key: "B1", name: "Dune", format: "EPUB", cover: "" }, "books");
    await pc.db.saveRecord(
      { key: "N1", bookKey: "B1", text: "Fear is the mind-killer", notes: "" },
      "notes"
    );
    ConfigService.setObjectConfig("B1", { percentage: "0.4", cfi: "cfi-40" }, "recordLocation");
    await sleep(5);
    await pc.sync();

    expect(drive.find("B1.epub")).toHaveLength(1);
    for (const name of ["sync.json", "config.json", "books.db", "notes.db"]) {
      expect(drive.find(name)).toHaveLength(1);
    }

    // Laptop (empty) pulls the library; the book file stays in the cloud
    await laptop.sync();
    laptop.activate();
    expect((await laptop.db.getRecord("B1", "books"))?.name).toBe("Dune");
    expect((await laptop.db.getRecord("N1", "notes"))?.text).toBe("Fear is the mind-killer");
    expect(ConfigService.getObjectConfig("B1", "recordLocation", {}).percentage).toBe("0.4");
    expect(laptop.files.has("book/B1.epub")).toBe(false);

    // Laptop: delete the highlight and read on to 70%
    await laptop.db.deleteRecord("N1", "notes");
    ConfigService.setObjectConfig("B1", { percentage: "0.7", cfi: "cfi-70" }, "recordLocation");
    await sleep(5);
    await laptop.sync();

    // PC picks up both changes; the deleted highlight does not come back
    await pc.sync();
    pc.activate();
    expect(await pc.db.getRecord("N1", "notes")).toBeNull();
    expect(ConfigService.getObjectConfig("B1", "recordLocation", {}).percentage).toBe("0.7");

    await laptop.sync();
    laptop.activate();
    expect(await laptop.db.getRecord("N1", "notes")).toBeNull();
    expect(drive.find("KoodoReaderSync")).toHaveLength(1);
    expect(blockedCalls).toEqual([]);
  });
});
