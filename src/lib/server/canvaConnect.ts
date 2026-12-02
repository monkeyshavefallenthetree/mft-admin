import crypto from "node:crypto";
import {
  verifyAdminAiRequest,
  type AdminAiAuthResult,
} from "@/lib/server/adminAiAuth";
import {
  classifyCanvaApiError,
  extractCanvaDesignIdFromUrl,
  inferCanvaVaultMetadata,
  sanitizeCanvaHttpUrl,
  toCanonicalCanvaDesignUrl,
  type CanvaDesignItem,
  type CanvaFolderItem,
  type ClassifiedCanvaError,
} from "@/lib/admin/canvaMetadata";

export {
  classifyCanvaApiError,
  extractCanvaDesignIdFromUrl,
  inferCanvaVaultMetadata,
  toCanonicalCanvaDesignUrl,
  type CanvaDesignItem,
  type CanvaFolderItem,
  type ClassifiedCanvaError,
};

export const CANVA_OAUTH_AUTHORIZE_URL = "https://www.canva.com/api/oauth/authorize";
export const CANVA_REST_BASE_URL = "https://api.canva.com/rest/v1";
export const CANVA_SCOPES = [
  "design:meta:read",
  "folder:read",
  "profile:read",
] as const;

export const CANVA_OAUTH_STATE_COOKIE = "mft_canva_oauth_state";
export const CANVA_SESSION_COOKIE = "mft_canva_session";
export const OAUTH_STATE_MAX_AGE_SEC = 600;
export const SESSION_MAX_AGE_SEC = 2_592_000; // 30 days
const TOKEN_REFRESH_LEEWAY_MS = 60_000;

export interface CanvaConfig {
  configured: boolean;
  clientId: string | null;
  clientSecret: string | null;
  cookieSecret: string | null;
  redirectUriOverride: string | null;
}

export interface CanvaOAuthStatePayload {
  state: string;
  codeVerifier: string;
  uid: string;
  returnTo: string;
  redirectUri: string;
  createdAtMs: number;
}

export interface CanvaSessionPayload {
  uid: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAtMs: number;
  displayName: string | null;
  canvaUserId: string | null;
  teamId: string | null;
}

export interface CanvaHandlerDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  nowMs?: number;
}

export interface CanvaHandlerResult {
  status: number;
  body?: unknown;
  redirectUrl?: string;
  cookies?: string[];
}

export class CanvaApiError extends Error {
  readonly classified: ClassifiedCanvaError;

  constructor(classified: ClassifiedCanvaError) {
    super(classified.message);
    this.name = "CanvaApiError";
    this.classified = classified;
  }
}

/* -------------------------------------------------------------------------- */
/* PKCE & AES-256-GCM Encrypted Cookies                                       */
/* -------------------------------------------------------------------------- */

/**
 * Computes the S256 PKCE `code_challenge` from a `code_verifier`.
 */
export function computePkceChallenge(verifier: string): string {
  return crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
}

/**
 * Generates a high-entropy PKCE verifier (86 chars base64url) and S256 challenge.
 */
export function generatePkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
  method: "S256";
} {
  const codeVerifier = crypto.randomBytes(64).toString("base64url");
  return {
    codeVerifier,
    codeChallenge: computePkceChallenge(codeVerifier),
    method: "S256",
  };
}

function deriveCookieAesKey(secret: string): Buffer {
  return crypto.createHash("sha256").update(secret, "utf8").digest();
}

/**
 * Encrypts a JSON-serializable payload with AES-256-GCM using SHA-256(secret).
 */
