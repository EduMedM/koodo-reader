import { beforeEach, describe, expect, it, vi } from "vitest";

const { items, toast } = vi.hoisted(() => ({
  items: new Map<string, string>(),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));

vi.mock("react-device-detect", () => ({ isElectron: false }));
vi.mock("react-hot-toast", () => ({ default: toast }));
vi.mock("../../i18n", () => ({ default: { t: (key: string) => key } }));
vi.mock("../../assets/lib/kookit-extra-browser.min", () => ({
  ConfigService: { getItem: (key: string) => items.get(key) ?? null },
}));

const saveToken = (expiresInMs: number) =>
  items.set(
    "gdriveWebToken",
    JSON.stringify({ accessToken: "token", expiresAt: Date.now() + expiresInMs })
  );

describe("canAutoSyncGDrive (web)", () => {
  beforeEach(() => {
    items.clear();
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("allows automatic syncs while the token is valid", async () => {
    const { canAutoSyncGDrive } = await import("./gdriveAuth");
    saveToken(30 * 60 * 1000);
    expect(canAutoSyncGDrive()).toBe(true);
    expect(toast).not.toHaveBeenCalled();
  });

  it("skips them once it has expired, with a single notice and no error", async () => {
    const { canAutoSyncGDrive } = await import("./gdriveAuth");
    saveToken(-1000);
    expect([canAutoSyncGDrive(), canAutoSyncGDrive(), canAutoSyncGDrive()]).toEqual([
      false,
      false,
      false,
    ]);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });
});
