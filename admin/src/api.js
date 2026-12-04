/**
 * The dashboard's client for the API. Staff sign in with their CinCin email and password; the tokens
 * live in sessionStorage, so closing the tab signs out. An expired access token is refreshed once.
 */
const API_URL = (import.meta.env.VITE_API_URL || "http://localhost:4000").replace(/\/$/, "");
const KEY = "cincin-admin-tokens";

const readTokens = () => JSON.parse(sessionStorage.getItem(KEY) || "null");
const saveTokens = (tokens) => sessionStorage.setItem(KEY, JSON.stringify(tokens));
export const clearTokens = () => sessionStorage.removeItem(KEY);
export const hasTokens = () => Boolean(readTokens());

export class ApiError extends Error {
  constructor(status, body) {
    const detail = body?.details?.map?.((d) => d.message).join("; ");
    super(detail || body?.message || body?.error || `Request failed (${status})`);
    this.status = status;
    this.body = body;
  }
}

async function send(method, path, body, token) {
  const res = await fetch(`${API_URL}/api${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { error: text }; }
  return { status: res.status, body: parsed };
}

let refreshing = null;
async function refresh() {
  const tokens = readTokens();
  if (!tokens?.refreshToken) return false;
  refreshing ||= send("POST", "/auth/refresh", { refreshToken: tokens.refreshToken }).finally(() => { refreshing = null; });
  const res = await refreshing;
  if (res.status !== 200) return false;
  saveTokens(res.body);
  return true;
}

let onSignedOut = () => {};
export const setOnSignedOut = (fn) => { onSignedOut = fn; };

export async function request(method, path, body) {
  let res = await send(method, path, body, readTokens()?.accessToken);
  if (res.status === 401 && (await refresh())) res = await send(method, path, body, readTokens()?.accessToken);
  if (res.status === 401) {
    clearTokens();
    onSignedOut();
  }
  if (res.status >= 400) throw new ApiError(res.status, res.body);
  return res.body;
}

export const api = {
  get: (path) => request("GET", path),
  post: (path, body = {}) => request("POST", path, body),
  put: (path, body) => request("PUT", path, body),
  patch: (path, body) => request("PATCH", path, body),
  del: (path) => request("DELETE", path),
};

export async function signIn(email, password) {
  const res = await send("POST", "/auth/login", { email: email.trim().toLowerCase(), password });
  if (res.status !== 200) throw new ApiError(res.status, res.body);
  saveTokens({ accessToken: res.body.accessToken, refreshToken: res.body.refreshToken });
  try {
    return (await api.get("/admin/me")).staff;
  } catch (err) {
    await signOut();
    throw err.status === 403 ? new Error("This account doesn't have staff access.") : err;
  }
}

export async function signOut() {
  const token = readTokens()?.accessToken;
  clearTokens();
  if (token) await send("POST", "/auth/logout", {}, token).catch(() => {});
}