export function encryptCanvaCookieValue(payload: unknown, secret: string): string {
  const cleanSecret = secret.trim();
  if (!cleanSecret) {
    throw new Error("Missing Canva cookie encryption secret.");
  }
  const key = deriveCookieAesKey(cleanSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${authTag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

/**
 * Decrypts and authenticates an AES-256-GCM cookie token, returning `null` if invalid or tampered.
 */
export function decryptCanvaCookieValue<T>(token: string, secret: string): T | null {
  const cleanSecret = secret.trim();
  if (!cleanSecret || !token) return null;

  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;

  try {
    const iv = Buffer.from(parts[1], "base64url");
    const authTag = Buffer.from(parts[2], "base64url");
    const ciphertext = Buffer.from(parts[3], "base64url");
    if (iv.length !== 12 || authTag.length !== 16) return null;

    const key = deriveCookieAesKey(cleanSecret);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(decrypted.toString("utf8")) as T;
  } catch {
    return null;
  }
}

export function parseCookieHeader(
  cookieHeader: string | null | undefined,
): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;

  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const rawVal = part.slice(eqIndex + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

function getHeader(
  headers: Headers | Record<string, string | undefined> | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string") {
      return v;
    }
  }
  return null;
}

function firstHeaderToken(raw: string | null): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim();
  return first || null;
}

export function isSecureCookieContext(
  reqUrl: string,
  headers?: Headers | Record<string, string | undefined>,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const fwdProto = firstHeaderToken(getHeader(headers, "x-forwarded-proto"))?.toLowerCase();
  if (fwdProto === "https") return true;
  try {
    if (new URL(reqUrl).protocol === "https:") return true;
  } catch {
    // ignore malformed URL
  }
  return env.NODE_ENV === "production";
}

export function serializeCanvaCookie(
  name: string,
  value: string,
  opts: { maxAge: number; secure: boolean },
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(opts.maxAge))}`,
  ];
  if (opts.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function clearCanvaCookie(name: string, secure: boolean): string {
  return serializeCanvaCookie(name, "", { maxAge: 0, secure });
}

/* -------------------------------------------------------------------------- */
/* Configuration, Redirect URI & Open-Redirect Guard                          */
/* -------------------------------------------------------------------------- */

/**
 * Reads `CANVA_CLIENT_ID`, `CANVA_CLIENT_SECRET`, `CANVA_SESSION_SECRET`, and `CANVA_REDIRECT_URI`
 * strictly from environment variables (defaults to `process.env`).
 */
export function resolveCanvaConfig(
  env: Record<string, string | undefined> = process.env,
): CanvaConfig {
  const clientId = env.CANVA_CLIENT_ID?.trim() || null;
  const clientSecret = env.CANVA_CLIENT_SECRET?.trim() || null;
  const cookieSecret = env.CANVA_SESSION_SECRET?.trim() || clientSecret || null;
  const redirectUriOverride = env.CANVA_REDIRECT_URI?.trim() || null;

  return {
    configured: Boolean(clientId && clientSecret),
    clientId,
    clientSecret,
    cookieSecret,
    redirectUriOverride,
  };
}

function normalizeLoopbackOrigin(origin: string): string {
  return origin.replace(/^http:\/\/localhost(?=(?::\d+)?(?:\/|$))/i, "http://127.0.0.1");
}

/**
 * Computes the Canva OAuth callback URI. Uses `CANVA_REDIRECT_URI` if set; otherwise derives
 * `${origin}/api/canva/callback` and normalizes `http://localhost` to `http://127.0.0.1`
 * per Canva Connect OAuth redirect rules.
 */
export function resolveCanvaRedirectUri(
  reqUrl: string,
  headers?: Headers | Record<string, string | undefined>,
  env: Record<string, string | undefined> = process.env,
): string {
  const override = env.CANVA_REDIRECT_URI?.trim();
  if (override) {
    return normalizeLoopbackOrigin(override);
  }

  let parsedReq: URL | null = null;
  try {
    parsedReq = new URL(reqUrl);
  } catch {
    parsedReq = null;
  }

  const fwdHost = firstHeaderToken(getHeader(headers, "x-forwarded-host"));
  const hostHeader = fwdHost ?? firstHeaderToken(getHeader(headers, "host"));
  const fwdProto = firstHeaderToken(getHeader(headers, "x-forwarded-proto"));

  let origin: string;
  if (hostHeader) {
    const fallbackProto =
      parsedReq?.protocol.replace(":", "") ||
      (hostHeader.startsWith("127.0.0.1") || hostHeader.startsWith("localhost")
        ? "http"
        : "https");
    const proto = fwdProto === "http" || fwdProto === "https" ? fwdProto : fallbackProto;
    origin = `${proto}://${hostHeader}`;
  } else if (parsedReq) {
    origin = parsedReq.origin;
  } else {
    origin = "http://127.0.0.1:3000";
  }

  const normalizedOrigin = normalizeLoopbackOrigin(origin.replace(/\/+$/, ""));
  return `${normalizedOrigin}/api/canva/callback`;
}

/**
 * Enforces strictly relative redirect targets starting with `/` and NOT `//` or backslashes,
 * preventing open-redirect vulnerabilities on OAuth return paths.
 */
