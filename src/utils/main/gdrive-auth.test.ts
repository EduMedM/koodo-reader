import { describe, expect, it, vi } from "vitest";
import http from "node:http";
import { createGDriveAuth, SCOPE } from "./gdrive-auth.js";
import { GDriveHttpError } from "./gdrive-http.js";

const makeStore = () => {
  const values = new Map<string, unknown>();
  return {
    values,
    get: (key: string) => values.get(key),
    set: (key: string, value: unknown) => values.set(key, value),
    delete: (key: string) => values.delete(key),
  };
};

// Reversible stand-in for Electron safeStorage
const makeSafeStorage = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (text: string) => Buffer.from(`enc:${text}`),
  decryptString: (buffer: Buffer) => buffer.toString().replace(/^enc:/, ""),
});

// Simulates the browser: follows the consent URL straight to the loopback
// redirect with the given query.
const browserReturning = (query: (state: string) => string) =>
  vi.fn((consentUrl: string) => {
    const url = new URL(consentUrl);
    const redirect = url.searchParams.get("redirect_uri");
    const state = url.searchParams.get("state") || "";
    http.get(`${redirect}/?${query(state)}`, (res) => res.resume());
  });

const tokenServer = (responses: Array<Record<string, unknown> | Error>) => {
  const calls: Record<string, string>[] = [];
  return {
    calls,
    postForm: vi.fn(async (url: string, params: Record<string, string>) => {
      calls.push({ url, ...params });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next || {};
    }),
    send: vi.fn(async () => ({
      status: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({ user: { emailAddress: "me@example.com" } })),
    })),
  };
};

const config = { clientId: "client-id", clientSecret: "client-secret" };

