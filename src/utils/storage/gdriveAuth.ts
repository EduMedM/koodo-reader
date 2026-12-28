import { isElectron } from "react-device-detect";
import toast from "react-hot-toast";
import { ConfigService } from "../../assets/lib/kookit-extra-browser.min";
import i18n from "../../i18n";

// Self-owned Google Drive data source ("gdrive"): our own OAuth client, no
// Koodo account or server involved. See docs/GDRIVE_SYNC_DESIGN.md §5.
export const GDRIVE_SERVICE = "gdrive";
export const GDRIVE_ROOT_FOLDER_NAME = "KoodoReaderSync";
export const GDRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";

// Raw ConfigService items (plain localStorage, no sync records). Web only.
const WEB_TOKEN_KEY = "gdriveWebToken";
const WEB_ACCOUNT_KEY = "gdriveWebAccount";
const GIS_SCRIPT_URL = "https://accounts.google.com/gsi/client";
const TOKEN_EXPIRY_MARGIN_MS = 60 * 1000;
const TOKEN_REQUEST_TIMEOUT_MS = 2 * 60 * 1000;

export interface GDriveAuthResult {
  ok: boolean;
  email?: string;
  error?: string;
  persisted?: boolean;
}

export interface GDriveAuthStatus {
  connected: boolean;
  email?: string;
}

export interface GDriveCloudConfig {
  service: string;
  rootFolderName: string;
}

interface SavedWebToken {
  accessToken: string;
  expiresAt: number;
}

interface GisTokenResponse {
  access_token?: string;
  expires_in?: number | string;
  scope?: string;
  error?: string;
}

interface GisTokenClient {
  requestAccessToken(overrides?: { prompt?: string; login_hint?: string }): void;
}

interface GisOAuth2 {
  initTokenClient(config: {
    client_id: string;
    scope: string;
    callback: (response: GisTokenResponse) => void;
    error_callback?: (error: { type?: string }) => void;
  }): GisTokenClient;
  revoke(token: string, done?: () => void): void;
}

const getDesktopClientConfig = () => ({
  clientId: import.meta.env.VITE_GDRIVE_DESKTOP_CLIENT_ID || "",
  clientSecret: import.meta.env.VITE_GDRIVE_DESKTOP_CLIENT_SECRET || "",
});

const getWebClientId = () => import.meta.env.VITE_GDRIVE_WEB_CLIENT_ID || "";

export const isGDriveConfigured = () =>
  isElectron ? Boolean(getDesktopClientConfig().clientId) : Boolean(getWebClientId());

export const getGDriveErrorMessage = (error?: string) => {
  switch (error) {
    case "GDRIVE_NOT_CONFIGURED":
      return i18n.t(
        "Google Drive is not configured. Add the client IDs to .env.local and rebuild the app"
      );
    case "GDRIVE_SCOPE_DENIED":
      return i18n.t("Please allow Koodo Reader to access its own Google Drive files");
    case "GDRIVE_AUTH_DENIED":
      return i18n.t("Google Drive authorization was cancelled");
    default:
      return i18n.t("Google Drive authorization failed") + (error ? ` (${error})` : "");
  }
};

// ---- web: Google Identity Services token client --------------------------

let gisLoading: Promise<void> | null = null;
let isExpiryNoticeShown = false;

const getGis = (): GisOAuth2 | undefined =>
  (window as unknown as { google?: { accounts?: { oauth2?: GisOAuth2 } } }).google
    ?.accounts?.oauth2;

const loadGis = (): Promise<void> => {
  if (getGis()) return Promise.resolve();
  if (!gisLoading) {
    gisLoading = new Promise<void>((resolve, reject) => {
      const script = document.createElement("script");
      script.src = GIS_SCRIPT_URL;
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => {
        gisLoading = null;
        reject(new Error("GDRIVE_GIS_LOAD_FAILED"));
      };
      document.head.appendChild(script);
    });
  }
  return gisLoading;
};

const readSavedWebToken = (): SavedWebToken | null => {
  try {
    const saved = JSON.parse(ConfigService.getItem(WEB_TOKEN_KEY) || "null");
    if (saved && typeof saved.accessToken === "string" && typeof saved.expiresAt === "number") {
      return saved;
    }
  } catch (error) {
    console.warn("Invalid saved Google Drive token", error);
  }
  return null;
};

const getValidWebToken = (): string | null => {
  const saved = readSavedWebToken();
  return saved && saved.expiresAt - TOKEN_EXPIRY_MARGIN_MS > Date.now()
    ? saved.accessToken
    : null;
};