export function sanitizeSafeReturnPath(
  raw: unknown,
  fallback = "/admin/projects",
): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (!trimmed.startsWith("/")) return fallback;
  if (trimmed.startsWith("//")) return fallback;
  if (trimmed.includes("\\") || /[\r\n\0]/.test(trimmed)) return fallback;

  try {
    const parsed = new URL(trimmed, "https://mft.invalid");
    if (parsed.origin !== "https://mft.invalid") return fallback;
    if (!parsed.pathname.startsWith("/") || parsed.pathname.startsWith("//")) {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

/* -------------------------------------------------------------------------- */
/* Canva REST API Client                                                      */
/* -------------------------------------------------------------------------- */

export function buildCanvaAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scopes?: readonly string[];
}): string {
  const url = new URL(CANVA_OAUTH_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", (params.scopes ?? CANVA_SCOPES).join(" "));
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  return url.toString();
}

function buildBasicAuthHeader(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64")}`;
}

async function readCanvaJsonOrText(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function toMsTimestamp(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      return num < 1e12 ? num * 1000 : num;
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
}

export interface CanvaTokenResult {
  accessToken: string;
  refreshToken: string | null;
  expiresAtMs: number;
  scope: string | null;
}

/**
 * Exchanges an OAuth authorization code + PKCE code verifier for Canva access/refresh tokens.
 */
export async function exchangeCanvaCode(params: {
  clientId: string;
  clientSecret: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<CanvaTokenResult> {
  const fetchFn = params.fetchImpl ?? fetch;
  const nowMs = params.nowMs ?? Date.now();
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    code_verifier: params.codeVerifier,
    redirect_uri: params.redirectUri,
  });

  const res = await fetchFn(`${CANVA_REST_BASE_URL}/oauth/token`, {
    method: "POST",
    headers: {
      Authorization: buildBasicAuthHeader(params.clientId, params.clientSecret),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });

  const payload = await readCanvaJsonOrText(res);
  if (!res.ok) {
    throw new CanvaApiError(classifyCanvaApiError(res.status, payload));
  }

  const obj = (payload ?? {}) as Record<string, unknown>;
  const accessToken = typeof obj.access_token === "string" ? obj.access_token : "";
  if (!accessToken) {
    throw new CanvaApiError({
      code: "canva_api_error",
      status: 502,
      message: "Canva token exchange did not return an access token.",
    });
  }

  const expiresInSec =
    typeof obj.expires_in === "number" && Number.isFinite(obj.expires_in)
      ? obj.expires_in
      : 14_400;

  return {
    accessToken,
    refreshToken: typeof obj.refresh_token === "string" ? obj.refresh_token : null,
    expiresAtMs: nowMs + expiresInSec * 1000,
    scope: typeof obj.scope === "string" ? obj.scope : null,
  };
}

/**
 * Refreshes an expiring Canva OAuth access token using the stored refresh token.
 */
export async function refreshCanvaToken(params: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<CanvaTokenResult> {
  const fetchFn = params.fetchImpl ?? fetch;
  const nowMs = params.nowMs ?? Date.now();
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: params.refreshToken,
  });

  const res = await fetchFn(`${CANVA_REST_BASE_URL}/oauth/token`, {
    method: "POST",
    headers: {
      Authorization: buildBasicAuthHeader(params.clientId, params.clientSecret),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });

  const payload = await readCanvaJsonOrText(res);
  if (!res.ok) {
    throw new CanvaApiError(classifyCanvaApiError(res.status, payload));
  }

  const obj = (payload ?? {}) as Record<string, unknown>;
  const accessToken = typeof obj.access_token === "string" ? obj.access_token : "";
  if (!accessToken) {
    throw new CanvaApiError({
      code: "unauthorized",
      status: 401,
      message: "Canva token refresh failed to issue a new access token.",
    });
  }

  const expiresInSec =
    typeof obj.expires_in === "number" && Number.isFinite(obj.expires_in)
      ? obj.expires_in
      : 14_400;

  return {
    accessToken,
    refreshToken:
      typeof obj.refresh_token === "string" && obj.refresh_token.trim()
        ? obj.refresh_token
        : params.refreshToken,
    expiresAtMs: nowMs + expiresInSec * 1000,
    scope: typeof obj.scope === "string" ? obj.scope : null,
  };
}

export async function canvaGetProfile(params: {
  accessToken: string;
  fetchImpl?: typeof fetch;
}): Promise<{
  displayName: string | null;
  canvaUserId: string | null;
  teamId: string | null;
}> {
  const fetchFn = params.fetchImpl ?? fetch;
  const res = await fetchFn(`${CANVA_REST_BASE_URL}/users/me/profile`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
    },
  });

  const payload = await readCanvaJsonOrText(res);
  if (!res.ok) {
    throw new CanvaApiError(classifyCanvaApiError(res.status, payload));
  }

  const obj = (payload ?? {}) as Record<string, unknown>;
  const profile =
    obj.profile && typeof obj.profile === "object"
      ? (obj.profile as Record<string, unknown>)
      : obj;

  const displayName =
    typeof profile.display_name === "string" && profile.display_name.trim()
      ? profile.display_name.trim()
      : null;
  const canvaUserId =
    typeof profile.user_id === "string"
      ? profile.user_id
      : typeof obj.user_id === "string"
        ? obj.user_id
        : null;
  const teamId =
    typeof profile.team_id === "string"
      ? profile.team_id
      : typeof obj.team_id === "string"
        ? obj.team_id
        : null;

  return { displayName, canvaUserId, teamId };
}

function normalizeRawDesign(
  raw: Record<string, unknown>,
  folderPath?: string | string[] | null,
): CanvaDesignItem | null {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const urls =
    raw.urls && typeof raw.urls === "object"
      ? (raw.urls as { edit_url?: string | null; view_url?: string | null })
      : null;
  const canonicalUrl = toCanonicalCanvaDesignUrl(id, urls);
  if (!canonicalUrl) return null;

  const title =
    typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "Untitled Design";
  const thumbnailObj =
    raw.thumbnail && typeof raw.thumbnail === "object"
      ? (raw.thumbnail as Record<string, unknown>)
      : null;
  const ownerObj =
    raw.owner && typeof raw.owner === "object"
      ? (raw.owner as Record<string, unknown>)
      : null;

  const createdAtMs = toMsTimestamp(raw.created_at);
  const updatedAtMs = toMsTimestamp(raw.updated_at) ?? createdAtMs;

  return {
    id,
    title,
    canonicalUrl,
    editUrl: sanitizeCanvaHttpUrl(urls?.edit_url) ?? canonicalUrl,
    viewUrl: sanitizeCanvaHttpUrl(urls?.view_url),
    thumbnailUrl: sanitizeCanvaHttpUrl(thumbnailObj?.url),
    createdAtMs,
    updatedAtMs,
    pageCount:
      typeof raw.page_count === "number" && Number.isFinite(raw.page_count)
        ? raw.page_count
        : null,
    ownerName:
      typeof ownerObj?.display_name === "string" && ownerObj.display_name.trim()
        ? ownerObj.display_name.trim()
        : null,
    suggested: inferCanvaVaultMetadata({
      title,
      folderPath,
      updatedAtMs,
    }),
  };
}

export async function canvaSearchDesigns(params: {
  accessToken: string;
  query?: string;
  continuation?: string;
  sortBy?: string;
  folderPath?: string | string[] | null;
  fetchImpl?: typeof fetch;
}): Promise<{ items: CanvaDesignItem[]; continuation: string | null }> {
  const fetchFn = params.fetchImpl ?? fetch;
  const url = new URL(`${CANVA_REST_BASE_URL}/designs`);
  url.searchParams.set("ownership", "any");
  if (params.query?.trim()) {
    url.searchParams.set("query", params.query.trim());
  }
  if (params.continuation?.trim()) {
    url.searchParams.set("continuation", params.continuation.trim());
  }
  url.searchParams.set("sort_by", params.sortBy?.trim() || "modified_descending");

  const res = await fetchFn(url.toString(), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
    },
  });

  const payload = await readCanvaJsonOrText(res);
  if (!res.ok) {
    throw new CanvaApiError(classifyCanvaApiError(res.status, payload));
  }

  const obj = (payload ?? {}) as Record<string, unknown>;
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const items: CanvaDesignItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object") continue;
    const normalized = normalizeRawDesign(
      entry as Record<string, unknown>,
      params.folderPath,
    );
    if (normalized) items.push(normalized);
  }

  return {
    items,
    continuation: typeof obj.continuation === "string" ? obj.continuation : null,
  };
}

