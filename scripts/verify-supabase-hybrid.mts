/**
 * Verification suite for Option 2 (Hybrid Firebase Auth + Supabase Postgres AI Offload)
 * in `mft-admin`:
 *  1. `supabaseServer.ts` key hygiene (missing env -> null, rejects `sb_publishable_*`, accepts service role)
 *  2. `/api/ai/admin/sessions` handler RBAC & ownership (401, graceful fallback, ops_admin self-only,
 *     403 cross-owner overwrite/delete, super_admin allTeam audit + q + flaggedOnly, error fallback)
 *  3. `/api/admin/activity` RBAC + `loadAdminAiContext` Supabase-first activity read with 0 Firestore scans
 *  4. `/api/admin/vault-sync` RBAC + URL sanitization + email omission + `search_client_vault` Supabase-first
 *  5. `backfill-supabase-hybrid.mts` row mappers (worker telemetry stripping, invalid URL filtering)
 *  6. Static compliance (`vercel.json` cron untouched, no Next auth `middleware.ts`, RLS SQL policies, no secret leaks)
 *
 * Run: node scripts/verify-supabase-hybrid.mts
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(rootDir, "src");
const HOOK_KEY = Symbol.for("mft.admin.aliasHook");

if (!(globalThis as Record<symbol, unknown>)[HOOK_KEY]) {
  (globalThis as Record<symbol, unknown>)[HOOK_KEY] = true;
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
}

import type { SupabaseClient } from "@supabase/supabase-js";
import type { ServerFirestoreClient } from "../src/lib/server/firestoreRest";

const supabaseServer = await import("../src/lib/server/supabaseServer.ts");
const sessionsHandler = await import("../src/lib/server/adminAiSessionsHandler.ts");
const activityHandler = await import("../src/lib/server/adminActivityHandler.ts");
const vaultSyncHandler = await import("../src/lib/server/adminVaultSyncHandler.ts");
const adminAiContext = await import("../src/lib/server/adminAiContext.ts");
const adminAiTools = await import("../src/lib/server/adminAiTools.ts");
const aiChatMemory = await import("../src/lib/admin/aiChatMemory.ts");
const adminAiHandler = await import("../src/lib/server/adminAiHandler.ts");
const backfill = await import("./backfill-supabase-hybrid.mts");

let passed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  \u2713 ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    console.log(`  \u2717 ${name}\n    ${err instanceof Error ? err.message : String(err)}`);
  }
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const TOK_SUPER = "eyJhbGciOiJSUzI1NiJ9.mock-super-admin-token-0001";
const TOK_OPS = "eyJhbGciOiJSUzI1NiJ9.mock-ops-admin-doaa-token-0002";
const TOK_OPS_2 = "eyJhbGciOiJSUzI1NiJ9.mock-ops-admin-gloria-token-0003";
const TOK_HR = "eyJhbGciOiJSUzI1NiJ9.mock-hr-admin-token-0004";
const TOK_WORKER = "eyJhbGciOiJSUzI1NiJ9.mock-random-worker-token-0005";

const ACCOUNTS: Record<string, { localId: string; email: string; customAttributes?: string }> = {
  [TOK_SUPER]: { localId: "uid_super", email: "admin@mft.com" },
  [TOK_OPS]: { localId: "uid_ops", email: "doaa@mft.com" },
  [TOK_OPS_2]: { localId: "uid_ops_2", email: "gloria@mft.com" },
  [TOK_HR]: { localId: "uid_hr", email: "hr@mft.com" },
  [TOK_WORKER]: { localId: "uid_worker", email: "random.worker@mft.com" },
};

function createAuthMockFetch() {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("identitytoolkit.googleapis.com/v1/accounts:lookup")) {
      const parsed = JSON.parse(String(init?.body || "{}")) as { idToken?: string };
      const acc = parsed.idToken ? ACCOUNTS[parsed.idToken] : undefined;
      if (!acc) return makeJsonResponse(400, { error: { message: "INVALID_ID_TOKEN" } });
      return makeJsonResponse(200, { users: [acc] });
    }
    return makeJsonResponse(404, { error: "unexpected_url" });
  };
}

interface MockSupabaseState {
  tables: Record<string, Array<Record<string, unknown>>>;
  calls: Array<{ table: string; op: string }>;
  forceErrorTable?: string | null;
}

function createMockSupabase(initial?: Partial<MockSupabaseState["tables"]>) {
  const state: MockSupabaseState = {
    tables: {
      ai_chat_sessions: structuredClone(initial?.ai_chat_sessions ?? []),
      activity_logs: structuredClone(initial?.activity_logs ?? []),
      client_vault_index: structuredClone(initial?.client_vault_index ?? []),
    },
    calls: [],
    forceErrorTable: null,
  };

  function makeBuilder(table: string) {
    let op: "select" | "insert" | "upsert" | "delete" = "select";
    let payloadRows: Array<Record<string, unknown>> = [];
    let onConflictCol = "id";
    let countExact = false;
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let orderBy: { col: string; ascending: boolean } | null = null;
    let sliceStart = 0;
    let sliceLimit: number | null = null;

    const execute = async () => {
      state.calls.push({ table, op });
      if (state.forceErrorTable === table) {
        return { data: null, count: null, error: { message: `Simulated ${table} error` } };
      }
      const rows = (state.tables[table] ??= []);

      if (op === "insert") {
        for (const r of payloadRows) {
          rows.push(structuredClone(r));
        }
        return { data: payloadRows, count: null, error: null };
      }

      if (op === "upsert") {
        for (const r of payloadRows) {
          const idx = rows.findIndex((x) => x[onConflictCol] === r[onConflictCol]);
          if (idx >= 0) {
            rows[idx] = structuredClone(r);
          } else {
            rows.push(structuredClone(r));
          }
        }
        return { data: payloadRows, count: null, error: null };
      }

      if (op === "delete") {
        const kept: Array<Record<string, unknown>> = [];
        const deleted: Array<Record<string, unknown>> = [];
        for (const r of rows) {
          if (filters.every((fn) => fn(r))) {
            deleted.push(r);
          } else {
            kept.push(r);
          }
        }
        state.tables[table] = kept;
        return { data: deleted, count: deleted.length, error: null };
      }

      let matched = rows.filter((r) => filters.every((fn) => fn(r)));
      const totalCount = matched.length;
      if (orderBy) {
        const { col, ascending } = orderBy;
        matched = [...matched].sort((a, b) => {
          const av = String(a[col] ?? "");
          const bv = String(b[col] ?? "");
          return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      if (sliceLimit !== null) {
        matched = matched.slice(sliceStart, sliceStart + sliceLimit);
      }
      return {
        data: matched.map((r) => structuredClone(r)),
        count: countExact ? totalCount : null,
        error: null,
      };
    };

    const builder: Record<string, unknown> = {
      select(_cols?: string, opts?: { count?: string }) {
        op = "select";
        countExact = opts?.count === "exact";
        return builder;
      },
      insert(rows: Record<string, unknown> | Array<Record<string, unknown>>) {
        op = "insert";
        payloadRows = Array.isArray(rows) ? rows : [rows];
        return builder;
      },
      upsert(
        rows: Record<string, unknown> | Array<Record<string, unknown>>,
        opts?: { onConflict?: string },
      ) {
        op = "upsert";
        onConflictCol = opts?.onConflict || "id";
        payloadRows = Array.isArray(rows) ? rows : [rows];
        return builder;
      },
      delete() {
        op = "delete";
        return builder;
      },
      eq(col: string, val: unknown) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      gt(col: string, val: number) {
        filters.push((r) => Number(r[col] ?? 0) > val);
        return builder;
      },
      gte(col: string, val: string) {
        filters.push((r) => String(r[col] ?? "") >= String(val));
        return builder;
      },
      or(expr: string) {
        const clauses = expr.split(",").map((c) => c.trim()).filter(Boolean);
        filters.push((r) =>
          clauses.some((clause) => {
            const m = /^([^.]+)\.ilike\.%(.*)%$/i.exec(clause);
            if (!m) return false;
            const fieldVal = String(r[m[1]!] ?? "").toLowerCase();
            const needle = m[2]!.replace(/\\([%_\\])/g, "$1").toLowerCase();
            return fieldVal.includes(needle);
          }),
        );
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderBy = { col, ascending: opts?.ascending !== false };
        return builder;
      },
      limit(n: number) {
        sliceLimit = n;
        return builder;
      },
      range(from: number, to: number) {
        sliceStart = Math.max(0, from);
        sliceLimit = Math.max(1, to - from + 1);
        return builder;
      },
      async maybeSingle() {
        const res = await execute();
        const first = Array.isArray(res.data) && res.data.length > 0 ? res.data[0] : null;
        return { data: first, error: res.error };
      },
      then<TResult1 = unknown, TResult2 = never>(
        onfulfilled?: ((value: Awaited<ReturnType<typeof execute>>) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ) {
        return execute().then(onfulfilled, onrejected);
      },
    };
    return builder;
  }

  return {
    state,
    client: {
      from(table: string) {
        return makeBuilder(table);
      },
    } as unknown as SupabaseClient,
  };
}

function createTrackingFirestore(docs: Record<string, Record<string, unknown>>) {
  const queriedCollections: string[] = [];
  const queriedGroups: string[] = [];
  const client: ServerFirestoreClient = {
    async getDocument(docPath: string) {
      const data = docs[docPath];
      if (!data) return null;
      const parts = docPath.split("/");
      return { id: parts[parts.length - 1]!, path: docPath, data: structuredClone(data) };
    },
    async queryCollection(collectionId: string) {
      queriedCollections.push(collectionId);
      const out: Array<{ id: string; path: string; data: Record<string, unknown> }> = [];
      for (const [k, data] of Object.entries(docs)) {
        if (!k.startsWith(`${collectionId}/`)) continue;
        const id = k.slice(collectionId.length + 1);
        if (id.includes("/")) continue;
        out.push({ id, path: k, data: structuredClone(data) });
      }
      return out;
    },
    async queryCollectionGroup(collectionId: string) {
      queriedGroups.push(collectionId);
      const out: Array<{ id: string; path: string; data: Record<string, unknown> }> = [];
      for (const [k, data] of Object.entries(docs)) {
        const marker = `/${collectionId}/`;
        if (!k.includes(marker)) continue;
        const parts = k.split("/");
        out.push({ id: parts[parts.length - 1]!, path: k, data: structuredClone(data) });
      }
      return out;
    },
    async patchDocument() {
      return true;
    },
  };
  return { queriedCollections, queriedGroups, client };
}

console.log("\n=== Running mft-admin Hybrid Supabase Verification Suite ===\n");

await test("1. supabaseServer config enforces server-only secret key and rejects publishable keys", () => {
  assert.equal(supabaseServer.resolveSupabaseServerConfig({}), null);
  assert.equal(
    supabaseServer.resolveSupabaseServerConfig({
      SUPABASE_URL: "https://proj.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "sb_publishable_H_sx2p8cJPEpRG8UIeQ9UQ_uDRfjDmb",
    }),
    null,
  );
  assert.equal(
    supabaseServer.resolveSupabaseServerConfig({
      SUPABASE_URL: "ftp://invalid.example.com",
      SUPABASE_SERVICE_ROLE_KEY: "service_role_secret_xyz",
    }),
    null,
  );
  const valid = supabaseServer.resolveSupabaseServerConfig({
    NEXT_PUBLIC_SUPABASE_URL: "https://qjvuzkuzmczhgzpamhaz.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "sb_secret_test_key_12345",
  });
  assert.deepEqual(valid, {
    url: "https://qjvuzkuzmczhgzpamhaz.supabase.co",
    serviceRoleKey: "sb_secret_test_key_12345",
  });
  assert.equal(supabaseServer.sanitizeIlikeQuery("100%_hack,(or)"), "100\\%\\_hack or");
  assert.equal(
    supabaseServer.buildBilingualSearchText(["  Silk Meadow ", "استراتيجية\nنوفمبر"]),
    "Silk Meadow استراتيجية نوفمبر",
  );
});

await test("2. Admin AI sessions API: 401/403 gates, graceful unconfigured fallback, ops_admin isolation & super_admin allTeam audit", async () => {
  const fetchImpl = createAuthMockFetch();

  const rUnauth = await sessionsHandler.handleAdminAiSessionsGet({
    authHeader: "",
    searchParams: new URLSearchParams(),
    deps: { fetchImpl, env: {}, supabase: null },
  });
  assert.equal(rUnauth.status, 401);

  const rWorker = await sessionsHandler.handleAdminAiSessionsGet({
    authHeader: `Bearer ${TOK_WORKER}`,
    searchParams: new URLSearchParams(),
    deps: { fetchImpl, env: {}, supabase: null },
  });
  assert.equal(rWorker.status, 403);

  const rUnconf = await sessionsHandler.handleAdminAiSessionsGet({
    authHeader: `Bearer ${TOK_OPS}`,
    searchParams: new URLSearchParams(),
    deps: { fetchImpl, env: {}, supabase: null },
  });
  assert.equal(rUnconf.status, 200);
  assert.equal(rUnconf.body.configured, false);
  assert.equal(rUnconf.body.source, "fallback");

  const sbMock = createMockSupabase({
    ai_chat_sessions: [
      {
        id: "worker-sess-1",
        app: "worker",
        owner_uid: "uid_w1",
        owner_email: "ahmed@mft.com",
        owner_name: "Ahmed Ali",
        role: "designer",
        title: "Worker Silk Question",
        message_count: 1,
        flagged_count: 1,
        last_preview: "Bad reply note",
        messages: [{ id: "m1", role: "assistant", content: "Bad reply note", createdAt: 1000, feedback: "down", feedbackNote: "wrong deadline" }],
        search_text: "Worker Silk Question Bad reply note wrong deadline",
        created_at: "2026-12-01T10:00:00.000Z",
        updated_at: "2026-12-01T10:00:00.000Z",
      },
    ],
  });

  // ops_admin saves own session
  const rOpsSave = await sessionsHandler.handleAdminAiSessionsPost({
    authHeader: `Bearer ${TOK_OPS}`,
    body: {
      id: "ops-sess-1",
      title: "Doaa Q4 Plan",
      messages: [
        { id: "u1", role: "user", content: "Show Silk Meadow tasks", createdAt: 2000 },
        { id: "a1", role: "assistant", content: "Here are 3 open tasks", createdAt: 2100 },
      ],
    },
    deps: { fetchImpl, env: {}, supabase: sbMock.client },
  });
  assert.equal(rOpsSave.status, 200);
  assert.equal(rOpsSave.body.source, "supabase");

  // ops_admin requesting allTeam=1 STILL sees only own admin sessions
  const rOpsList = await sessionsHandler.handleAdminAiSessionsGet({
    authHeader: `Bearer ${TOK_OPS}`,
    searchParams: new URLSearchParams("allTeam=1"),
    deps: { fetchImpl, env: {}, supabase: sbMock.client },
  });
  assert.equal(rOpsList.status, 200);
  const opsSessions = rOpsList.body.sessions as Array<{ id: string }>;
  assert.deepEqual(opsSessions.map((s) => s.id), ["ops-sess-1"]);

  // Other ops_admin cannot overwrite or delete Doaa's session -> 403
  const rCrossPost = await sessionsHandler.handleAdminAiSessionsPost({
    authHeader: `Bearer ${TOK_OPS_2}`,
    body: {
      id: "ops-sess-1",
      messages: [{ id: "u2", role: "user", content: "hijack", createdAt: 3000 }],
    },
    deps: { fetchImpl, env: {}, supabase: sbMock.client },
  });
  assert.equal(rCrossPost.status, 403);

  const rCrossDel = await sessionsHandler.handleAdminAiSessionsDelete({
    authHeader: `Bearer ${TOK_OPS_2}`,
    searchParams: new URLSearchParams("id=ops-sess-1"),
    deps: { fetchImpl, env: {}, supabase: sbMock.client },
  });
  assert.equal(rCrossDel.status, 403);

  // super_admin with allTeam=1 + flaggedOnly=1 sees worker flagged session
  const rSuperFlagged = await sessionsHandler.handleAdminAiSessionsGet({
    authHeader: `Bearer ${TOK_SUPER}`,
    searchParams: new URLSearchParams("allTeam=1&flaggedOnly=1"),
    deps: { fetchImpl, env: {}, supabase: sbMock.client },
  });
  assert.equal(rSuperFlagged.status, 200);
  assert.deepEqual(
    (rSuperFlagged.body.sessions as Array<{ id: string }>).map((s) => s.id),
    ["worker-sess-1"],
  );

  // super_admin search q matches across all sessions
  const rSuperSearch = await sessionsHandler.handleAdminAiSessionsGet({
    authHeader: `Bearer ${TOK_SUPER}`,
    searchParams: new URLSearchParams("allTeam=1&q=Q4"),
    deps: { fetchImpl, env: {}, supabase: sbMock.client },
  });
  assert.deepEqual(
    (rSuperSearch.body.sessions as Array<{ id: string }>).map((s) => s.id),
    ["ops-sess-1"],
  );

  // Simulated DB error falls back cleanly without throwing 500
  sbMock.state.forceErrorTable = "ai_chat_sessions";
  const rErr = await sessionsHandler.handleAdminAiSessionsGet({
    authHeader: `Bearer ${TOK_SUPER}`,
    searchParams: new URLSearchParams(),
    deps: { fetchImpl, env: {}, supabase: sbMock.client },
  });
  assert.equal(rErr.status, 200);
  assert.equal(rErr.body.source, "fallback");
});

await test("3. Activity Log API & adminAiContext: RBAC enforced and AI context reads Supabase with 0 Firestore activityLog queries", async () => {
  const fetchImpl = createAuthMockFetch();
  const sbMock = createMockSupabase();
  const nowMs = Date.parse("2026-12-03T12:00:00.000Z");

  // Any admin can POST activity
  const rHrPost = await activityHandler.handleAdminActivityPost({
    authHeader: `Bearer ${TOK_HR}`,
    body: { action: "approved", entity: "exception", entityId: "ex1", label: "Annual Leave · Mona" },
    deps: { fetchImpl, env: {}, supabase: sbMock.client, nowMs },
  });
  assert.equal(rHrPost.status, 200);
  assert.equal(rHrPost.body.source, "supabase");

  const rBadPost = await activityHandler.handleAdminActivityPost({
    authHeader: `Bearer ${TOK_OPS}`,
    body: { action: "updated" },
    deps: { fetchImpl, env: {}, supabase: sbMock.client, nowMs },
  });
  assert.equal(rBadPost.status, 400);

  // GET /api/admin/activity strictly super_admin only
  for (const deniedTok of [TOK_OPS, TOK_HR]) {
    const rDenied = await activityHandler.handleAdminActivityGet({
      authHeader: `Bearer ${deniedTok}`,
      searchParams: new URLSearchParams(),
      deps: { fetchImpl, env: {}, supabase: sbMock.client, nowMs },
    });
    assert.equal(rDenied.status, 403);
  }

  const rSuperGet = await activityHandler.handleAdminActivityGet({
    authHeader: `Bearer ${TOK_SUPER}`,
    searchParams: new URLSearchParams("entity=exception&q=Mona"),
    deps: { fetchImpl, env: {}, supabase: sbMock.client, nowMs },
  });
  assert.equal(rSuperGet.status, 200);
  assert.equal(rSuperGet.body.total, 1);
  assert.equal((rSuperGet.body.items as Array<{ actorEmail: string }>)[0]?.actorEmail, "hr@mft.com");

  // loadAdminAiContext with mock Supabase executes ZERO Firestore queries on `activityLog`
  const fsTracked = createTrackingFirestore({
    "projects/p1": { name: "Silk Meadow", status: "active" },
    "workers/w1": { firstName: "Ahmed", lastName: "Ali", status: "approved", role: "designer" },
    "activityLog/fs1": {
      action: "created",
      entity: "task",
      label: "Firestore Legacy Activity",
      createdAt: new Date(nowMs - 10_000),
    },
  });

  const ctxSb = await adminAiContext.loadAdminAiContext({
    role: "super_admin",
    firestore: fsTracked.client,
    supabase: sbMock.client,
    nowMs,
  });
  assert.equal(fsTracked.queriedCollections.includes("activityLog"), false);
  assert.ok(ctxSb.recentActivity.some((a) => a.label.includes("Mona")));

  // Fallback to Firestore when Supabase unconfigured (`supabase: null`)
  const fsFallback = createTrackingFirestore({
    "projects/p1": { name: "Silk Meadow", status: "active" },
    "workers/w1": { firstName: "Ahmed", lastName: "Ali", status: "approved", role: "designer" },
    "activityLog/fs1": {
      action: "created",
      entity: "task",
      label: "Firestore Legacy Activity",
      createdAt: new Date(nowMs - 10_000),
    },
  });
  const ctxFb = await adminAiContext.loadAdminAiContext({
    role: "super_admin",
    firestore: fsFallback.client,
    supabase: null,
    env: {},
    nowMs,
  });
  assert.equal(fsFallback.queriedCollections.includes("activityLog"), true);
  assert.ok(ctxFb.recentActivity.some((a) => a.label === "Firestore Legacy Activity"));
});

await test("4. Vault Sync API & search_client_vault tool: RBAC, URL validation, email stripping & Supabase-first read", async () => {
  const fetchImpl = createAuthMockFetch();
  const sbMock = createMockSupabase();

  // hr_admin blocked from vault sync
  const rHrPost = await vaultSyncHandler.handleAdminVaultSyncPost({
    authHeader: `Bearer ${TOK_HR}`,
    body: { id: "v1", projectId: "p1", title: "Deck", url: "https://canva.com/design/1" },
    deps: { fetchImpl, env: {}, supabase: sbMock.client },
  });
  assert.equal(rHrPost.status, 403);

  const rHrDel = await vaultSyncHandler.handleAdminVaultSyncDelete({
    authHeader: `Bearer ${TOK_HR}`,
    searchParams: new URLSearchParams("id=v1"),
    deps: { fetchImpl, env: {}, supabase: sbMock.client },
  });
  assert.equal(rHrDel.status, 403);

  // Rejects javascript: URL
  const rBadUrl = await vaultSyncHandler.handleAdminVaultSyncPost({
    authHeader: `Bearer ${TOK_OPS}`,
    body: { id: "v1", projectId: "p1", title: "XSS", url: "javascript:alert(1)" },
    deps: { fetchImpl, env: {}, supabase: sbMock.client },
  });
  assert.equal(rBadUrl.status, 400);

  // ops_admin upserts valid vault link and strips email addresses from actor names
  const rSave = await vaultSyncHandler.handleAdminVaultSyncPost({
    authHeader: `Bearer ${TOK_OPS}`,
    body: {
      id: "v_silk_1",
      projectId: "p_silk",
      projectName: "Silk Meadow",
      clientName: "Silk Meadow Skincare",
      title: "November Strategy Deck",
      url: "https://www.canva.com/design/DAG_SILK_NOV/edit",
      category: "strategy",
      monthKey: "2026-11",
      tags: ["q4", "استراتيجية"],
      createdByName: "doaa@mft.com",
      updatedByName: "Doaa AM",
    },
    deps: { fetchImpl, env: {}, supabase: sbMock.client },
  });
  assert.equal(rSave.status, 200);
  assert.equal(rSave.body.source, "supabase");

  const storedRow = sbMock.state.tables.client_vault_index[0]!;
  assert.equal(storedRow.created_by_name, "Operations Admin");
  assert.equal(storedRow.updated_by_name, "Doaa AM");
  assert.equal(JSON.stringify(storedRow).includes("@"), false);

  // search_client_vault queries Supabase FIRST with ZERO Firestore queryCollectionGroup calls
  const fsTracked = createTrackingFirestore({
    "projects/p_silk/vaultItems/v_fs_only": {
      projectId: "p_silk",
      projectName: "Silk Meadow",
      title: "Firestore Only Link",
      url: "https://drive.google.com/file/d/fs-only",
      category: "assets",
      monthKey: "2026-11",
    },
  });
  const baseCtx: Awaited<ReturnType<typeof adminAiContext.loadAdminAiContext>> = {
    role: "ops_admin",
    actorEmail: "doaa@mft.com",
    todayCairoYmd: "2026-12-03",
    currentMonthKey: "2026-12",
    previousMonthKey: "2026-11",
    workspaceSummary: "",
    recentActivity: [],
    toolStore: {
      projects: [{ id: "p_silk", name: "Silk Meadow", status: "active", projectTypes: [], amEmails: [], amNames: [], workerIds: [], workerNames: [], totalTasks: 0, openTasks: 0, completedTasks: 0, overdueTasks: 0, pendingApprovalTasks: 0 }],
      tasks: [],
      workers: [],
    },
  } as unknown as Awaited<ReturnType<typeof adminAiContext.loadAdminAiContext>>;

  const execSb = adminAiTools.createAdminAiToolExecutor(baseCtx, fsTracked.client, {
    supabase: sbMock.client,
  });
  const resSb = (await execSb("search_client_vault", { query: "استراتيجية silk" })) as {
    totalMatched: number;
    items: Array<{ id: string; title: string }>;
  };
  assert.equal(fsTracked.queriedGroups.length, 0);
  assert.equal(resSb.totalMatched, 1);
  assert.equal(resSb.items[0]?.id, "v_silk_1");

  // Unconfigured fallback queries Firestore collectionGroup
  const execFb = adminAiTools.createAdminAiToolExecutor(baseCtx, fsTracked.client, {
    supabase: null,
    env: {},
  });
  const resFb = (await execFb("search_client_vault", { query: "Firestore Only" })) as {
    totalMatched: number;
    items: Array<{ id: string }>;
  };
  assert.equal(fsTracked.queriedGroups.includes("vaultItems"), true);
  assert.equal(resFb.items[0]?.id, "v_fs_only");

  // Delete removes row from Supabase index
  const rDel = await vaultSyncHandler.handleAdminVaultSyncDelete({
    authHeader: `Bearer ${TOK_OPS}`,
    searchParams: new URLSearchParams("id=v_silk_1&projectId=p_silk"),
    deps: { fetchImpl, env: {}, supabase: sbMock.client },
  });
  assert.equal(rDel.status, 200);
  assert.equal(sbMock.state.tables.client_vault_index.length, 0);
});

await test("5. Backfill mappers strip worker AI telemetry and skip invalid vault URLs", () => {
  const projMap = new Map([["p1", { name: "67 Studio", clientName: "67 Studio" }]]);
  assert.equal(
    backfill.mapVaultDocToIndexRow(
      {
        id: "bad",
        path: "projects/p1/vaultItems/bad",
        data: { title: "Bad", url: "javascript:alert(1)" },
      },
      projMap,
    ),
    null,
  );

  const validVault = backfill.mapVaultDocToIndexRow(
    {
      id: "v10",
      path: "projects/p1/vaultItems/v10",
      data: {
        title: "Shooting Moodboard",
        url: "https://www.figma.com/file/abc",
        createdByName: "gloria@mft.com",
        updatedByName: "Gloria Magdy",
      },
    },
    projMap,
  )!;
  assert.equal(validVault.project_id, "p1");
  assert.equal(validVault.project_name, "67 Studio");
  assert.equal(validVault.created_by_name, "Team");
  assert.equal(validVault.updated_by_name, "Gloria Magdy");

  const workerSessRow = backfill.mapSessionDocToRow({
    id: "ws1",
    path: "aiChatSessions/ws1",
    data: {
      app: "worker",
      ownerUid: "w_omar",
      role: "designer",
      messages: [
        { id: "m1", role: "user", content: "My tasks?", createdAt: 1000 },
        {
          id: "m2",
          role: "assistant",
          content: "You have 2 tasks.",
          createdAt: 1200,
          provider: "groq",
          model: "llama-3.3-70b",
          sttProvider: "groq",
          sttModel: "whisper-large-v3",
          toolCalls: [{ name: "get_my_tasks" }],
          latencyMs: 320,
          feedback: "down",
          feedbackNote: "missing task",
        },
      ],
    },
  })!;
  assert.equal(workerSessRow.app, "worker");
  assert.equal(workerSessRow.flagged_count, 1);
  const msgs = workerSessRow.messages as Array<Record<string, unknown>>;
  assert.equal(msgs[1]?.provider, undefined);
  assert.equal(msgs[1]?.model, undefined);
  assert.equal(msgs[1]?.sttProvider, undefined);
  assert.equal(msgs[1]?.sttModel, undefined);
  assert.equal(msgs[1]?.toolCalls, undefined);
  assert.equal(msgs[1]?.latencyMs, undefined);
  assert.equal(msgs[1]?.feedbackNote, "missing task");
});

await test("6. Security & migration compliance: RLS policies enabled, vercel.json untouched, no auth middleware, no service_role in client code", () => {
  const migrationSql = fs.readFileSync(
    path.join(rootDir, "supabase/migrations/20261203000001_hybrid_ai_offload.sql"),
    "utf8",
  );
  for (const tbl of ["ai_chat_sessions", "activity_logs", "client_vault_index"]) {
    assert.ok(migrationSql.includes(`alter table public.${tbl} enable row level security`), `RLS missing on ${tbl}`);
    assert.ok(migrationSql.includes(`on public.${tbl}`), `Policy missing on ${tbl}`);
  }
  assert.ok(migrationSql.includes("pg_trgm"));
  assert.ok(migrationSql.includes("vector(768)"));

  const vercelJson = fs.readFileSync(path.join(rootDir, "vercel.json"), "utf8");
  assert.ok(vercelJson.includes("0 22 * * *"), "vercel.json cron must stay unchanged");

  assert.equal(fs.existsSync(path.join(srcDir, "middleware.ts")), false);

  const clientFilesToCheck = [
    path.join(srcDir, "lib/admin/aiChatStorage.ts"),
    path.join(srcDir, "lib/admin/activity.ts"),
    path.join(srcDir, "lib/admin/projectVault.ts"),
    path.join(srcDir, "app/admin/activity/page.tsx"),
  ];
  for (const fp of clientFilesToCheck) {
    const content = fs.readFileSync(fp, "utf8");
    assert.equal(content.includes("SUPABASE_SERVICE_ROLE_KEY"), false, `${fp} must not reference service_role key`);
    assert.equal(content.includes("@supabase/supabase-js"), false, `${fp} must not import Supabase client directly`);
  }
});

await test("7. Per-chat memory isolation, Super Admin worker memory audit access, and Firestore write-throttle guards", async () => {
  // 7a. Per-chat memory extraction & isolation between two separate chats
  const memChatA = aiChatMemory.extractChatSessionMemory(
    [
      { role: "user", content: "Remember that Silk Meadow uses Cairo deadline format", createdAt: 1000 },
      { role: "user", content: "Show tasks from 25 شهر 10 لحد 25 شهر 11", createdAt: 2000 },
    ],
    null,
    "2026-12-03",
  );
  const memChatB = aiChatMemory.extractChatSessionMemory(
    [{ role: "user", content: "What is the late policy under HR-POL-2026?", createdAt: 3000 }],
    null,
    "2026-12-03",
  );
  assert.ok(memChatA.facts.some((f) => f.includes("Silk Meadow")));
  assert.equal(memChatA.activeDateRange?.fromDate, "2026-10-25");
  assert.equal(memChatA.activeDateRange?.toDate, "2026-11-25");
  assert.equal(memChatB.activeDateRange ?? null, null, "Separate chat must NOT inherit Chat A's date range");
  assert.equal(aiChatMemory.formatChatMemoryForPrompt(memChatB).includes("Silk Meadow"), false);

  // 7b. Sessions handler stores & returns memory and allows ONLY super_admin to query app=worker
  const sb = createMockSupabase({
    ai_chat_sessions: [
      {
        id: "wrk_mem_1",
        app: "worker",
        owner_uid: "uid_worker",
        owner_email: "esraa@mft.com",
        owner_name: "Esraa Dawood",
        role: "marketing",
        title: "Worker Task Focus",
        message_count: 2,
        flagged_count: 0,
        last_preview: "Remember to prioritize ARC calendar",
        memory_summary: "Topics: My Tasks · Context: Remember to prioritize ARC calendar",
        memory: {
          summary: "Topics: My Tasks · Context: Remember to prioritize ARC calendar",
          facts: ["Remember to prioritize ARC calendar"],
          pinnedNotes: ["Focus on Q4 campaigns"],
          activeTopics: ["My Tasks"],
          updatedAt: 5000,
        },
        messages: [
          { id: "wm1", role: "user", content: "Remember to prioritize ARC calendar", createdAt: 4000 },
          { id: "wm2", role: "assistant", content: "Got it, focusing on ARC calendar.", createdAt: 5000 },
        ],
        created_at: new Date(4000).toISOString(),
        updated_at: new Date(5000).toISOString(),
      },
    ],
  });

  const authFetch = createAuthMockFetch();
  const env = {
    NEXT_PUBLIC_FIREBASE_API_KEY: "test-key",
    SUPABASE_URL: "https://qjvuzkuzmczhgzpamhaz.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "sb_secret_test_key_0001",
  };

  // ops_admin trying allTeam=1&app=worker must ONLY see own admin sessions (never worker chat)
  const rOps = await sessionsHandler.handleAdminAiSessionsGet({
    authHeader: `Bearer ${TOK_OPS}`,
    searchParams: new URLSearchParams("allTeam=1&app=worker"),
    deps: { fetchImpl: authFetch, env, supabase: sb.client },
  });
  assert.equal(rOps.status, 200);
  assert.equal((rOps.body.sessions as unknown[]).length, 0, "ops_admin must never see worker chats");

  // super_admin querying allTeam=1&app=worker gets worker chat WITH saved memory
  const rSuperWorkers = await sessionsHandler.handleAdminAiSessionsGet({
    authHeader: `Bearer ${TOK_SUPER}`,
    searchParams: new URLSearchParams("allTeam=1&app=worker"),
    deps: { fetchImpl: authFetch, env, supabase: sb.client },
  });
  assert.equal(rSuperWorkers.status, 200);
  const workerSessions = rSuperWorkers.body.sessions as Array<{
    id: string;
    app: string;
    memorySummary?: string;
    memory?: { facts: string[]; pinnedNotes?: string[] };
  }>;
  assert.equal(workerSessions.length, 1);
  assert.equal(workerSessions[0]?.app, "worker");
  assert.ok(workerSessions[0]?.memorySummary?.includes("ARC calendar"));
  assert.ok(workerSessions[0]?.memory?.pinnedNotes?.includes("Focus on Q4 campaigns"));

  // Save & explicit reset memory via POST /api/ai/admin/sessions
  const rPostSave = await sessionsHandler.handleAdminAiSessionsPost({
    authHeader: `Bearer ${TOK_OPS}`,
    body: {
      id: "adm_mem_1",
      title: "Report Memory Test",
      memory: memChatA,
      messages: [{ id: "am1", role: "user", content: "Show tasks from 25 شهر 10 لحد 25 شهر 11", createdAt: 2000 }],
    },
    deps: { fetchImpl: authFetch, env, supabase: sb.client },
  });
  assert.equal(rPostSave.status, 200);
  const storedAdm = sb.state.tables.ai_chat_sessions.find((r) => r.id === "adm_mem_1");
  assert.ok(String(storedAdm?.memory_summary || "").includes("2026-10-25"));

  const rPostReset = await sessionsHandler.handleAdminAiSessionsPost({
    authHeader: `Bearer ${TOK_OPS}`,
    body: {
      id: "adm_mem_1",
      memory: null,
      messages: [{ id: "am1", role: "user", content: "Show tasks from 25 شهر 10 لحد 25 شهر 11", createdAt: 2000 }],
    },
    deps: { fetchImpl: authFetch, env, supabase: sb.client },
  });
  assert.equal(rPostReset.status, 200);
  const storedAfterReset = sb.state.tables.ai_chat_sessions.find((r) => r.id === "adm_mem_1");
  assert.equal(storedAfterReset?.memory_summary, "");

  // 7c. adminAiHandler inherits activeDateRange from sessionMemory when raw history scrolled past it
  const aiFirestore = createTrackingFirestore({});
  const rAiFollowUp = await adminAiHandler.handleAdminAiPost(
    `Bearer ${TOK_SUPER}`,
    {
      message: "طب ك hr و حضور",
      history: [{ role: "assistant", content: "Sure, let me know what you need." }],
      sessionMemory: memChatA,
    },
    {
      fetchImpl: authFetch,
      env: { NEXT_PUBLIC_FIREBASE_API_KEY: "test-key" },
      firestore: aiFirestore.client,
      nowMs: Date.parse("2026-12-03T12:00:00.000Z"),
    },
  );
  assert.equal(rAiFollowUp.status, 200);
  const aiDrafts = (rAiFollowUp.body.drafts as Array<{ type: string; startDate?: string; endDate?: string }>) ?? [];
  assert.ok(
    aiDrafts.some(
      (d) =>
        d.type === "generate_report" &&
        d.startDate === "2026-10-25" &&
        d.endDate === "2026-11-25",
    ),
    `Expected generate_report draft to inherit 2026-10-25..2026-11-25 from sessionMemory, got ${JSON.stringify(aiDrafts)}`,
  );

  // 7d. Static checks: migration DDL & reduced Firestore write intervals
  const memSql = fs.readFileSync(
    path.join(rootDir, "supabase/migrations/20261203000002_ai_chat_memory.sql"),
    "utf8",
  );
  assert.ok(memSql.includes("memory_summary") && memSql.includes("memory jsonb"));
  assert.equal(/\bdrop\b/i.test(memSql), false, "Additive migration must contain zero DROP statements");

  const staffShiftCode = fs.readFileSync(
    path.join(srcDir, "components/admin/shift/StaffShiftManager.tsx"),
    "utf8",
  );
  assert.ok(staffShiftCode.includes("300_000"), "StaffShiftManager periodic sync must be throttled to 300_000ms");
  assert.equal(staffShiftCode.includes("}, 60_000);"), false);

  const badgesCode = fs.readFileSync(path.join(srcDir, "lib/admin/useAdminBadges.ts"), "utf8");
  assert.ok(badgesCode.includes("120_000"), "useAdminBadges reconcile watchdog must run at >= 120_000ms");
});

console.log(`\nSummary: ${passed} passed, ${failures.length} failed.`);
if (failures.length > 0) {
  console.error("\nFailures:\n" + failures.join("\n\n"));
  process.exitCode = 1;
}
