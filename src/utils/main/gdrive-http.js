// Minimal HTTPS client for the Google Drive integration (main process only).
// Uses Node's https module on purpose: it honors http(s).globalAgent, which
// main.js points at the system/user proxy (applyProxyToSession). Node's global
// fetch (undici) would ignore that agent.
const https = require("https");
const fs = require("fs");

const IDLE_TIMEOUT_MS = 60 * 1000;
const MAX_REDIRECTS = 3;
const TRUSTED_REDIRECT_HOSTS = [".googleapis.com", ".googleusercontent.com"];

class GDriveHttpError extends Error {
  constructor(status, body) {
    let message = `HTTP ${status}`;
    let reason = "";
    let errorCode = "";
    try {
      const parsed = JSON.parse(Buffer.from(body || "").toString("utf8"));
      const error = parsed && parsed.error;
      if (typeof error === "string") {
        // OAuth token endpoint style: {error: "invalid_grant", error_description}
        errorCode = error;
        message = parsed.error_description || error;
      } else if (error && typeof error === "object") {
        // Drive API style: {error: {code, message, errors: [{reason}], status}}
        reason =
          (Array.isArray(error.errors) && error.errors[0] && error.errors[0].reason) ||
          error.status ||
          "";
        message = error.message || message;
      }
    } catch (_) {
      // non-JSON body: keep the generic message
    }
    super(message);
    this.name = "GDriveHttpError";
    this.status = status;
    this.reason = reason;
    this.errorCode = errorCode;
  }
}

const isTrustedRedirect = (location) => {
  try {
    const target = new URL(location);
    return (
      target.protocol === "https:" &&
      TRUSTED_REDIRECT_HOSTS.some((suffix) => target.hostname.endsWith(suffix))
    );
  } catch (_) {
    return false;
  }
};

// send(method, url, {token, headers, body, filePath, contentLength})
// → {status, headers, body: Buffer}; rejects with GDriveHttpError on non-2xx.
// `body` (Buffer|string) is sent as-is; `filePath` streams a file as the body.
const send = (method, url, options = {}) =>
  new Promise((resolve, reject) => {
    const { token, headers = {}, body, filePath, contentLength } = options;
    const requestHeaders = { ...headers };
    if (token) requestHeaders.Authorization = `Bearer ${token}`;
    let payload = null;
    if (body !== undefined && body !== null) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
      requestHeaders["Content-Length"] = payload.length;
    } else if (filePath) {
      requestHeaders["Content-Length"] = contentLength;
    } else if (method !== "GET" && method !== "DELETE") {
      requestHeaders["Content-Length"] = 0;
    }
    const req = https.request(url, { method, headers: requestHeaders }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const status = res.statusCode || 0;
        const responseBody = Buffer.concat(chunks);
        if (status >= 200 && status < 300) {
          resolve({ status, headers: res.headers, body: responseBody });
        } else {
          reject(new GDriveHttpError(status, responseBody));
        }
      });
    });
    req.setTimeout(IDLE_TIMEOUT_MS, () =>
      req.destroy(new Error("Request timed out"))
    );
    req.on("error", reject);
    if (filePath) {
      const stream = fs.createReadStream(filePath);
      stream.on("error", (error) => req.destroy(error));
      stream.pipe(req);
    } else {
      if (payload) req.write(payload);
      req.end();
    }
  });

// download(url, {token, destPath, onProgress}) streams the response body to
// destPath and resolves with the byte count.
const download = (url, options = {}, redirects = 0) =>
  new Promise((resolve, reject) => {
    const { token, destPath, onProgress } = options;
    const req = https.request(
      url,
      { method: "GET", headers: token ? { Authorization: `Bearer ${token}` } : {} },
      (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;
        if (status >= 300 && status < 400 && location) {
          res.resume();
          if (redirects >= MAX_REDIRECTS || !isTrustedRedirect(location)) {
            reject(new GDriveHttpError(status, ""));
            return;
          }
          download(location, options, redirects + 1).then(resolve, reject);
          return;
        }
        if (status < 200 || status >= 300) {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () =>
            reject(new GDriveHttpError(status, Buffer.concat(chunks)))
          );
          return;
        }
        const output = fs.createWriteStream(destPath);
        let bytes = 0;
        res.on("data", (chunk) => {
          bytes += chunk.length;
          if (onProgress) onProgress(chunk.length);
        });
        res.on("error", (error) => {
          output.destroy();
          reject(error);
        });
        output.on("error", reject);
        output.on("finish", () => resolve(bytes));
        res.pipe(output);
      }
    );
    req.setTimeout(IDLE_TIMEOUT_MS, () =>
      req.destroy(new Error("Request timed out"))
    );
    req.on("error", reject);
    req.end();
  });

// postForm(url, params) → parsed JSON body (application/x-www-form-urlencoded).
const postForm = async (url, params) => {
  const response = await send("POST", url, {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  return JSON.parse(response.body.toString("utf8") || "{}");
};

module.exports = { GDriveHttpError, send, download, postForm };