describe("createGDriveAuth", () => {
  it("rejects a missing client configuration", async () => {
    const auth = createGDriveAuth({
      store: makeStore(),
      getSafeStorage: () => makeSafeStorage(),
      openExternal: vi.fn(),
      httpClient: tokenServer([]),
    });
    await expect(auth.start({ clientId: "", clientSecret: "" })).resolves.toEqual({
      ok: false,
      error: "GDRIVE_NOT_CONFIGURED",
    });
    await expect(auth.status()).resolves.toEqual({ connected: false, email: "" });
  });

  it("runs the PKCE loopback flow and stores the refresh token encrypted", async () => {
    const store = makeStore();
    const openExternal = browserReturning((state) => `code=auth-code&state=${state}`);
    const server = tokenServer([
      { access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, scope: SCOPE },
    ]);
    const auth = createGDriveAuth({
      store,
      getSafeStorage: () => makeSafeStorage(),
      openExternal,
      httpClient: server,
    });

    await expect(auth.start(config)).resolves.toEqual({
      ok: true,
      email: "me@example.com",
      persisted: true,
    });
    const consentUrl = new URL(openExternal.mock.calls[0][0]);
    expect(consentUrl.searchParams.get("scope")).toBe(SCOPE);
    expect(consentUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(consentUrl.searchParams.get("access_type")).toBe("offline");
    expect(server.calls[0]).toMatchObject({
      code: "auth-code",
      grant_type: "authorization_code",
      redirect_uri: consentUrl.searchParams.get("redirect_uri"),
    });
    expect(server.calls[0].code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const saved = store.get("gdriveAuth") as { data: string; email: string };
    expect(saved.email).toBe("me@example.com");
    expect(JSON.stringify(saved)).not.toContain("refresh-1");
    await expect(auth.status()).resolves.toEqual({ connected: true, email: "me@example.com" });
    await expect(auth.getAccessToken()).resolves.toBe("access-1");
  });

  it("refreshes an expired access token with the stored refresh token", async () => {
    const store = makeStore();
    const server = tokenServer([
      { access_token: "access-1", refresh_token: "refresh-1", expires_in: 0, scope: SCOPE },
      { access_token: "access-2", expires_in: 3600 },
    ]);
    const auth = createGDriveAuth({
      store,
      getSafeStorage: () => makeSafeStorage(),
      openExternal: browserReturning((state) => `code=c&state=${state}`),
      httpClient: server,
    });
    await auth.start(config);

    // a fresh instance (app restart) reads the session back from the store
    const restarted = createGDriveAuth({
      store,
      getSafeStorage: () => makeSafeStorage(),
      openExternal: vi.fn(),
      httpClient: server,
    });
    await expect(restarted.getAccessToken()).resolves.toBe("access-2");
    expect(server.calls[1]).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "refresh-1",
      client_id: "client-id",
    });
  });

  it("forgets the session when Google reports invalid_grant", async () => {
    const store = makeStore();
    const revoked = new GDriveHttpError(400, Buffer.from(JSON.stringify({ error: "invalid_grant" })));
    const server = tokenServer([
      { access_token: "a", refresh_token: "r", expires_in: 0, scope: SCOPE },
      revoked,
    ]);
    const auth = createGDriveAuth({
      store,
      getSafeStorage: () => makeSafeStorage(),
      openExternal: browserReturning((state) => `code=c&state=${state}`),
      httpClient: server,
    });
    await auth.start(config);
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "GDRIVE_AUTH_REVOKED" });
    expect(store.get("gdriveAuth")).toBeUndefined();
    await expect(auth.status()).resolves.toMatchObject({ connected: false });
  });

  it("rejects a callback whose state does not match", async () => {
    const auth = createGDriveAuth({
      store: makeStore(),
      getSafeStorage: () => makeSafeStorage(),
      openExternal: browserReturning(() => "code=c&state=forged"),
      httpClient: tokenServer([]),
    });
    await expect(auth.start(config)).resolves.toEqual({ ok: false, error: "GDRIVE_AUTH_FAILED" });
  });

  it("starts over when the browser window was closed", async () => {
    const follow = browserReturning((state) => `code=c&state=${state}`);
    let attempts = 0;
    const auth = createGDriveAuth({
      store: makeStore(),
      getSafeStorage: () => makeSafeStorage(),
      // first attempt: the tab is closed, nothing ever comes back
      openExternal: (url: string) => {
        attempts += 1;
        if (attempts > 1) follow(url);
      },
      httpClient: tokenServer([
        { access_token: "a", refresh_token: "r", expires_in: 3600, scope: SCOPE },
      ]),
    });
    const abandoned = auth.start(config);
    await vi.waitFor(() => expect(attempts).toBe(1));
    await expect(auth.start(config)).resolves.toMatchObject({ ok: true });
    await expect(abandoned).resolves.toEqual({ ok: false, error: "GDRIVE_AUTH_SUPERSEDED" });
    await expect(auth.status()).resolves.toMatchObject({ connected: true });
  });

  it("reports a denied Drive permission", async () => {
    const auth = createGDriveAuth({
      store: makeStore(),
      getSafeStorage: () => makeSafeStorage(),
      openExternal: browserReturning((state) => `code=c&state=${state}`),
      httpClient: tokenServer([
        { access_token: "a", refresh_token: "r", expires_in: 3600, scope: "openid" },
      ]),
    });
    await expect(auth.start(config)).resolves.toEqual({ ok: false, error: "GDRIVE_SCOPE_DENIED" });
  });

  it("keeps the session in memory only when OS encryption is unavailable", async () => {
    const store = makeStore();
    const auth = createGDriveAuth({
      store,
      getSafeStorage: () => makeSafeStorage(false),
      openExternal: browserReturning((state) => `code=c&state=${state}`),
      httpClient: tokenServer([
        { access_token: "a", refresh_token: "r", expires_in: 3600, scope: SCOPE },
      ]),
    });
    await expect(auth.start(config)).resolves.toMatchObject({ ok: true, persisted: false });
    expect(store.get("gdriveAuth")).toBeUndefined();
    await expect(auth.status()).resolves.toMatchObject({ connected: true });
  });

  it("revokes and clears on sign out", async () => {
    const store = makeStore();
    const server = tokenServer([
      { access_token: "a", refresh_token: "refresh-x", expires_in: 3600, scope: SCOPE },
      {},
    ]);
    const auth = createGDriveAuth({
      store,
      getSafeStorage: () => makeSafeStorage(),
      openExternal: browserReturning((state) => `code=c&state=${state}`),
      httpClient: server,
    });
    await auth.start(config);
    await expect(auth.signOut()).resolves.toEqual({ ok: true });
    expect(server.calls[1]).toMatchObject({ url: "https://oauth2.googleapis.com/revoke", token: "refresh-x" });
    expect(store.get("gdriveAuth")).toBeUndefined();
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "GDRIVE_NOT_CONNECTED" });
  });
});