export async function canvaListFolderItems(params: {
  accessToken: string;
  folderId?: string;
  continuation?: string;
  folderPath?: string | string[] | null;
  fetchImpl?: typeof fetch;
}): Promise<{
  folderId: string;
  folders: CanvaFolderItem[];
  designs: CanvaDesignItem[];
  continuation: string | null;
}> {
  const fetchFn = params.fetchImpl ?? fetch;
  const folderId = params.folderId?.trim() || "root";
  const url = new URL(
    `${CANVA_REST_BASE_URL}/folders/${encodeURIComponent(folderId)}/items`,
  );
  url.searchParams.set("item_types", "folder,design");
  if (params.continuation?.trim()) {
    url.searchParams.set("continuation", params.continuation.trim());
  }

  const res = await fetchFn(url.toString(), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
    },
  });

  const payload = await readCanvaJsonOrText(res);
  if (!res.ok) {
    throw new CanvaApiError(classifyCanvaApiError(res.status, payload));
  }

  const obj = (payload ?? {}) as Record<string, unknown>;
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const folders: CanvaFolderItem[] = [];
  const designs: CanvaDesignItem[] = [];

  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const itemType = typeof rec.type === "string" ? rec.type.toLowerCase() : "";

    if (itemType === "folder" || (!itemType && rec.folder)) {
      const folderObj =
        rec.folder && typeof rec.folder === "object"
          ? (rec.folder as Record<string, unknown>)
          : rec;
      const fid = typeof folderObj.id === "string" ? folderObj.id.trim() : "";
      if (!fid) continue;
      const thumbObj =
        folderObj.thumbnail && typeof folderObj.thumbnail === "object"
          ? (folderObj.thumbnail as Record<string, unknown>)
          : null;
      folders.push({
        id: fid,
        name:
          typeof folderObj.name === "string" && folderObj.name.trim()
            ? folderObj.name.trim()
            : "Untitled Folder",
        thumbnailUrl: sanitizeCanvaHttpUrl(thumbObj?.url),
        createdAtMs: toMsTimestamp(folderObj.created_at),
        updatedAtMs: toMsTimestamp(folderObj.updated_at),
      });
      continue;
    }

    if (itemType === "design" || (!itemType && (rec.design || rec.id))) {
      const designObj =
        rec.design && typeof rec.design === "object"
          ? (rec.design as Record<string, unknown>)
          : rec;
      const normalized = normalizeRawDesign(designObj, params.folderPath);
      if (normalized) designs.push(normalized);
    }
  }

  return {
    folderId,
    folders,
    designs,
    continuation: typeof obj.continuation === "string" ? obj.continuation : null,
  };
}

/* -------------------------------------------------------------------------- */
/* Testable HTTP Route Handlers                                               */
/* -------------------------------------------------------------------------- */

