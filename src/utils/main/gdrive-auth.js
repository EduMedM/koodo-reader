// Google Drive sign-in for the desktop app (main process only).
// OAuth 2.0 authorization code flow with PKCE over a loopback redirect
// (Google's recommended flow for installed apps). The refresh token is kept
// in electron-store encrypted with Electron safeStorage and never leaves the
// main process; the renderer only learns {connected, email}.
const crypto = require("crypto");
const http = require("http");
const httpDefault = require("./gdrive-http");

const STORE_KEY = "gdriveAuth";
const SCOPE = "https://www.googleapis.com/auth/drive.file";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const ABOUT_URL =
  "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)";
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const TOKEN_EXPIRY_MARGIN_MS = 60 * 1000;

class GDriveAuthError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "GDriveAuthError";
    this.code = code;
  }
}

const base64Url = (buffer) =>
  buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const callbackPage = (ok) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>Koodo Reader</title></head>` +
  `<body style="font-family:sans-serif;text-align:center;margin-top:15vh">` +
  `<h2>${ok ? "Koodo Reader is connected to Google Drive." : "Google Drive authorization failed."}</h2>` +
  `<p>You can close this tab and return to Koodo Reader.</p></body></html>`;

// Starts a one-shot HTTP server on 127.0.0.1 and resolves with the
// authorization code delivered to it. onListening(port) runs once the port
// is known so the caller can build the redirect URI and open the browser.
// onCancelable(cancel) hands out a function that aborts the wait.
const waitForAuthCode = (expectedState, onListening, onCancelable) =>
  new Promise((resolve, reject) => {
    let settled = false;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname !== "/") {
        res.writeHead(404);
        res.end();
        return;
      }
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const error = url.searchParams.get("error");
      const ok = Boolean(code) && state === expectedState && !error;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(callbackPage(ok));
      if (ok) {
        finish(null, code);
      } else if (error === "access_denied") {
        finish(new GDriveAuthError("GDRIVE_AUTH_DENIED"));
      } else {
        finish(new GDriveAuthError("GDRIVE_AUTH_FAILED"));
      }
    });
    const timer = setTimeout(
      () => finish(new GDriveAuthError("GDRIVE_AUTH_TIMEOUT")),
      LOGIN_TIMEOUT_MS
    );
    const finish = (error, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      if (error) reject(error);
      else resolve(code);
    };
    onCancelable(() => finish(new GDriveAuthError("GDRIVE_AUTH_SUPERSEDED")));
    server.on("error", (error) => finish(error));
    server.listen(0, "127.0.0.1", () => {
      try {
        onListening(server.address().port);
      } catch (error) {
        finish(error);
      }
    });
  });

/**
 * @param {object} options
 * @param {{get(key: string): any, set(key: string, value: any): void, delete(key: string): void}} options.store electron-store
 * @param {() => {isEncryptionAvailable(): boolean, encryptString(text: string): Buffer, decryptString(data: Buffer): string}} options.getSafeStorage
 * @param {(url: string) => unknown} options.openExternal
 * @param {{send: Function, postForm: Function}} [options.httpClient] defaults to ./gdrive-http
 */
const createGDriveAuth = ({
  store,
  getSafeStorage,
  openExternal,
  httpClient = httpDefault,
}) => {
  let session = null; // {refreshToken, clientId, clientSecret, email}
  let accessToken = "";
  let expiresAt = 0;
  let refreshing = null;
  let cancelPendingLogin = null;

  const canEncrypt = () => {
    try {
      return getSafeStorage().isEncryptionAvailable();
    } catch (_) {
      return false;
    }
  };

  const loadSession = () => {
    if (session) return session;
    const saved = store.get(STORE_KEY);
    if (!saved || typeof saved.data !== "string" || !canEncrypt()) return null;
    try {
      const decrypted = getSafeStorage().decryptString(
        Buffer.from(saved.data, "base64")
      );
      session = JSON.parse(decrypted);
    } catch (_) {
      session = null;
    }
    return session;
  };

  // Returns true when the session was persisted; without OS encryption the
  // session lives in memory only (until the app quits).
  const saveSession = (nextSession) => {
    session = nextSession;
    if (!canEncrypt()) {
      store.delete(STORE_KEY);
      return false;
    }
    const encrypted = getSafeStorage().encryptString(JSON.stringify(nextSession));
    store.set(STORE_KEY, {
      data: encrypted.toString("base64"),
      email: nextSession.email || "",
    });
    return true;
  };

  const clearSession = () => {
    session = null;
    accessToken = "";
    expiresAt = 0;
    store.delete(STORE_KEY);
  };

  const fetchEmail = async (token) => {
    try {
      const response = await httpClient.send("GET", ABOUT_URL, { token });
      const about = JSON.parse(response.body.toString("utf8") || "{}");
      return (about.user && about.user.emailAddress) || "";
    } catch (_) {
      return "";
    }
  };

  const start = async (config) => {
    const { clientId, clientSecret } = config || {};
    if (
      typeof clientId !== "string" ||
      !clientId.trim() ||
      typeof clientSecret !== "string"
    ) {
      return { ok: false, error: "GDRIVE_NOT_CONFIGURED" };
    }
    // Closing the browser tab sends us nothing, so a new attempt replaces the
    // one still waiting instead of being refused until it times out.
    if (cancelPendingLogin) cancelPendingLogin();
    let cancelThisLogin = null;
    try {
      const verifier = base64Url(crypto.randomBytes(32));
      const challenge = base64Url(
        crypto.createHash("sha256").update(verifier).digest()
      );
      const state = base64Url(crypto.randomBytes(16));
      let redirectUri = "";
      const code = await waitForAuthCode(state, (port) => {
        redirectUri = `http://127.0.0.1:${port}`;
        const query = new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: "code",
          scope: SCOPE,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state,
          access_type: "offline",
          prompt: "consent",
        });
        openExternal(`${AUTH_URL}?${query.toString()}`);
      }, (cancel) => {
        cancelThisLogin = cancel;
        cancelPendingLogin = cancel;
      });
      const tokens = await httpClient.postForm(TOKEN_URL, {
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
        code_verifier: verifier,
      });
      if (!tokens.refresh_token || !tokens.access_token) {
        return { ok: false, error: "GDRIVE_TOKEN_EXCHANGE_FAILED" };
      }
      // Google's consent screen lets the user untick individual scopes.
      if (typeof tokens.scope === "string" && !tokens.scope.includes(SCOPE)) {
        return { ok: false, error: "GDRIVE_SCOPE_DENIED" };
      }
      accessToken = tokens.access_token;
      expiresAt = Date.now() + Number(tokens.expires_in ?? 3600) * 1000;
      const email = await fetchEmail(accessToken);
      const persisted = saveSession({
        refreshToken: tokens.refresh_token,
        clientId,
        clientSecret,
        email,
      });
      return { ok: true, email, persisted };
    } catch (error) {
      return {
        ok: false,
        error: (error && error.code) || "GDRIVE_AUTH_FAILED",
      };
    } finally {
      if (cancelPendingLogin === cancelThisLogin) cancelPendingLogin = null;
    }
  };

  const status = async () => {
    const current = loadSession();
    return {
      connected: Boolean(current && current.refreshToken),
      email: (current && current.email) || "",
    };
  };

  const signOut = async () => {
    const current = loadSession();
    if (current && current.refreshToken) {
      try {
        await httpClient.postForm(REVOKE_URL, { token: current.refreshToken });
      } catch (_) {
        // already revoked or offline: still forget it locally
      }
    }
    clearSession();
    return { ok: true };
  };

  const refresh = async () => {
    const current = loadSession();
    if (!current || !current.refreshToken) {
      throw new GDriveAuthError("GDRIVE_NOT_CONNECTED");
    }
    let tokens;
    try {
      tokens = await httpClient.postForm(TOKEN_URL, {
        client_id: current.clientId,
        client_secret: current.clientSecret,
        refresh_token: current.refreshToken,
        grant_type: "refresh_token",
      });
    } catch (error) {
      if (error && error.errorCode === "invalid_grant") {
        clearSession();
        throw new GDriveAuthError("GDRIVE_AUTH_REVOKED");
      }
      throw error;
    }
    if (!tokens.access_token) {
      throw new GDriveAuthError("GDRIVE_REFRESH_FAILED");
    }
    accessToken = tokens.access_token;
    expiresAt = Date.now() + Number(tokens.expires_in ?? 3600) * 1000;
    return accessToken;
  };

  const getAccessToken = async ({ forceRefresh = false } = {}) => {
    if (
      !forceRefresh &&
      accessToken &&
      Date.now() < expiresAt - TOKEN_EXPIRY_MARGIN_MS
    ) {
      return accessToken;
    }
    if (!refreshing) {
      refreshing = refresh().finally(() => {
        refreshing = null;
      });
    }
    return refreshing;
  };

  return { start, status, signOut, getAccessToken };
};

module.exports = { createGDriveAuth, GDriveAuthError, SCOPE };