// Opens Google's popup; must run soon after a user gesture or the browser
// blocks it (error "popup_failed_to_open").
const requestWebToken = async (prompt: string): Promise<string> => {
  await loadGis();
  const oauth2 = getGis();
  if (!oauth2) throw new Error("GDRIVE_GIS_LOAD_FAILED");
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("GDRIVE_AUTH_TIMEOUT")), TOKEN_REQUEST_TIMEOUT_MS);
    const client = oauth2.initTokenClient({
      client_id: getWebClientId(),
      scope: GDRIVE_SCOPE,
      callback: (response) => {
        clearTimeout(timer);
        if (response.error || !response.access_token) {
          reject(new Error(response.error || "GDRIVE_AUTH_FAILED"));
          return;
        }
        if (response.scope && !response.scope.includes(GDRIVE_SCOPE)) {
          reject(new Error("GDRIVE_SCOPE_DENIED"));
          return;
        }
        const saved: SavedWebToken = {
          accessToken: response.access_token,
          expiresAt: Date.now() + Number(response.expires_in ?? 3600) * 1000,
        };
        ConfigService.setItem(WEB_TOKEN_KEY, JSON.stringify(saved));
        isExpiryNoticeShown = false;
        resolve(saved.accessToken);
      },
      error_callback: (error) => {
        clearTimeout(timer);
        reject(new Error(error.type || "GDRIVE_AUTH_FAILED"));
      },
    });
    const account = ConfigService.getItem(WEB_ACCOUNT_KEY) || "";
    client.requestAccessToken(account ? { prompt, login_hint: account } : { prompt });
  });
};

// Web access tokens last about an hour and there is no refresh token; an
// expired token is re-requested silently when Google allows it.
export const getBrowserAccessToken = async (): Promise<string> => {
  const token = getValidWebToken();
  if (token) return token;
  try {
    return await requestWebToken("");
  } catch (error) {
    const err = new Error("GDRIVE_AUTH_REQUIRED") as Error & { code?: string };
    err.code = "GDRIVE_AUTH_REQUIRED";
    throw err;
  }
};

const fetchWebEmail = async (token: string): Promise<string> => {
  try {
    const response = await fetch(
      "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)",
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!response.ok) return "";
    const about = await response.json();
    return about?.user?.emailAddress || "";
  } catch (error) {
    return "";
  }
};

// ---- both runtimes --------------------------------------------------------

export const connectGDrive = async (): Promise<GDriveAuthResult> => {
  if (!isGDriveConfigured()) return { ok: false, error: "GDRIVE_NOT_CONFIGURED" };
  if (isElectron) {
    return window.electronAPI.invoke<GDriveAuthResult>(
      "gdrive-auth-start",
      getDesktopClientConfig()
    );
  }
  try {
    const token = await requestWebToken("consent");
    const email = await fetchWebEmail(token);
    ConfigService.setItem(WEB_ACCOUNT_KEY, email || "connected");
    return { ok: true, email, persisted: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};

export const disconnectGDrive = async (): Promise<void> => {
  if (isElectron) {
    await window.electronAPI.invoke("gdrive-auth-signout");
    return;
  }
  const saved = readSavedWebToken();
  if (saved) {
    try {
      await loadGis();
      getGis()?.revoke(saved.accessToken);
    } catch (error) {
      console.warn("Could not revoke Google Drive token", error);
    }
  }
  ConfigService.removeItem(WEB_TOKEN_KEY);
  ConfigService.removeItem(WEB_ACCOUNT_KEY);
  ConfigService.removeItem("gdriveRootFolderId");
};

export const getGDriveStatus = async (): Promise<GDriveAuthStatus> => {
  if (isElectron) {
    return window.electronAPI.invoke<GDriveAuthStatus>("gdrive-auth-status");
  }
  const account = ConfigService.getItem(WEB_ACCOUNT_KEY) || "";
  return { connected: Boolean(account), email: account === "connected" ? "" : account };
};

// Stand-in for the Koodo-server-decrypted credentials that getCloudToken()
// returns for upstream data sources. Holds no secrets: desktop tokens stay in
// the main process, web tokens are fetched by the browser transport.
// null → the sync aborts; the reason is shown here, not by the caller.
export const getGDriveCloudConfig = async (): Promise<GDriveCloudConfig | null> => {
  const status = await getGDriveStatus();
  if (!status.connected) {
    toast.error(i18n.t("Google Drive is not connected, please connect it in Settings - Sync"), {
      id: "gdrive-status",
    });
    return null;
  }
  if (!isElectron) {
    try {
      await getBrowserAccessToken();
    } catch (error) {
      toast.error(
        i18n.t("Google Drive session expired, tap the sync button to reconnect"),
        { id: "gdrive-status" }
      );
      return null;
    }
  }
  return { service: GDRIVE_SERVICE, rootFolderName: GDRIVE_ROOT_FOLDER_NAME };
};

// Syncs that start on their own (page load, return to the tab, timer) can't
// renew an expired web token: without a click the browser blocks Google's
// popup. They skip instead, with one notice per expiry.
export const canAutoSyncGDrive = (): boolean => {
  if (isElectron || getValidWebToken()) return true;
  if (!isExpiryNoticeShown) {
    isExpiryNoticeShown = true;
    toast(i18n.t("Google Drive session expired, tap the sync button to reconnect"), {
      id: "gdrive-status",
    });
  }
  return false;
};

// Call first thing in a click handler (web) so an expired token can be
// renewed while the browser still treats the popup as user-initiated.
export const prepareGDriveSession = async (): Promise<void> => {
  if (isElectron) return;
  try {
    await getBrowserAccessToken();
  } catch (error) {
    console.warn("Google Drive token not renewed yet", error);
  }
};