async function requireCanvaVaultAdmin(
  req: Request,
  deps?: CanvaHandlerDeps,
): Promise<
  | { ok: true; auth: Extract<AdminAiAuthResult, { ok: true }> }
  | { ok: false; result: CanvaHandlerResult }
> {
  const auth = await verifyAdminAiRequest(req.headers.get("authorization"), {
    fetchImpl: deps?.fetchImpl,
    env: deps?.env,
  });
  if (!auth.ok) {
    return {
      ok: false,
      result: {
        status: auth.status,
        body: { error: auth.error, code: auth.status === 401 ? "unauthorized" : "forbidden" },
      },
    };
  }
  if (auth.role === "hr_admin") {
    return {
      ok: false,
      result: {
        status: 403,
        body: {
          error: "Forbidden: Canva Vault import is restricted to Operations & Super Admin.",
          code: "forbidden",
        },
      },
    };
  }
  return { ok: true, auth };
}

function readDecryptedCookie<T>(
  req: Request,
  cookieName: string,
  cookieSecret: string | null,
): T | null {
  if (!cookieSecret) return null;
  const cookies = parseCookieHeader(req.headers.get("cookie"));
  const raw = cookies[cookieName];
  if (!raw) return null;
  return decryptCanvaCookieValue<T>(raw, cookieSecret);
}

async function ensureFreshSession(params: {
  session: CanvaSessionPayload;
  config: CanvaConfig;
  secureCookie: boolean;
  fetchImpl?: typeof fetch;
  nowMs: number;
}): Promise<{ session: CanvaSessionPayload; updatedCookie: string | null }> {
  if (params.session.expiresAtMs > params.nowMs + TOKEN_REFRESH_LEEWAY_MS) {
    return { session: params.session, updatedCookie: null };
  }
  if (!params.session.refreshToken || !params.config.clientId || !params.config.clientSecret) {
    throw new CanvaApiError({
      code: "unauthorized",
      status: 401,
      message: "Your Canva session has expired. Please reconnect your Canva account.",
    });
  }

  const refreshed = await refreshCanvaToken({
    clientId: params.config.clientId,
    clientSecret: params.config.clientSecret,
    refreshToken: params.session.refreshToken,
    fetchImpl: params.fetchImpl,
    nowMs: params.nowMs,
  });

  const updatedSession: CanvaSessionPayload = {
    ...params.session,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken ?? params.session.refreshToken,
    expiresAtMs: refreshed.expiresAtMs,
  };

  const encrypted = encryptCanvaCookieValue(
    updatedSession,
    params.config.cookieSecret ?? params.config.clientSecret,
  );

  return {
    session: updatedSession,
    updatedCookie: serializeCanvaCookie(CANVA_SESSION_COOKIE, encrypted, {
      maxAge: SESSION_MAX_AGE_SEC,
      secure: params.secureCookie,
    }),
  };
}

/**
 * GET `/api/canva/status` — reports server configuration status & per-admin Canva connection.
 * Never returns client secrets or Canva access/refresh tokens.
 */
export async function handleCanvaStatusGet(
  req: Request,
  deps?: CanvaHandlerDeps,
): Promise<CanvaHandlerResult> {
  const authCheck = await requireCanvaVaultAdmin(req, deps);
  if (!authCheck.ok) return authCheck.result;

  const env = deps?.env ?? process.env;
  const nowMs = deps?.nowMs ?? Date.now();
  const config = resolveCanvaConfig(env);
  const redirectUri = resolveCanvaRedirectUri(req.url, req.headers, env);
  const secure = isSecureCookieContext(req.url, req.headers, env);

  if (!config.configured) {
    return {
      status: 200,
      body: {
        configured: false,
        connected: false,
        redirectUri,
        scopes: CANVA_SCOPES,
        requiredEnv: ["CANVA_CLIENT_ID", "CANVA_CLIENT_SECRET"],
      },
    };
  }

  const session = readDecryptedCookie<CanvaSessionPayload>(
    req,
    CANVA_SESSION_COOKIE,
    config.cookieSecret,
  );

  if (!session || session.uid !== authCheck.auth.uid) {
    return {
      status: 200,
      body: {
        configured: true,
        connected: false,
        redirectUri,
        scopes: CANVA_SCOPES,
      },
    };
  }

  try {
    const ensured = await ensureFreshSession({
      session,
      config,
      secureCookie: secure,
      fetchImpl: deps?.fetchImpl,
      nowMs,
    });

    return {
      status: 200,
      cookies: ensured.updatedCookie ? [ensured.updatedCookie] : undefined,
      body: {
        configured: true,
        connected: true,
        displayName: ensured.session.displayName,
        canvaUserId: ensured.session.canvaUserId,
        expiresAtMs: ensured.session.expiresAtMs,
        redirectUri,
        scopes: CANVA_SCOPES,
      },
    };
  } catch (err) {
    const classified =
      err instanceof CanvaApiError
        ? err.classified
        : {
            code: "unauthorized" as const,
            status: 401,
            message: "Your Canva session has expired.",
          };
    return {
      status: 200,
      cookies:
        classified.code === "unauthorized"
          ? [clearCanvaCookie(CANVA_SESSION_COOKIE, secure)]
          : undefined,
      body: {
        configured: true,
        connected: false,
        sessionExpired: classified.code === "unauthorized",
        error: classified.message,
        errorCode: classified.code,
        redirectUri,
        scopes: CANVA_SCOPES,
      },
    };
  }
}

