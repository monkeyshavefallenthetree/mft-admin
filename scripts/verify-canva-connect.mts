/**
 * Automated verification for MFT Admin Canva Connect Integration:
 *  1. PKCE S256 generation & verification
 *  2. AES-256-GCM encrypted cookies (roundtrip, wrong secret, tampering, cross-user UID isolation)
 *  3. Redirect URI loopback normalization (localhost -> 127.0.0.1) & open-redirect guard
 *  4. Role/Auth enforcement (401 unauth, 403 worker / hr_admin, 200 ops_admin / super_admin)
 *  5. Full mock OAuth connect -> callback -> status -> search -> auto token refresh -> folder browse -> 402/403 A P SCH error -> disconnect
 *  6. Canonical permanent URL generation, design ID extraction, and bilingual/typo-tolerant metadata inference
 *
 * Run:  node scripts/verify-canva-connect.mts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(rootDir, "src");

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const base = path.join(srcDir, specifier.slice(2));
      for (const ext of ["", ".ts", ".tsx", "/index.ts"]) {
        const candidate = base + ext;
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith("file:")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const base = path.resolve(parentDir, specifier);
      for (const ext of ["", ".ts", ".tsx", "/index.ts"]) {
        const candidate = base + ext;
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const canvaConnect = await import("../src/lib/server/canvaConnect.ts");
const canvaMetadata = await import("../src/lib/admin/canvaMetadata.ts");

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function cookiePairFromSetCookie(setCookieHeader: string): string {
  const firstPart = setCookieHeader.split(";")[0] ?? "";
  return firstPart.trim();
}

const TOK_OPS = "tok_ops_valid_token_1234567890";
const TOK_OPS_2 = "tok_ops2_valid_token_1234567890";
const TOK_HR = "tok_hr_valid_token_1234567890";
const TOK_WORKER = "tok_worker_valid_token_1234567890";

function createCombinedMockFetch(opts?: {
  accountsByToken?: Record<string, { localId: string; email: string; customAttributes?: string }>;
  canvaRoutes?: (url: string, init?: RequestInit) => Response | Promise<Response> | null;
}) {
  const accounts = opts?.accountsByToken ?? {
    [TOK_OPS]: {
      localId: "uid-ops-1",
      email: "doaa@mft.com",
      customAttributes: JSON.stringify({ role: "ops_admin" }),
    },
    [TOK_OPS_2]: {
      localId: "uid-ops-2",
      email: "gloria@mft.com",
      customAttributes: JSON.stringify({ role: "ops_admin" }),
    },
    [TOK_HR]: {
      localId: "uid-hr-1",
      email: "hr@mft.com",
      customAttributes: JSON.stringify({ role: "hr_admin" }),
    },
    [TOK_WORKER]: {
      localId: "uid-worker-1",
      email: "sara.worker@mft.com",
      customAttributes: JSON.stringify({ role: "worker" }),
    },
  };

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (url.includes("identitytoolkit.googleapis.com/v1/accounts:lookup")) {
      const parsed = JSON.parse(String(init?.body || "{}")) as { idToken?: string };
      const acc = parsed.idToken ? accounts[parsed.idToken] : undefined;
      if (!acc) return makeJsonResponse(400, { error: { message: "INVALID_ID_TOKEN" } });
      return makeJsonResponse(200, { users: [acc] });
    }

    if (opts?.canvaRoutes) {
      const handled = await opts.canvaRoutes(url, init);
      if (handled) return handled;
    }

    return makeJsonResponse(404, { error: `Unhandled mock URL: ${url}` });
  };
}

const TEST_ENV = {
  NEXT_PUBLIC_FIREBASE_API_KEY: "test-firebase-api-key",
  CANVA_CLIENT_ID: "OC-AaI22_RiTucH",
  CANVA_CLIENT_SECRET: "test-canva-secret-not-real",
  CANVA_SESSION_SECRET: "test-cookie-master-secret",
  NODE_ENV: "test",
};

console.log("\nVerifying Canva Connect Integration...\n");

await test("1. PKCE generates valid S256 verifier/challenge pair", () => {
  const pair1 = canvaConnect.generatePkcePair();
  const pair2 = canvaConnect.generatePkcePair();
  assert.equal(pair1.method, "S256");
  assert.ok(pair1.codeVerifier.length >= 43 && pair1.codeVerifier.length <= 128);
  assert.notEqual(pair1.codeVerifier, pair2.codeVerifier);
  assert.equal(
    pair1.codeChallenge,
    canvaConnect.computePkceChallenge(pair1.codeVerifier),
  );
  assert.match(pair1.codeChallenge, /^[A-Za-z0-9_-]+$/);
});

await test("2. AES-256-GCM cookie encryption blocks tampering & wrong keys", () => {
  const payload = { uid: "u1", accessToken: "secret-at", expiresAtMs: 1234567890 };
  const token = canvaConnect.encryptCanvaCookieValue(payload, "my-secret");
  assert.ok(token.startsWith("v1."));
  assert.ok(!token.includes("secret-at"));

  const decoded = canvaConnect.decryptCanvaCookieValue<typeof payload>(token, "my-secret");
  assert.deepEqual(decoded, payload);

  assert.equal(canvaConnect.decryptCanvaCookieValue(token, "wrong-secret"), null);

  const tampered = token.slice(0, -2) + (token.endsWith("AA") ? "BB" : "AA");
  assert.equal(canvaConnect.decryptCanvaCookieValue(tampered, "my-secret"), null);
});

await test("3. Redirect URI normalizes localhost -> 127.0.0.1 and honors override", () => {
  assert.equal(
    canvaConnect.resolveCanvaRedirectUri(
      "http://localhost:3000/api/canva/connect",
      undefined,
      {},
    ),
    "http://127.0.0.1:3000/api/canva/callback",
  );
  assert.equal(
    canvaConnect.resolveCanvaRedirectUri(
      "http://127.0.0.1:3000/api/canva/connect",
      new Headers({ host: "localhost:3005" }),
      {},
    ),
    "http://127.0.0.1:3005/api/canva/callback",
  );
  assert.equal(
    canvaConnect.resolveCanvaRedirectUri(
      "https://admin.mft.app/api/canva/connect",
      new Headers({ "x-forwarded-proto": "https", "x-forwarded-host": "admin.mft.app" }),
      {},
    ),
    "https://admin.mft.app/api/canva/callback",
  );
  assert.equal(
    canvaConnect.resolveCanvaRedirectUri(
      "http://localhost:3000/api/canva/connect",
      undefined,
      { CANVA_REDIRECT_URI: "http://localhost:4000/api/canva/callback" },
    ),
    "http://127.0.0.1:4000/api/canva/callback",
  );
});

await test("4. Open-redirect sanitizer blocks external/protocol-relative/backslash URLs", () => {
  assert.equal(
    canvaConnect.sanitizeSafeReturnPath("/admin/projects?project=p1&view=vault"),
    "/admin/projects?project=p1&view=vault",
  );
  assert.equal(canvaConnect.sanitizeSafeReturnPath("https://evil.com/phish"), "/admin/projects");
  assert.equal(canvaConnect.sanitizeSafeReturnPath("//evil.com/phish"), "/admin/projects");
  assert.equal(canvaConnect.sanitizeSafeReturnPath("///evil.com/phish"), "/admin/projects");
  assert.equal(canvaConnect.sanitizeSafeReturnPath("/\\evil.com"), "/admin/projects");
  assert.equal(canvaConnect.sanitizeSafeReturnPath("javascript:alert(1)"), "/admin/projects");
  assert.equal(canvaConnect.sanitizeSafeReturnPath("/admin/ok\r\nSet-Cookie: bad"), "/admin/projects");
});

await test("5. Auth & RBAC gates block 401 unauth, 403 workers, 403 hr_admin", async () => {
  const mockFetch = createCombinedMockFetch();

  const noAuth = await canvaConnect.handleCanvaStatusGet(
    new Request("http://localhost:3000/api/canva/status"),
    { fetchImpl: mockFetch, env: TEST_ENV },
  );
  assert.equal(noAuth.status, 401);

  const workerReq = await canvaConnect.handleCanvaConnectPost(
    new Request("http://localhost:3000/api/canva/connect", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_WORKER}` },
    }),
    { fetchImpl: mockFetch, env: TEST_ENV },
  );
  assert.equal(workerReq.status, 403);

  const hrReq = await canvaConnect.handleCanvaSearchGet(
    new Request("http://localhost:3000/api/canva/search?q=logo", {
      headers: { Authorization: `Bearer ${TOK_HR}` },
    }),
    { fetchImpl: mockFetch, env: TEST_ENV },
  );
  assert.equal(hrReq.status, 403);
});

await test("6. Unconfigured status returns setup metadata & connect returns 503 without secret leak", async () => {
  const mockFetch = createCombinedMockFetch();
  const unconfiguredEnv = { NEXT_PUBLIC_FIREBASE_API_KEY: "test-firebase-api-key" };

  const statusRes = await canvaConnect.handleCanvaStatusGet(
    new Request("http://localhost:3000/api/canva/status", {
      headers: { Authorization: `Bearer ${TOK_OPS}` },
    }),
    { fetchImpl: mockFetch, env: unconfiguredEnv },
  );
  assert.equal(statusRes.status, 200);
  const body = statusRes.body as Record<string, unknown>;
  assert.equal(body.configured, false);
  assert.equal(body.connected, false);
  assert.equal(body.redirectUri, "http://127.0.0.1:3000/api/canva/callback");

  const connectRes = await canvaConnect.handleCanvaConnectPost(
    new Request("http://localhost:3000/api/canva/connect", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_OPS}` },
    }),
    { fetchImpl: mockFetch, env: unconfiguredEnv },
  );
  assert.equal(connectRes.status, 503);
});

await test("7. Full OAuth flow: connect (prod Secure) -> callback -> status -> UID isolation -> refresh -> search -> folders -> disconnect", async () => {
  let tokenCallCount = 0;
  let lastDesignAuthHeader = "";
  let lastBasicAuthHeader = "";
  let capturedVerifier = "";

  const mockFetch = createCombinedMockFetch({
    canvaRoutes: async (url, init) => {
      if (url === "https://api.canva.com/rest/v1/oauth/token") {
        tokenCallCount += 1;
        const headers = new Headers(init?.headers);
        lastBasicAuthHeader = headers.get("authorization") || "";
        const params = new URLSearchParams(String(init?.body || ""));
        const grantType = params.get("grant_type");

        if (grantType === "authorization_code") {
          capturedVerifier = params.get("code_verifier") || "";
          assert.equal(params.get("code"), "auth-code-xyz");
          assert.equal(params.get("redirect_uri"), "http://127.0.0.1:3000/api/canva/callback");
          return makeJsonResponse(200, {
            access_token: "canva-access-1",
            refresh_token: "canva-refresh-1",
            expires_in: 3600,
            scope: "design:meta:read folder:read profile:read",
          });
        }
        if (grantType === "refresh_token") {
          assert.equal(params.get("refresh_token"), "canva-refresh-1");
          return makeJsonResponse(200, {
            access_token: "canva-access-2-refreshed",
            refresh_token: "canva-refresh-2",
            expires_in: 7200,
          });
        }
      }

      if (url === "https://api.canva.com/rest/v1/users/me/profile") {
        return makeJsonResponse(200, {
          profile: { display_name: "Mona Ops" },
        });
      }

      if (url.startsWith("https://api.canva.com/rest/v1/designs")) {
        const headers = new Headers(init?.headers);
        lastDesignAuthHeader = headers.get("authorization") || "";
        return makeJsonResponse(200, {
          continuation: "cursor-page-2",
          items: [
            {
              id: "DAG999ClientCal",
              title: "ClientX Calender Nov 2026",
              urls: {
                edit_url: "https://www.canva.com/api/temporary-30-day-link",
                view_url: "https://www.canva.com/design/DAG999ClientCal/view",
              },
              thumbnail: { url: "https://media.canva.com/thumb1.png" },
              updated_at: 1762000000,
              page_count: 12,
            },
          ],
        });
      }

      if (url.startsWith("https://api.canva.com/rest/v1/folders/root/items")) {
        return makeJsonResponse(200, {
          continuation: null,
          items: [
            {
              type: "folder",
              folder: { id: "FAFsub1", name: "ClientX Folder", updated_at: 1762000000 },
            },
            {
              type: "design",
              design: {
                id: "DAG888BrandKit",
                title: "Visual Identity Guidelines",
                urls: { edit_url: "https://www.canva.com/expiring-url" },
                updated_at: 1762000000,
              },
            },
          ],
        });
      }

      return null;
    },
  });

  const t0 = 1_760_000_000_000;
  // Verify prod Secure cookie + open redirect neutralized
  const prodConnect = await canvaConnect.handleCanvaConnectPost(
    new Request("https://admin.mft.com/api/canva/connect", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOK_OPS}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ returnTo: "https://evil.com/steal" }),
    }),
    { fetchImpl: mockFetch, env: { ...TEST_ENV, NODE_ENV: "production" }, nowMs: t0 },
  );
  assert.equal(prodConnect.status, 200);
  assert.match(prodConnect.cookies![0]!, /;\s*HttpOnly\b/);
  assert.match(prodConnect.cookies![0]!, /;\s*SameSite=Lax\b/);
  assert.match(prodConnect.cookies![0]!, /;\s*Secure\b/);
  assert.equal((prodConnect.body as { returnTo: string }).returnTo, "/admin/projects");

  // Localhost connect flow with deep link returnTo
  const connectRes = await canvaConnect.handleCanvaConnectPost(
    new Request("http://localhost:3000/api/canva/connect", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOK_OPS}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ returnTo: "/admin/projects?project=p1&view=vault" }),
    }),
    { fetchImpl: mockFetch, env: TEST_ENV, nowMs: t0 },
  );
  assert.equal(connectRes.status, 200);
  const { authorizeUrl } = connectRes.body as { authorizeUrl: string };
  const authParsed = new URL(authorizeUrl);
  assert.equal(authParsed.origin, "https://www.canva.com");
  assert.equal(authParsed.searchParams.get("client_id"), "OC-AaI22_RiTucH");
  assert.equal(authParsed.searchParams.get("redirect_uri"), "http://127.0.0.1:3000/api/canva/callback");
  assert.equal(authParsed.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authParsed.searchParams.get("scope"), "design:meta:read folder:read profile:read");
  const state = authParsed.searchParams.get("state")!;
  const stateCookiePair = cookiePairFromSetCookie(connectRes.cookies![0]!);

  // Bad state rejected cleanly
  const badStateCb = await canvaConnect.handleCanvaCallbackGet(
    new Request(`http://127.0.0.1:3000/api/canva/callback?code=auth-code-xyz&state=wrong-state`, {
      headers: { Cookie: stateCookiePair },
    }),
    { fetchImpl: mockFetch, env: TEST_ENV, nowMs: t0 + 1000 },
  );
  assert.equal(badStateCb.status, 302);
  assert.ok(badStateCb.redirectUrl?.includes("canva_error="));

  // Valid callback sets session cookie & redirects to returnTo?canva=connected
  const cbRes = await canvaConnect.handleCanvaCallbackGet(
    new Request(`http://127.0.0.1:3000/api/canva/callback?code=auth-code-xyz&state=${encodeURIComponent(state)}`, {
      headers: { Cookie: stateCookiePair },
    }),
    { fetchImpl: mockFetch, env: TEST_ENV, nowMs: t0 + 2000 },
  );
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.redirectUrl, "/admin/projects?project=p1&view=vault&canva=connected");
  assert.equal(
    lastBasicAuthHeader,
    `Basic ${Buffer.from("OC-AaI22_RiTucH:test-canva-secret-not-real").toString("base64")}`,
  );
  assert.equal(
    canvaConnect.computePkceChallenge(capturedVerifier),
    authParsed.searchParams.get("code_challenge"),
  );

  const sessionSetCookie = cbRes.cookies!.find((c) =>
    c.startsWith(`${canvaConnect.CANVA_SESSION_COOKIE}=`),
  )!;
  assert.ok(sessionSetCookie);
  assert.ok(sessionSetCookie.includes("Max-Age=2592000"));
  const sessionCookiePair = cookiePairFromSetCookie(sessionSetCookie);

  // Status check confirms connected + ZERO secrets leaked
  const statusRes = await canvaConnect.handleCanvaStatusGet(
    new Request("http://127.0.0.1:3000/api/canva/status", {
      headers: { Authorization: `Bearer ${TOK_OPS}`, Cookie: sessionCookiePair },
    }),
    { fetchImpl: mockFetch, env: TEST_ENV, nowMs: t0 + 5000 },
  );
  assert.equal(statusRes.status, 200);
  const statusJson = JSON.stringify(statusRes.body);
  assert.ok(!statusJson.includes("canva-access-1"));
  assert.ok(!statusJson.includes("canva-refresh-1"));
  assert.ok(!statusJson.includes("test-canva-secret-not-real"));
  assert.equal((statusRes.body as { connected: boolean; displayName: string }).connected, true);
  assert.equal((statusRes.body as { displayName: string }).displayName, "Mona Ops");

  // UID isolation: different ops_admin cannot read uid-ops-1's cookie session
  const crossUserStatus = await canvaConnect.handleCanvaStatusGet(
    new Request("http://127.0.0.1:3000/api/canva/status", {
      headers: { Authorization: `Bearer ${TOK_OPS_2}`, Cookie: sessionCookiePair },
    }),
    { fetchImpl: mockFetch, env: TEST_ENV, nowMs: t0 + 5000 },
  );
  assert.equal((crossUserStatus.body as { connected: boolean }).connected, false);

  const crossUserSearch = await canvaConnect.handleCanvaSearchGet(
    new Request("http://127.0.0.1:3000/api/canva/search?q=ClientX", {
      headers: { Authorization: `Bearer ${TOK_OPS_2}`, Cookie: sessionCookiePair },
    }),
    { fetchImpl: mockFetch, env: TEST_ENV, nowMs: t0 + 5000 },
  );
  assert.equal(crossUserSearch.status, 401);

  // Design search returns canonical permanent URL + inferred metadata
  const searchRes = await canvaConnect.handleCanvaSearchGet(
    new Request("http://127.0.0.1:3000/api/canva/search?mode=designs&q=ClientX", {
      headers: { Authorization: `Bearer ${TOK_OPS}`, Cookie: sessionCookiePair },
    }),
    { fetchImpl: mockFetch, env: TEST_ENV, nowMs: t0 + 10_000 },
  );
  assert.equal(searchRes.status, 200);
  assert.equal(lastDesignAuthHeader, "Bearer canva-access-1");
  const searchBody = searchRes.body as {
    designs: Array<{
      id: string;
      canonicalUrl: string;
      suggested: { category: string; monthKey: string };
    }>;
    continuation: string | null;
  };
  assert.equal(searchBody.continuation, "cursor-page-2");
  assert.equal(searchBody.designs[0]?.canonicalUrl, "https://www.canva.com/api/temporary-30-day-link");
  assert.equal(searchBody.designs[0]?.suggested.category, "calendar");
  assert.equal(searchBody.designs[0]?.suggested.monthKey, "2026-11");

  // Transparent token refresh when nowMs enters 60s expiry window (expiresAt = t0 + 2000 + 3600_000)
  const nearExpiryMs = t0 + 2000 + 3_550_000;
  const refreshedSearch = await canvaConnect.handleCanvaSearchGet(
    new Request("http://127.0.0.1:3000/api/canva/search?mode=folders&folderId=root&folderPath=Brand%20Kit", {
      headers: { Authorization: `Bearer ${TOK_OPS}`, Cookie: sessionCookiePair },
    }),
    { fetchImpl: mockFetch, env: TEST_ENV, nowMs: nearExpiryMs },
  );
  assert.equal(refreshedSearch.status, 200);
  assert.equal(tokenCallCount, 2); // authorization_code + refresh_token
  assert.ok(
    refreshedSearch.cookies?.some((c) => c.startsWith(`${canvaConnect.CANVA_SESSION_COOKIE}=`)),
    "refreshed session cookie must be persisted",
  );
  const folderBody = refreshedSearch.body as {
    folders: Array<{ id: string; name: string }>;
    designs: Array<{ id: string; suggested: { category: string; monthKey: string } }>;
  };
  assert.equal(folderBody.folders[0]?.name, "ClientX Folder");
  assert.equal(folderBody.designs[0]?.suggested.category, "brand-kit");
  assert.equal(folderBody.designs[0]?.suggested.monthKey, "evergreen");

  // Disconnect clears cookie
  const discRes = await canvaConnect.handleCanvaDisconnectPost(
    new Request("http://127.0.0.1:3000/api/canva/disconnect", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_OPS}`, Cookie: sessionCookiePair },
    }),
    { fetchImpl: mockFetch, env: TEST_ENV },
  );
  assert.equal(discRes.status, 200);
  assert.ok(discRes.cookies?.some((c) => c.includes(`${canvaConnect.CANVA_SESSION_COOKIE}=;`) && c.includes("Max-Age=0")));
});

await test("8. 402/403 insufficient_credits / app_inactive errors map cleanly to A P SCH guidance", async () => {
  const secret = TEST_ENV.CANVA_SESSION_SECRET;
  const sessionCookie = canvaConnect.serializeCanvaCookie(
    canvaConnect.CANVA_SESSION_COOKIE,
    canvaConnect.encryptCanvaCookieValue(
      {
        uid: "uid-ops-1",
        accessToken: "at-1",
        refreshToken: "rt-1",
        expiresAtMs: Date.now() + 900_000,
        displayName: "Mona Ops",
        canvaUserId: null,
        teamId: null,
      },
      secret,
    ),
    { maxAge: 3600, secure: false },
  );
  const cookiePair = cookiePairFromSetCookie(sessionCookie);

  for (const status of [402, 403] as const) {
    const mockFetch = createCombinedMockFetch({
      canvaRoutes: () =>
        makeJsonResponse(status, {
          code: status === 402 ? "insufficient_credits" : "app_inactive",
          message: status === 402 ? "API credits exhausted" : "Integration not active",
        }),
    });

    const res = await canvaConnect.handleCanvaSearchGet(
      new Request("http://127.0.0.1:3000/api/canva/search?q=test", {
        headers: { Authorization: `Bearer ${TOK_OPS}`, Cookie: cookiePair },
      }),
      { fetchImpl: mockFetch, env: TEST_ENV },
    );
    assert.equal(res.status, status);
    const body = res.body as { code: string; error: string };
    assert.equal(body.code, "api_inactive_or_credits");
    assert.ok(body.error.includes("A P SCH"));
  }
});

await test("9. Canonical URL, ID extraction, and bilingual/typo metadata inference", () => {
  // Real URLs (API, /d/<short> share links, tokenized /design/<id>/<token>/edit) are preserved VERBATIM
  assert.equal(
    canvaConnect.toCanonicalCanvaDesignUrl("DAGxyz12345", {
      edit_url: "https://www.canva.com/api/temporary?x=1",
    }),
    "https://www.canva.com/api/temporary?x=1",
  );
  assert.equal(
    canvaConnect.toCanonicalCanvaDesignUrl("DAG123456", {
      edit_url: "https://www.canva.com/design/DAG123456/tokABC/edit",
    }),
    "https://www.canva.com/design/DAG123456/tokABC/edit",
  );
  assert.equal(
    canvaConnect.toCanonicalCanvaDesignUrl("DAG123456", {
      view_url: "https://www.canva.com/d/sO-Vj4XP3ERlose",
    }),
    "https://www.canva.com/d/sO-Vj4XP3ERlose",
  );
  // Bare ID only -> constructed edit URL
  assert.equal(
    canvaConnect.toCanonicalCanvaDesignUrl("DAGxyz12345", null),
    "https://www.canva.com/design/DAGxyz12345/edit",
  );
  assert.equal(
    canvaConnect.extractCanvaDesignIdFromUrl(
      "https://www.canva.com/design/DAGxyz12345/edit?utm_content=1",
    ),
    "DAGxyz12345",
  );
  assert.equal(
    canvaConnect.extractCanvaDesignIdFromUrl("https://www.canva.com/design/DAG123456/tokABC/edit"),
    "DAG123456",
  );
  assert.equal(
    canvaConnect.extractCanvaDesignIdFromUrl("https://www.canva.com/d/sO-Vj4XP3ERlose"),
    "d:sO-Vj4XP3ERlose",
  );
  assert.equal(
    canvaConnect.extractCanvaDesignIdFromUrl("https://drive.google.com/file/d/123"),
    null,
  );

  // "Copy of ..." is a Canva duplicate prefix, NOT the Scripts & Copy category
  assert.equal(
    canvaConnect.inferCanvaVaultMetadata({ title: "Copy of Six seven studio" }).category,
    "assets",
  );
  assert.equal(
    canvaConnect.inferCanvaVaultMetadata({ title: "Copy of Copy of Six seven studio" }).category,
    "assets",
  );
  assert.equal(
    canvaConnect.inferCanvaVaultMetadata({ title: "Ad Copy & Reels Scripts" }).category,
    "scripts",
  );
  assert.equal(
    canvaConnect.inferCanvaVaultMetadata({ title: "craft hub SCRIPTS" }).category,
    "scripts",
  );
  assert.equal(
    canvaConnect.inferCanvaVaultMetadata({ title: "Copy of Ad Copy Deck" }).category,
    "scripts",
  );
  assert.equal(
    canvaConnect.inferCanvaVaultMetadata({ title: "نسخة من Six seven studio" }).category,
    "assets",
  );

  // Typos & English
  const cal = canvaConnect.inferCanvaVaultMetadata({ title: "Client X Calender Nov 2026" });
  assert.equal(cal.category, "calendar");
  assert.equal(cal.monthKey, "2026-11");

  const mood = canvaConnect.inferCanvaVaultMetadata({ title: "Q4 Moad Boards - October 2026" });
  assert.equal(mood.category, "mood-boards");
  assert.equal(mood.monthKey, "2026-10");

  const strat = canvaConnect.inferCanvaVaultMetadata({ title: "Social Stratgey Jan 2027" });
  assert.equal(strat.category, "strategy");
  assert.equal(strat.monthKey, "2027-01");

  // Arabic + Arabic-Indic digits
  const arCal = canvaConnect.inferCanvaVaultMetadata({ title: "كالندر نوفمبر ٢٠٢٦" });
  assert.equal(arCal.category, "calendar");
  assert.equal(arCal.monthKey, "2026-11");

  const arMood = canvaConnect.inferCanvaVaultMetadata({ title: "مود بورد ديسمبر 2026" });
  assert.equal(arMood.category, "mood-boards");
  assert.equal(arMood.monthKey, "2026-12");

  const arStrat = canvaConnect.inferCanvaVaultMetadata({ title: "استراتيجي فبراير 2026" });
  assert.equal(arStrat.category, "strategy");
  assert.equal(arStrat.monthKey, "2026-02");

  const arRef = canvaConnect.inferCanvaVaultMetadata({
    title: "مراجع الحملة",
    updatedAtMs: Date.UTC(2026, 7, 15, 12, 0, 0),
  });
  assert.equal(arRef.category, "references");
  assert.equal(arRef.monthKey, "2026-08");
});

await test("10. UI ModalPortal viewport & Bulk Paste / JSON tab check on CanvaImportModal.tsx", () => {
  const modalPath = path.join(srcDir, "components/admin/projects/CanvaImportModal.tsx");
  const modalSrc = fs.readFileSync(modalPath, "utf8");
  const match = modalSrc.match(/<ModalPortal\b[^>]*>([\s\S]{0,600})/);
  assert.ok(match?.[1], "CanvaImportModal must render <ModalPortal>");
  assert.match(match[1], /\bfixed\s+inset-0\b/);
  assert.match(match[1], /role="dialog"/);
  assert.match(match[1], /aria-modal="true"/);
  assert.match(match[1], /onMouseDown=/);
  assert.ok(modalSrc.includes("Bulk Paste / JSON"));
  assert.ok(modalSrc.includes("Parse Links"));
});

await test("11. parseCanvaBulkInput supports JSON arrays, pipe/dash/markdown/plain URLs, canonicalization & dedupe", () => {
  const fixedNow = Date.UTC(2026, 9, 10, 12, 0, 0); // Oct 2026

  // JSON array with canonical ID normalization, explicit overrides, inferred metadata & dedupe
  const jsonInput = JSON.stringify([
    {
      title: "Client X Social Calender Nov 2026",
      url: "https://www.canva.com/design/DAGalpha111/view?utm_content=expiring",
      description: "Q4 social plan",
      tags: ["social", "nov"],
    },
    {
      id: "DAGbeta222",
      title: "Brand Kit Guidelines",
      category: "brand-kit",
      monthKey: "evergreen",
    },
    {
      title: "Duplicate Alpha Should Be Skipped",
      url: "https://www.canva.com/design/DAGalpha111/edit",
    },
    {
      title: "Unsafe XSS Entry",
      url: "javascript:alert(1)",
    },
  ]);

  const jsonParsed = canvaMetadata.parseCanvaBulkInput(jsonInput, { nowMs: fixedNow });
  assert.equal(jsonParsed.format, "json");
  assert.equal(jsonParsed.items.length, 2);
  assert.equal(jsonParsed.skippedCount, 2);
  assert.equal(jsonParsed.items[0]?.id, "DAGalpha111");
  assert.equal(
    jsonParsed.items[0]?.canonicalUrl,
    "https://www.canva.com/design/DAGalpha111/view?utm_content=expiring",
  );
  assert.equal(
    jsonParsed.items[0]?.editUrl,
    "https://www.canva.com/design/DAGalpha111/view?utm_content=expiring",
  );
  assert.equal(jsonParsed.items[0]?.suggested.category, "calendar");
  assert.equal(jsonParsed.items[0]?.suggested.monthKey, "2026-11");
  assert.equal(jsonParsed.items[0]?.description, "Q4 social plan");
  assert.deepEqual(jsonParsed.items[0]?.tags, ["social", "nov"]);
  assert.equal(jsonParsed.items[1]?.canonicalUrl, "https://www.canva.com/design/DAGbeta222/edit");
  assert.equal(jsonParsed.items[1]?.suggested.category, "brand-kit");
  assert.equal(jsonParsed.items[1]?.suggested.monthKey, "evergreen");

  // Line-by-line mixed formats (pipe, em-dash after URL, markdown link, plain URL, duplicate, invalid line)
  const linesInput = [
    "- Calender December 2026 | https://www.canva.com/design/DAGline001/view?utm_source=mcp",
    "https://www.canva.com/design/DAGline002/edit — Mood Board Ideas",
    "2. [Brand Strategy Jan 2027](https://www.canva.com/design/DAGline003/edit)",
    "https://www.canva.com/design/DAGline004/view",
    "Duplicate url | https://www.canva.com/design/DAGline001/edit",
    "Plain text note without any URL",
    "javascript:alert(9)",
  ].join("\n");

  const linesParsed = canvaMetadata.parseCanvaBulkInput(linesInput, {
    folderHint: "October Campaign",
    nowMs: fixedNow,
  });
  assert.equal(linesParsed.format, "lines");
  assert.equal(linesParsed.items.length, 4);
  assert.equal(linesParsed.skippedCount, 3);

  assert.equal(linesParsed.items[0]?.title, "Calender December 2026");
  assert.equal(
    linesParsed.items[0]?.canonicalUrl,
    "https://www.canva.com/design/DAGline001/view?utm_source=mcp",
  );
  assert.equal(linesParsed.items[0]?.suggested.category, "calendar");
  assert.equal(linesParsed.items[0]?.suggested.monthKey, "2026-12");

  assert.equal(linesParsed.items[1]?.title, "Mood Board Ideas");
  assert.equal(linesParsed.items[1]?.suggested.category, "mood-boards");
  assert.equal(linesParsed.items[1]?.suggested.monthKey, "2026-10"); // inherited from folderHint!

  assert.equal(linesParsed.items[2]?.title, "Brand Strategy Jan 2027");
  assert.equal(linesParsed.items[2]?.suggested.category, "strategy");
  assert.equal(linesParsed.items[2]?.suggested.monthKey, "2027-01");

  assert.equal(linesParsed.items[3]?.title, "Canva Design DAGline004");
  assert.equal(linesParsed.items[3]?.canonicalUrl, "https://www.canva.com/design/DAGline004/view");
});

await test("12. parseCanvaBulkInput preserves share-token & /d/<short> URLs verbatim, dedupes d: links, and fixes Copy-of classification", () => {
  const fixedNow = Date.UTC(2026, 9, 10, 12, 0, 0);
  const input = [
    "Six Seven Studio Calendar | https://www.canva.com/d/sO-Vj4XP3ERlose",
    "https://www.canva.com/design/DAG123456/tokABC/edit — Strategy Deck",
    "Copy of Six seven studio | https://www.canva.com/d/AbCdEf12345",
    "Duplicate short link | https://www.canva.com/d/sO-Vj4XP3ERlose",
    "canva.com/d/ZzYyXx9876 Ad Copy & Reels Scripts",
  ].join("\n");

  const parsed = canvaMetadata.parseCanvaBulkInput(input, { nowMs: fixedNow });
  assert.equal(parsed.items.length, 4);
  assert.equal(parsed.skippedCount, 1);

  assert.equal(parsed.items[0]?.canonicalUrl, "https://www.canva.com/d/sO-Vj4XP3ERlose");
  assert.equal(parsed.items[0]?.editUrl, "https://www.canva.com/d/sO-Vj4XP3ERlose");
  assert.equal(parsed.items[0]?.id, "d:sO-Vj4XP3ERlose");
  assert.equal(parsed.items[0]?.suggested.category, "calendar");

  assert.equal(
    parsed.items[1]?.canonicalUrl,
    "https://www.canva.com/design/DAG123456/tokABC/edit",
  );
  assert.equal(parsed.items[1]?.id, "DAG123456");
  assert.equal(parsed.items[1]?.suggested.category, "strategy");

  assert.equal(parsed.items[2]?.title, "Copy of Six seven studio");
  assert.equal(parsed.items[2]?.canonicalUrl, "https://www.canva.com/d/AbCdEf12345");
  assert.equal(parsed.items[2]?.suggested.category, "assets");

  assert.equal(parsed.items[3]?.canonicalUrl, "https://www.canva.com/d/ZzYyXx9876");
  assert.equal(parsed.items[3]?.suggested.category, "scripts");
});

await test("13. CanvaImportModal Open link uses editUrl/viewUrl/canonicalUrl with safe rel + stopPropagation", () => {
  const modalSrc = fs.readFileSync(
    path.join(srcDir, "components/admin/projects/CanvaImportModal.tsx"),
    "utf8",
  );
  assert.ok(modalSrc.includes("href={design.editUrl || design.viewUrl || design.canonicalUrl}"));
  assert.ok(modalSrc.includes('rel="noopener noreferrer"'));
  assert.ok(modalSrc.includes("onClick={(e) => e.stopPropagation()}"));
});

console.log(`\nCanva Connect verification: ${passed}/${passed} checks passed.\n`);