/**
 * POST `/api/canva/connect` — creates PKCE + encrypted OAuth state cookie and returns `authorizeUrl`.
 */
export async function handleCanvaConnectPost(
  req: Request,
  deps?: CanvaHandlerDeps,
): Promise<CanvaHandlerResult> {
  const authCheck = await requireCanvaVaultAdmin(req, deps);
  if (!authCheck.ok) return authCheck.result;

  const env = deps?.env ?? process.env;
  const nowMs = deps?.nowMs ?? Date.now();
  const config = resolveCanvaConfig(env);
  const redirectUri = resolveCanvaRedirectUri(req.url, req.headers, env);
  const secure = isSecureCookieContext(req.url, req.headers, env);

  if (!config.configured || !config.clientId || !config.cookieSecret) {
    return {
      status: 503,
      body: {
        error: "Canva Connect API is not configured on the server yet.",
        code: "not_configured",
        redirectUri,
      },
    };
  }

  let rawReturnTo: unknown;
  try {
    const rawBody = await req.text();
    if (rawBody.trim()) {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      rawReturnTo = parsed.returnTo;
    }
  } catch {
    rawReturnTo = undefined;
  }

  const returnTo = sanitizeSafeReturnPath(rawReturnTo, "/admin/projects");
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const state = crypto.randomBytes(24).toString("base64url");

  const statePayload: CanvaOAuthStatePayload = {
    state,
    codeVerifier,
    uid: authCheck.auth.uid,
    returnTo,
    redirectUri,
    createdAtMs: nowMs,
  };

  const encryptedState = encryptCanvaCookieValue(statePayload, config.cookieSecret);
  const authorizeUrl = buildCanvaAuthorizeUrl({
    clientId: config.clientId,
    redirectUri,
    codeChallenge,
    state,
    scopes: CANVA_SCOPES,
  });

  return {
    status: 200,
    cookies: [
      serializeCanvaCookie(CANVA_OAUTH_STATE_COOKIE, encryptedState, {
        maxAge: OAUTH_STATE_MAX_AGE_SEC,
        secure,
      }),
    ],
    body: {
      authorizeUrl,
      redirectUri,
      returnTo,
    },
  };
}

function appendReturnQuery(
  safePath: string,
  key: "canva" | "canva_error",
  value: string,
): string {
  const url = new URL(safePath, "https://mft.invalid");
  url.searchParams.delete(key === "canva" ? "canva_error" : "canva");
  url.searchParams.set(key, value);
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * GET `/api/canva/callback` — validates encrypted state cookie, exchanges PKCE code for tokens,
 * loads Canva profile, sets encrypted `mft_canva_session`, and redirects safely to `returnTo`.
 */
export async function handleCanvaCallbackGet(
  req: Request,
  deps?: CanvaHandlerDeps,
): Promise<CanvaHandlerResult> {
  const env = deps?.env ?? process.env;
  const nowMs = deps?.nowMs ?? Date.now();
  const config = resolveCanvaConfig(env);
  const secure = isSecureCookieContext(req.url, req.headers, env);
  const clearStateCookie = clearCanvaCookie(CANVA_OAUTH_STATE_COOKIE, secure);

  const url = new URL(req.url);
  const oauthError = url.searchParams.get("error")?.trim() || null;
  const oauthErrorDescription = url.searchParams.get("error_description")?.trim() || null;
  const code = url.searchParams.get("code")?.trim() || null;
  const returnedState = url.searchParams.get("state")?.trim() || null;

  const oauthState = readDecryptedCookie<CanvaOAuthStatePayload>(
    req,
    CANVA_OAUTH_STATE_COOKIE,
    config.cookieSecret,
  );
  const returnTo = sanitizeSafeReturnPath(oauthState?.returnTo, "/admin/projects");

  if (!config.configured || !config.clientId || !config.clientSecret || !config.cookieSecret) {
    return {
      status: 302,
      redirectUrl: appendReturnQuery(
        returnTo,
        "canva_error",
        "Canva Connect API is not configured on the server.",
      ),
      cookies: [clearStateCookie],
    };
  }

  if (oauthError) {
    const classified = classifyCanvaApiError(
      oauthError === "access_denied" ? 403 : 400,
      { error: oauthError, error_description: oauthErrorDescription },
    );
    const msg =
      oauthError === "access_denied" && !oauthErrorDescription
        ? "Canva authorization was cancelled or denied."
        : classified.message;
    return {
      status: 302,
      redirectUrl: appendReturnQuery(returnTo, "canva_error", msg),
      cookies: [clearStateCookie],
    };
  }

  if (!oauthState) {
    return {
      status: 302,
      redirectUrl: appendReturnQuery(
        returnTo,
        "canva_error",
        "Canva login state expired or missing. Please click Connect Canva Account again.",
      ),
      cookies: [clearStateCookie],
    };
  }

  if (nowMs - oauthState.createdAtMs > OAUTH_STATE_MAX_AGE_SEC * 1000) {
    return {
      status: 302,
      redirectUrl: appendReturnQuery(
        returnTo,
        "canva_error",
        "Canva login state expired. Please try connecting again.",
      ),
      cookies: [clearStateCookie],
    };
  }

  if (!code || !returnedState || returnedState !== oauthState.state) {
    return {
      status: 302,
      redirectUrl: appendReturnQuery(
        returnTo,
        "canva_error",
        "Invalid Canva OAuth state returned. Please try again.",
      ),
      cookies: [clearStateCookie],
    };
  }

  try {
    const tokenRes = await exchangeCanvaCode({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      code,
      codeVerifier: oauthState.codeVerifier,
      redirectUri: oauthState.redirectUri,
      fetchImpl: deps?.fetchImpl,
      nowMs,
    });

    let displayName: string | null = null;
    let canvaUserId: string | null = null;
    let teamId: string | null = null;

    try {
      const profile = await canvaGetProfile({
        accessToken: tokenRes.accessToken,
        fetchImpl: deps?.fetchImpl,
      });
      displayName = profile.displayName;
      canvaUserId = profile.canvaUserId;
      teamId = profile.teamId;
    } catch (profileErr) {
      if (
        profileErr instanceof CanvaApiError &&
        profileErr.classified.code === "api_inactive_or_credits"
      ) {
        throw profileErr;
      }
      displayName = "Canva Account";
    }

    const sessionPayload: CanvaSessionPayload = {
      uid: oauthState.uid,
      accessToken: tokenRes.accessToken,
      refreshToken: tokenRes.refreshToken,
      expiresAtMs: tokenRes.expiresAtMs,
      displayName: displayName ?? "Canva Account",
      canvaUserId,
      teamId,
    };

    const encryptedSession = encryptCanvaCookieValue(sessionPayload, config.cookieSecret);

    return {
      status: 302,
      redirectUrl: appendReturnQuery(returnTo, "canva", "connected"),
      cookies: [
        clearStateCookie,
        serializeCanvaCookie(CANVA_SESSION_COOKIE, encryptedSession, {
          maxAge: SESSION_MAX_AGE_SEC,
          secure,
        }),
      ],
    };
  } catch (err) {
    const msg =
      err instanceof CanvaApiError
        ? err.classified.message
        : err instanceof Error
          ? err.message
          : "Canva authorization failed.";
    return {
      status: 302,
      redirectUrl: appendReturnQuery(returnTo, "canva_error", msg),
      cookies: [clearStateCookie],
    };
  }
}

/**
 * POST `/api/canva/disconnect` — clears the current admin's encrypted Canva cookies.
 */
export async function handleCanvaDisconnectPost(
  req: Request,
  deps?: CanvaHandlerDeps,
): Promise<CanvaHandlerResult> {
  const authCheck = await requireCanvaVaultAdmin(req, deps);
  if (!authCheck.ok) return authCheck.result;

  const env = deps?.env ?? process.env;
  const secure = isSecureCookieContext(req.url, req.headers, env);

  return {
    status: 200,
    cookies: [
      clearCanvaCookie(CANVA_SESSION_COOKIE, secure),
      clearCanvaCookie(CANVA_OAUTH_STATE_COOKIE, secure),
    ],
    body: {
      ok: true,
      connected: false,
    },
  };
}

/**
 * GET `/api/canva/search` — searches Canva designs (`mode=designs`) or browses folders
 * (`mode=folders`, default `folderId=root`), refreshing expiring tokens transparently.
 */
export async function handleCanvaSearchGet(
  req: Request,
  deps?: CanvaHandlerDeps,
): Promise<CanvaHandlerResult> {
  const authCheck = await requireCanvaVaultAdmin(req, deps);
  if (!authCheck.ok) return authCheck.result;

  const env = deps?.env ?? process.env;
  const nowMs = deps?.nowMs ?? Date.now();
  const config = resolveCanvaConfig(env);
  const secure = isSecureCookieContext(req.url, req.headers, env);

  if (!config.configured) {
    return {
      status: 503,
      body: {
        error: "Canva Connect API is not configured on the server yet.",
        code: "not_configured",
      },
    };
  }

  const session = readDecryptedCookie<CanvaSessionPayload>(
    req,
    CANVA_SESSION_COOKIE,
    config.cookieSecret,
  );

  if (!session || session.uid !== authCheck.auth.uid) {
    return {
      status: 401,
      body: {
        error: "Canva account is not connected for this admin user.",
        code: "not_connected",
      },
    };
  }

  let activeSession = session;
  let updatedCookie: string | null = null;

  try {
    const ensured = await ensureFreshSession({
      session,
      config,
      secureCookie: secure,
      fetchImpl: deps?.fetchImpl,
      nowMs,
    });
    activeSession = ensured.session;
    updatedCookie = ensured.updatedCookie;
  } catch (err) {
    const classified =
      err instanceof CanvaApiError
        ? err.classified
        : {
            code: "unauthorized" as const,
            status: 401,
            message: "Your Canva session expired. Please reconnect.",
          };
    return {
      status: classified.status,
      cookies:
        classified.code === "unauthorized"
          ? [clearCanvaCookie(CANVA_SESSION_COOKIE, secure)]
          : undefined,
      body: {
        error: classified.message,
        code: classified.code,
      },
    };
  }

  const reqUrl = new URL(req.url);
  const mode = reqUrl.searchParams.get("mode")?.trim().toLowerCase() === "folders"
    ? "folders"
    : "designs";
  const query = reqUrl.searchParams.get("q")?.trim() ?? "";
  const folderId = reqUrl.searchParams.get("folderId")?.trim() || "root";
  const folderPath = reqUrl.searchParams.get("folderPath")?.trim() || null;
  const continuation = reqUrl.searchParams.get("continuation")?.trim() || undefined;
  const sortBy = reqUrl.searchParams.get("sortBy")?.trim() || undefined;

  const runFetch = async (accessToken: string) => {
    if (mode === "folders") {
      const folderResult = await canvaListFolderItems({
        accessToken,
        folderId,
        continuation,
        folderPath,
        fetchImpl: deps?.fetchImpl,
      });
      return {
        ok: true,
        mode: "folders" as const,
        folderId: folderResult.folderId,
        folders: folderResult.folders,
        designs: folderResult.designs,
        continuation: folderResult.continuation,
        displayName: activeSession.displayName,
      };
    }

    const searchResult = await canvaSearchDesigns({
      accessToken,
      query,
      continuation,
      sortBy,
      folderPath,
      fetchImpl: deps?.fetchImpl,
    });
    return {
      ok: true,
      mode: "designs" as const,
      folders: [] as CanvaFolderItem[],
      designs: searchResult.items,
      continuation: searchResult.continuation,
      displayName: activeSession.displayName,
    };
  };

  try {
    const body = await runFetch(activeSession.accessToken);
    return {
      status: 200,
      cookies: updatedCookie ? [updatedCookie] : undefined,
      body,
    };
  } catch (err) {
    if (
      err instanceof CanvaApiError &&
      err.classified.code === "unauthorized" &&
      !updatedCookie &&
      activeSession.refreshToken &&
      config.clientId &&
      config.clientSecret
    ) {
      // Token may have been revoked/rotated early on Canva; attempt one refresh before failing.
      try {
        const refreshed = await refreshCanvaToken({
          clientId: config.clientId,
          clientSecret: config.clientSecret,
          refreshToken: activeSession.refreshToken,
          fetchImpl: deps?.fetchImpl,
          nowMs,
        });
        activeSession = {
          ...activeSession,
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken ?? activeSession.refreshToken,
          expiresAtMs: refreshed.expiresAtMs,
        };
        const encrypted = encryptCanvaCookieValue(
          activeSession,
          config.cookieSecret ?? config.clientSecret,
        );
        const refreshedCookie = serializeCanvaCookie(CANVA_SESSION_COOKIE, encrypted, {
          maxAge: SESSION_MAX_AGE_SEC,
          secure,
        });
        const retryBody = await runFetch(activeSession.accessToken);
        return {
          status: 200,
          cookies: [refreshedCookie],
          body: retryBody,
        };
      } catch (retryErr) {
        const retryClassified =
          retryErr instanceof CanvaApiError
            ? retryErr.classified
            : err.classified;
        return {
          status: retryClassified.status,
          cookies:
            retryClassified.code === "unauthorized"
              ? [clearCanvaCookie(CANVA_SESSION_COOKIE, secure)]
              : undefined,
          body: {
            error: retryClassified.message,
            code: retryClassified.code,
          },
        };
      }
    }

    const classified =
      err instanceof CanvaApiError
        ? err.classified
        : {
            code: "canva_api_error" as const,
            status: 502,
            message: err instanceof Error ? err.message : "Canva API request failed.",
          };

    return {
      status: classified.status,
      cookies: [
        ...(updatedCookie ? [updatedCookie] : []),
        ...(classified.code === "unauthorized"
          ? [clearCanvaCookie(CANVA_SESSION_COOKIE, secure)]
          : []),
      ],
      body: {
        error: classified.message,
        code: classified.code,
      },
    };
  }
}

/**
 * Converts a `CanvaHandlerResult` into a Next.js App Router Web `Response` preserving multiple `Set-Cookie` headers.
 */
export function toNextCanvaResponse(result: CanvaHandlerResult): Response {
  const headers = new Headers();
  if (result.cookies) {
    for (const cookie of result.cookies) {
      headers.append("Set-Cookie", cookie);
    }
  }

  if (result.redirectUrl) {
    headers.set("Location", result.redirectUrl);
    return new Response(null, {
      status: result.status,
      headers,
    });
  }

  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(result.body ?? {}), {
    status: result.status,
    headers,
  });
}
