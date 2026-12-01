/**
 * Automated verification for MFT Admin Super AI:
 *  1. Auth & strict role security (401/403, no super_admin fallback for non-admins)
 *  2. Role isolation (ops_admin vs hr_admin vs super_admin context, hrefs, and drafts)
 *  3. Multi-provider free AI gateway fallback chain (custom -> opencode -> groq -> gemini -> openrouter -> local)
 *  4. Context size cap (Groq 8K TPM safety <= 6,500 chars) + bilingual Arabic/English local fallback + HR-POL-2026
 *  5. Action/draft sanitization + rate limiting (429) + GET status endpoint secret-safety
 *
 * Run:  node scripts/verify-admin-ai.mts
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
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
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

const aiGateway = await import("../src/lib/server/aiGateway.ts");
const adminAiAuth = await import("../src/lib/server/adminAiAuth.ts");
const adminAiContext = await import("../src/lib/server/adminAiContext.ts");
const adminAiLocal = await import("../src/lib/server/adminAiLocal.ts");
const adminAiHandler = await import("../src/lib/server/adminAiHandler.ts");
const audioTranscribe = await import("../src/lib/server/audioTranscribe.ts");
const voiceSpeech = await import("../src/lib/admin/voiceSpeech.ts");
const csvMod = await import("../src/lib/admin/csv.ts");
const cairoTime = await import("../src/lib/admin/cairoTime.ts");
const navMod = await import("../src/lib/admin/nav.ts");

let passed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    console.log(`  ✗ ${name}\n    ${err instanceof Error ? err.message : String(err)}`);
  }
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createAuthMockFetch(accountsByToken: Record<string, { localId: string; email: string; customAttributes?: string }>) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("identitytoolkit.googleapis.com/v1/accounts:lookup")) {
      const parsed = JSON.parse(String(init?.body || "{}")) as { idToken?: string };
      const acc = parsed.idToken ? accountsByToken[parsed.idToken] : undefined;
      if (!acc) return makeJsonResponse(400, { error: { message: "INVALID_ID_TOKEN" } });
      return makeJsonResponse(200, { users: [acc] });
    }
    return makeJsonResponse(404, { error: "unexpected_url" });
  };
}

function createMockFirestore(docs: Record<string, Record<string, unknown>>) {
  const queriedCollections: string[] = [];
  const queryFilterCounts: Array<{ collection: string; filterCount: number }> = [];
  const fetchedDocs: string[] = [];
  return {
    queriedCollections,
    queryFilterCounts,
    fetchedDocs,
    client: {
      async getDocument(docPath: string) {
        fetchedDocs.push(docPath);
        const data = docs[docPath];
        if (!data) return null;
        const parts = docPath.split("/");
        return { id: parts[parts.length - 1]!, path: docPath, data: structuredClone(data) };
      },
      async queryCollection(
        collectionId: string,
        filters: Array<{ field: string; op: "EQUAL" | "LESS_THAN" | "GREATER_THAN"; value: unknown }>,
      ) {
        queriedCollections.push(collectionId);
        queryFilterCounts.push({ collection: collectionId, filterCount: filters.length });
        const out: Array<{ id: string; path: string; data: Record<string, unknown> }> = [];
        for (const [k, data] of Object.entries(docs)) {
          if (!k.startsWith(`${collectionId}/`)) continue;
          const id = k.slice(collectionId.length + 1);
          if (id.includes("/")) continue;
          let match = true;
          for (const f of filters) {
            if (f.op === "EQUAL" && data[f.field] !== f.value) match = false;
          }
          if (match) out.push({ id, path: k, data: structuredClone(data) });
        }
        return out;
      },
      async patchDocument() {
        return true;
      },
      async createDocument() {
        return "new_doc";
      },
      async createDocumentIfAbsent(_c: string, id: string) {
        return { created: true, id };
      },
    },
  };
}

const TOKEN_SUPER = "tok_super_admin_valid_1234567890";
const TOKEN_OPS_DOAA = "tok_ops_doaa_valid_1234567890";
const TOKEN_OPS_GLORIA = "tok_ops_gloria_valid_1234567890";
const TOKEN_REMOVED_MAYA = "tok_removed_maya_1234567890";
const TOKEN_HR = "tok_hr_admin_valid_1234567890";
const TOKEN_WORKER = "tok_regular_worker_valid_1234567890";
const TOKEN_BAD = "tok_invalid_token_1234567890";

const ACCOUNTS = {
  [TOKEN_SUPER]: { localId: "uid_super", email: "admin@mft.com" },
  [TOKEN_OPS_DOAA]: { localId: "uid_ops_doaa", email: "doaa@mft.com" },
  [TOKEN_OPS_GLORIA]: { localId: "uid_ops_gloria", email: "gloria@mft.com" },
  [TOKEN_REMOVED_MAYA]: { localId: "uid_removed_maya", email: "mayamahmoud@mft.com" },
  [TOKEN_HR]: { localId: "uid_hr", email: "hr@mft.com" },
  [TOKEN_WORKER]: { localId: "uid_worker", email: "sara.worker@mft.com" },
};

const NOW_MS = cairoTime.cairoWallTimeToDate(2026, 11, 26, 14, 0, 0).getTime();
const T10_MS = cairoTime.cairoWallTimeToDate(2026, 11, 26, 10, 0, 0).getTime();
const T1130_MS = cairoTime.cairoWallTimeToDate(2026, 11, 26, 11, 30, 0).getTime();

const SAMPLE_DOCS: Record<string, Record<string, unknown>> = {
  "workers/w1": {
    firstName: "Ahmed",
    lastName: "Ali",
    department: "development",
    role: "engineer",
    status: "approved",
    hourlyRate: 150,
    expectedSalary: 25000,
  },
  "workers/w2": {
    firstName: "Mona",
    lastName: "Hassan",
    department: "design",
    role: "designer",
    status: "approved",
    hourlyRate: 120,
  },
  "workers/w3": {
    firstName: "New",
    lastName: "Applicant",
    department: "marketing",
    role: "specialist",
    status: "pending",
  },
  "projects/p1": {
    name: "ARC Launch",
    clientName: "ARC Motors",
    status: "active",
    accountId: "acc1",
    accountManagerEmail: "doaa@mft.com",
    accountManagerName: "Doaa",
  },
  "projects/p2": {
    name: "Cairo Reels",
    clientName: "Cairo Coffee",
    status: "active",
    accountId: "acc2",
    accountManagerEmail: "gloria@mft.com",
    accountManagerName: "Gloria",
  },
  "workspaceAccounts/acc1": {
    name: "ARC Motors",
    ownerEmail: "doaa@mft.com",
    ownerName: "Doaa",
    status: "active",
    priority: "high",
    linkedProjectIds: ["p1"],
  },
  "workspaceAccounts/acc2": {
    name: "Cairo Coffee",
    ownerEmail: "gloria@mft.com",
    ownerName: "Gloria",
    status: "active",
    priority: "normal",
    linkedProjectIds: ["p2"],
  },
  "tasks/t1": {
    title: "Finalize landing page",
    status: "pending-approval",
    assignedTo: "w1",
    assignedWorkerName: "Ahmed Ali",
    assignedByName: "Doaa",
    assignedByEmail: "doaa@mft.com",
    projectId: "p1",
    projectName: "ARC Launch",
    accountId: "acc1",
    dueDate: "2026-11-24",
  },
  "tasks/t2": {
    title: "Social media grid",
    status: "in-progress",
    assignedTo: "w2",
    assignedWorkerName: "Mona Hassan",
    projectId: "p1",
    projectName: "ARC Launch",
    accountId: "acc1",
    dueDate: "2026-11-20",
  },
  "tasks/t3": {
    title: "Shoot Gloria coffee reel",
    status: "pending-approval",
    assignedTo: "w2",
    assignedWorkerName: "Mona Hassan",
    assignedByName: "Gloria",
    assignedByEmail: "gloria@mft.com",
    projectId: "p2",
    projectName: "Cairo Reels",
    accountId: "acc2",
    dueDate: "2026-11-22",
  },
  "submissions/sub1": { name: "Karim Client", company: "Nile Co", service: "branding", status: "new" },
  "settings/client_portals_v1": {
    portals: [{ brandName: "ARC Motors", feedPosts: [1, 2], dailyStories: [1, 2, 3] }],
  },
  "workSessions/w1_2026-11-26": {
    workerId: "w1",
    workerName: "Ahmed Ali",
    date: "2026-11-26",
    isActive: true,
    startTime: new Date(T10_MS),
    segmentStartAt: new Date(T10_MS),
    presenceStatus: "active",
  },
  "workSessions/w2_2026-11-26": {
    workerId: "w2",
    workerName: "Mona Hassan",
    date: "2026-11-26",
    isActive: true,
    startTime: new Date(T1130_MS),
    segmentStartAt: new Date(T1130_MS),
    presenceStatus: "idle",
  },
  "exceptionRequests/ex1": {
    workerId: "w1",
    workerName: "Ahmed Ali",
    type: "overtime",
    status: "pending",
    exceptionDate: "2026-11-26",
    lateMinutes: 120,
  },
  "reimbursements/rb1": {
    workerId: "w2",
    workerName: "Mona Hassan",
    type: "outdoor",
    stage: "review",
    amount: 240,
  },
  "settings/hr": {
    standardHours: 8,
    shiftStartTime: "10:00",
    lateCutoffTime: "11:00",
    graceMinutes: 60,
    policy2026Enabled: true,
  },
  "activityLog/act1": {
    action: "approved",
    entity: "exception",
    label: "Overtime · Ahmed Ali",
    createdAt: new Date(NOW_MS - 300_000),
  },
};

console.log("\n[1] Auth & strict role security");

await test("401 on missing or invalid Firebase ID token", async () => {
  const mockFetch = createAuthMockFetch(ACCOUNTS);
  const rMissing = await adminAiHandler.handleAdminAiPost(null, { message: "hello" }, { fetchImpl: mockFetch, env: {} });
  assert.equal(rMissing.status, 401);

  const rBad = await adminAiHandler.handleAdminAiPost(
    `Bearer ${TOKEN_BAD}`,
    { message: "hello" },
    { fetchImpl: mockFetch, env: {} },
  );
  assert.equal(rBad.status, 401);
});

await test("403 on valid non-admin worker & removed mayamahmoud@mft.com tokens (NEVER defaults to super_admin!)", async () => {
  const mockFetch = createAuthMockFetch(ACCOUNTS);
  for (const deniedToken of [TOKEN_WORKER, TOKEN_REMOVED_MAYA]) {
    const rPost = await adminAiHandler.handleAdminAiPost(
      `Bearer ${deniedToken}`,
      { message: "Give me studio briefing" },
      { fetchImpl: mockFetch, env: {} },
    );
    assert.equal(rPost.status, 403);

    const rGet = await adminAiHandler.handleAdminAiGet(`Bearer ${deniedToken}`, { fetchImpl: mockFetch, env: {} });
    assert.equal(rGet.status, 403);
  }
});

await test("Strict role resolution accepts doaa@mft.com & gloria@mft.com as ops_admin, rejects mayamahmoud@mft.com, & supports claims/env", async () => {
  assert.equal(adminAiAuth.resolveStrictAdminRole("admin@mft.com"), "super_admin");
  assert.equal(adminAiAuth.resolveStrictAdminRole("doaa@mft.com"), "ops_admin");
  assert.equal(adminAiAuth.resolveStrictAdminRole("gloria@mft.com"), "ops_admin");
  assert.equal(adminAiAuth.resolveStrictAdminRole("DOAA@MFT.COM"), "ops_admin");
  assert.equal(adminAiAuth.resolveStrictAdminRole("GLORIA@MFT.COM"), "ops_admin");
  assert.equal(adminAiAuth.resolveStrictAdminRole("mayamahmoud@mft.com"), null);
  assert.equal(adminAiAuth.resolveStrictAdminRole("hr@mft.com"), "hr_admin");
  assert.equal(adminAiAuth.resolveStrictAdminRole("random.worker@mft.com"), null);
  assert.equal(navMod.ADMIN_ACCOUNTS["doaa@mft.com"], "ops_admin");
  assert.equal(navMod.ADMIN_ACCOUNTS["gloria@mft.com"], "ops_admin");
  assert.equal(navMod.ADMIN_ACCOUNTS["mayamahmoud@mft.com"], undefined);
  assert.deepEqual([...navMod.ACCOUNT_MANAGER_EMAILS], ["doaa@mft.com", "gloria@mft.com"]);

  // AM-1: Strict client-side resolveAdminRole MUST NEVER default unknown/removed emails to super_admin
  assert.equal(navMod.resolveAdminRole("mayamahmoud@mft.com"), null);
  assert.equal(navMod.resolveAdminRole("worker@mft.com"), null);
  assert.equal(navMod.resolveAdminRole(""), null);
  assert.equal(navMod.resolveAdminRole(null), null);
  assert.equal(navMod.resolveAdminRole("doaa@mft.com"), "ops_admin");
  assert.equal(navMod.resolveAdminRole("GLORIA@MFT.COM"), "ops_admin");
  assert.equal(navMod.resolveAdminRole("hr@mft.com"), "hr_admin");
  assert.equal(navMod.resolveAdminRole("admin@mft.com"), "super_admin");
  assert.equal(navMod.resolveAdminRole("custom.super@mft.com", { admin: true }), "super_admin");
  assert.equal(navMod.resolveAdminRole("custom.super@mft.com", { role: "super_admin" }), "super_admin");
  assert.equal(navMod.resolveAdminRole("custom.ops@mft.com", { role: "ops_admin" }), "ops_admin");
  assert.equal(navMod.resolveAdminRole("custom.hr@mft.com", { role: "hr_admin" }), "hr_admin");
  assert.equal(navMod.resolveAdminRole("worker@mft.com", { role: "worker" }), null);
  assert.equal(
    adminAiAuth.resolveStrictAdminRole("custom.hr@mft.com", JSON.stringify({ role: "hr_admin" })),
    "hr_admin",
  );
  assert.equal(
    adminAiAuth.resolveStrictAdminRole("extra.ops@mft.com", null, { ADMIN_OPS_EMAILS: "extra.ops@mft.com" }),
    "ops_admin",
  );

  // End-to-end auth check: both Doaa and Gloria authenticate as ops_admin and stay blocked from HR data
  const mockFetch = createAuthMockFetch(ACCOUNTS);
  const mockDb = createMockFirestore(SAMPLE_DOCS);
  const limiter = new adminAiHandler.AdminAiRateLimiter();
  for (const opsTok of [TOKEN_OPS_DOAA, TOKEN_OPS_GLORIA]) {
    const rGet = await adminAiHandler.handleAdminAiGet(`Bearer ${opsTok}`, { fetchImpl: mockFetch, env: {} });
    assert.equal(rGet.status, 200);
    assert.equal(rGet.body.role, "ops_admin");

    const rPost = await adminAiHandler.handleAdminAiPost(
      `Bearer ${opsTok}`,
      { message: "Who is late today and what is payroll?", pathname: "/admin/projects" },
      { fetchImpl: mockFetch, firestore: mockDb.client, env: {}, rateLimiter: limiter, nowMs: NOW_MS },
    );
    assert.equal(rPost.status, 200);
    assert.match(String(rPost.body.reply), /ops_admin|restricted/i);
  }
});

console.log("\n[2] Role isolation (ops_admin vs hr_admin vs super_admin)");

await test("ops_admin keeps private workspaceAccounts/tasks/HR/submissions/portals isolated while listing studio projects tagged [in_my_workspace] vs [studio]", async () => {
  const mockDb = createMockFirestore(SAMPLE_DOCS);
  const ctx = await adminAiContext.loadAdminAiContext({
    role: "ops_admin",
    actorEmail: "doaa@mft.com",
    pathname: "/admin/workspace",
    firestore: mockDb.client,
    nowMs: NOW_MS,
  });

  assert.ok(ctx.ops, "ops_admin should receive scoped My Workspace snapshot");
  assert.equal(ctx.ops!.workspaceAccountsTotal, 1, "Doaa must ONLY see her own account (not Gloria's)");
  assert.equal(ctx.ops!.workspaceAccounts[0].name, "ARC Motors");
  assert.equal(ctx.ops!.workspaceAccounts[0].ownerName, "Doaa");
  assert.equal(ctx.ops!.projectsTotal, 2, "All studio projects appear in /admin/projects for both AMs");
  assert.equal(ctx.ops!.myWorkspaceProjectsCount, 1, "Only 1 project is in Doaa's workspace");
  const p1 = ctx.ops!.activeProjects.find((p) => p.id === "p1")!;
  const p2 = ctx.ops!.activeProjects.find((p) => p.id === "p2")!;
  assert.equal(p1.inMyWorkspace, true);
  assert.equal(p1.accountId, "acc1");
  assert.equal(p2.inMyWorkspace, false);
  assert.equal(p2.accountId, undefined, "Gloria's private accountId MUST NOT leak onto studio project for Doaa");
  assert.equal(ctx.ops!.pendingApprovalTasks.length, 1, "Doaa must ONLY see her own pending review task");
  assert.equal(ctx.ops!.pendingApprovalTasks[0].assignedBy, "Doaa");
  assert.equal(ctx.ops!.newSubmissionsCount, 0, "ops_admin must NOT see submissions");
  assert.equal(ctx.ops!.clientPortalsCount, 0, "ops_admin must NOT see client portals");
  assert.equal(ctx.hr, undefined, "ops_admin MUST NOT receive HR snapshot");
  assert.equal(ctx.recentActivity, undefined, "ops_admin MUST NOT receive activityLog");
  assert.equal(mockDb.queriedCollections.includes("workSessions"), false);
  assert.equal(mockDb.queriedCollections.includes("exceptionRequests"), false);
  assert.equal(mockDb.queriedCollections.includes("reimbursements"), false);
  assert.equal(mockDb.queriedCollections.includes("submissions"), false);
  assert.equal(mockDb.fetchedDocs.includes("settings/client_portals_v1"), false);

  const serialized = adminAiContext.serializeAdminContext(ctx);
  assert.equal(serialized.includes("hourlyRate"), false);
  assert.equal(serialized.includes("25000"), false);
  assert.match(serialized, /\[in_my_workspace\]/);
  assert.match(serialized, /\[studio\]/);
  assert.equal(serialized.includes("acc2"), false, "Gloria's workspaceAccount ID MUST NEVER appear in Doaa's context");
  assert.equal(serialized.includes("Shoot Gloria"), false, "Gloria's task MUST NEVER appear in Doaa's context");

  // Verify symmetric isolation for Gloria
  const gloriaDb = createMockFirestore(SAMPLE_DOCS);
  const gloriaCtx = await adminAiContext.loadAdminAiContext({
    role: "ops_admin",
    actorEmail: "gloria@mft.com",
    pathname: "/admin/workspace",
    firestore: gloriaDb.client,
    nowMs: NOW_MS,
  });
  assert.equal(gloriaCtx.ops!.workspaceAccountsTotal, 1);
  assert.equal(gloriaCtx.ops!.workspaceAccounts[0].name, "Cairo Coffee");
  assert.equal(gloriaCtx.ops!.activeProjects.find((p) => p.id === "p2")?.inMyWorkspace, true);
  assert.equal(gloriaCtx.ops!.activeProjects.find((p) => p.id === "p1")?.inMyWorkspace, false);
  assert.equal(gloriaCtx.ops!.activeProjects.find((p) => p.id === "p1")?.accountId, undefined);
  const gloriaSerialized = adminAiContext.serializeAdminContext(gloriaCtx);
  assert.equal(gloriaSerialized.includes("acc1"), false, "Doaa's workspaceAccount ID MUST NEVER appear in Gloria's context");

  // Role-boundary denial on HR query
  const localHrAttempt = adminAiLocal.runAdminAiLocal("Who is late today and what is payroll?", ctx);
  assert.match(localHrAttempt.reply, /ops_admin|restricted/i);
  assert.equal(localHrAttempt.draft, null);

  // Action & draft sanitizers allow ONLY /admin/workspace & /admin/projects hrefs for ops_admin
  const filteredActions = adminAiLocal.sanitizeAdminAiActions(
    [
      { label: "Workspace Projects", href: "/admin/workspace?tab=projects" },
      { label: "My Projects", href: "/admin/projects" },
      { label: "Studio Tasks", href: "/admin/tasks" },
      { label: "Submissions", href: "/admin/submissions" },
      { label: "Client Portal", href: "/admin/client-portal" },
      { label: "HR Secret", href: "/admin/hr" },
      { label: "Exceptions", href: "/admin/exceptions?status=pending" },
      { label: "Evil", href: "https://evil.example/phish" },
    ],
    "ops_admin",
  );
  assert.deepEqual(
    filteredActions.map((a) => a.href),
    ["/admin/workspace?tab=projects", "/admin/projects"],
  );
  assert.equal(
    adminAiLocal.sanitizeAdminAiDraft(
      { type: "send_hr_alert", title: "Test", message: "Msg", alertType: "urgent", priority: "high", recipient: "all" },
      "ops_admin",
      ctx,
    ),
    null,
  );
  // Creating a task draft referencing Gloria's private accountId (acc2) MUST strip accountId while allowing studio project p2!
  const studioProjForeignAccDraft = adminAiLocal.sanitizeAdminAiDraft(
    { type: "create_task", title: "Ship hero", description: "Update copy", department: "design", priority: "high", projectId: "p2", accountId: "acc2" },
    "ops_admin",
    ctx,
  );
  assert.ok(studioProjForeignAccDraft && studioProjForeignAccDraft.type === "create_task");
  assert.equal(studioProjForeignAccDraft.projectId, "p2", "Studio project visible in /admin/projects is allowed");
  assert.equal(studioProjForeignAccDraft.accountId, undefined, "Foreign workspaceAccount ID MUST be stripped for ops_admin");

  const ownProjDraft = adminAiLocal.sanitizeAdminAiDraft(
    { type: "create_task", title: "Ship hero", description: "Update copy", department: "design", priority: "high", projectId: "p1" },
    "ops_admin",
    ctx,
  );
  assert.ok(ownProjDraft && ownProjDraft.type === "create_task");
  assert.equal(ownProjDraft.projectId, "p1", "Own projectId should be preserved for ops_admin");
  assert.equal(ownProjDraft.accountId, "acc1", "Own accountId should be preserved for ops_admin");
});

await test("hr_admin never fetches Ops/Client Portal collections and strips Ops hrefs & drafts", async () => {
  const mockDb = createMockFirestore(SAMPLE_DOCS);
  const ctx = await adminAiContext.loadAdminAiContext({
    role: "hr_admin",
    pathname: "/admin/hr",
    firestore: mockDb.client,
    nowMs: NOW_MS,
  });

  assert.ok(ctx.hr, "hr_admin should receive HR snapshot");
  assert.equal(ctx.ops, undefined, "hr_admin MUST NOT receive Ops snapshot");
  assert.equal(mockDb.queriedCollections.includes("projects"), false);
  assert.equal(mockDb.queriedCollections.includes("workspaceAccounts"), false);
  assert.equal(mockDb.queriedCollections.includes("tasks"), false);
  assert.equal(mockDb.queriedCollections.includes("submissions"), false);
  assert.equal(mockDb.fetchedDocs.includes("settings/client_portals_v1"), false);
  assert.equal(ctx.hr!.liveOnlineWorkers.length, 2);
  assert.equal(ctx.hr!.lateTodayWorkers.length, 1);
  assert.equal(ctx.hr!.idleTodayWorkers.length, 1);

  const localOpsAttempt = adminAiLocal.runAdminAiLocal("Summarize new client leads and create task", ctx);
  assert.match(localOpsAttempt.reply, /hr_admin|restricted/i);
  assert.equal(localOpsAttempt.draft, null);

  const filteredActions = adminAiLocal.sanitizeAdminAiActions(
    [
      { label: "HR", href: "/admin/hr" },
      { label: "Work Sessions", href: "/admin/work-sessions?status=idle" },
      { label: "Client Portal", href: "/admin/client-portal" },
      { label: "Tasks", href: "/admin/tasks" },
    ],
    "hr_admin",
  );
  assert.deepEqual(
    filteredActions.map((a) => a.href),
    ["/admin/hr", "/admin/work-sessions?status=idle"],
  );
  assert.equal(
    adminAiLocal.sanitizeAdminAiDraft(
      { type: "create_task", title: "Bad", description: "No", department: "design", priority: "high" },
      "hr_admin",
      ctx,
    ),
    null,
  );
  assert.ok(
    adminAiLocal.sanitizeAdminAiDraft(
      { type: "send_hr_alert", title: "Reminder", message: "Check in", alertType: "shift_reminder", priority: "high", recipient: "all" },
      "hr_admin",
      ctx,
    ),
  );
});

await test("super_admin gets full Ops + HR + recentActivity, single-filter OT query, strict route sanitization, & all 4 draft types", async () => {
  const mockDb = createMockFirestore({
    ...SAMPLE_DOCS,
    "workSessions/w1_2026-11-26": {
      workerId: "w1",
      workerName: "Ahmed Ali",
      date: "2026-11-26",
      isActive: true,
      startTime: new Date(T10_MS),
      segmentStartAt: new Date(T10_MS),
      presenceStatus: "active",
    },
    // Pending 120m OT MUST NOT extend hours; approved 60m OT DOES extend hours
    "exceptionRequests/ex_approved_ot": {
      workerId: "w1",
      workerName: "Ahmed Ali",
      type: "overtime",
      status: "approved",
      exceptionDate: "2026-11-26",
      lateMinutes: 60,
    },
  });
  // Evaluate at 19:00 Cairo (9h after 10:00): approved 60m OT allows 9.0h (not 10h from pending ex1!)
  const t19Ms = cairoTime.cairoWallTimeToDate(2026, 11, 26, 19, 0, 0).getTime();
  const ctx = await adminAiContext.loadAdminAiContext({
    role: "super_admin",
    pathname: "/admin",
    firestore: mockDb.client,
    nowMs: t19Ms,
  });

  assert.ok(ctx.ops);
  assert.ok(ctx.hr);
  assert.equal(ctx.recentActivity?.length, 1);

  // AI-A2: Never issue multi-field composite queries (no Firestore composite index dependency)
  const badComposite = mockDb.queryFilterCounts.filter((q) => q.filterCount > 1);
  assert.deepEqual(badComposite, [], "All Firestore queries in adminAiContext must use <= 1 filter");
  const w1Live = ctx.hr!.liveOnlineWorkers.find((w) => w.name === "Ahmed Ali");
  assert.equal(w1Live?.hours, 9, "Approved 60m OT must extend live hours to 9h while ignoring pending OT");

  // AI-A3: Even super_admin rejects /admin/login, traversal (..), unknown & prefix-spoofed routes
  const superActions = adminAiLocal.sanitizeAdminAiActions(
    [
      { label: "Overview", href: "/admin" },
      { label: "Policy Lab", href: "/admin/hr/policy-lab" },
      { label: "Login", href: "/admin/login" },
      { label: "Traversal", href: "/admin/hr/../login" },
      { label: "Hallucinated", href: "/admin/nonexistent-secret" },
      { label: "Prefix Spoof", href: "/admin/hr-fake" },
    ],
    "super_admin",
  );
  assert.deepEqual(
    superActions.map((a) => a.href),
    ["/admin", "/admin/hr/policy-lab"],
  );

  assert.ok(adminAiLocal.sanitizeAdminAiDraft({ type: "create_task", title: "T", description: "D", department: "design", priority: "low" }, "super_admin", ctx));
  assert.ok(adminAiLocal.sanitizeAdminAiDraft({ type: "send_hr_alert", title: "A", message: "M", alertType: "system_announcement", priority: "high", recipient: "all" }, "super_admin", ctx));
  assert.ok(adminAiLocal.sanitizeAdminAiDraft({ type: "client_reply_draft", subject: "S", body: "Hello", language: "en" }, "super_admin", ctx));
  assert.ok(adminAiLocal.sanitizeAdminAiDraft({ type: "hr_notice_draft", title: "N", body: "Notice", language: "en" }, "super_admin", ctx));

  // Super Admin shared accounts & projects detection + local Q&A
  const sharedDb = createMockFirestore({
    ...SAMPLE_DOCS,
    "workspaceAccounts/acc_gloria_arc": {
      name: "ARC Motors",
      ownerEmail: "gloria@mft.com",
      ownerName: "Gloria",
      status: "active",
      priority: "high",
      linkedProjectIds: ["p1"],
    },
    "projects/p1": {
      ...SAMPLE_DOCS["projects/p1"],
      accountIds: ["acc1", "acc_gloria_arc"],
      accountManagerEmails: ["doaa@mft.com", "gloria@mft.com"],
      accountManagerNames: ["Doaa", "Gloria"],
    },
  });
  const sharedCtx = await adminAiContext.loadAdminAiContext({
    role: "super_admin",
    pathname: "/admin/workspace",
    firestore: sharedDb.client,
    nowMs: t19Ms,
  });
  assert.equal(sharedCtx.ops?.sharedAccounts?.length, 1);
  assert.equal(sharedCtx.ops!.sharedAccounts![0].name, "ARC Motors");
  assert.deepEqual(sharedCtx.ops!.sharedAccounts![0].owners, ["Doaa", "Gloria"]);
  const serializedShared = adminAiContext.serializeAdminContext(sharedCtx);
  assert.match(serializedShared, /Shared Accounts \(Both AMs working together\): ARC Motors/);
  const localShared = adminAiLocal.runAdminAiLocal("Which accounts are both AMs working on together?", sharedCtx);
  assert.match(localShared.reply, /ARC Motors/);
  assert.match(localShared.reply, /Doaa \+ Gloria/);
  assert.ok(localShared.actions.some((a) => a.href === "/admin/workspace?tab=who-works&am=shared"));
});

console.log("\n[3] Multi-provider free AI gateway fallback chain");

await test("Full fallback chain: custom (503) -> opencode (403) -> groq (429) -> gemini (200)", async () => {
  const calls: string[] = [];
  const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    if (url.startsWith("https://custom.local/v1/chat/completions")) {
      return makeJsonResponse(503, { error: "down" });
    }
    if (url.startsWith("https://opencode.ai/zen/v1/chat/completions")) {
      return makeJsonResponse(403, { error: "FreeTierError" });
    }
    if (url.startsWith("https://api.groq.com/openai/v1/chat/completions")) {
      return makeJsonResponse(429, { error: "rate_limited" });
    }
    if (url.includes("generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent")) {
      const body = JSON.parse(String(init?.body || "{}")) as {
        systemInstruction?: { parts?: Array<{ text?: string }> };
        contents?: Array<{ role?: string }>;
      };
      assert.ok(body.systemInstruction?.parts?.[0]?.text, "Gemini request must include systemInstruction");
      assert.equal(body.contents?.[0]?.role, "user");
      return makeJsonResponse(200, {
        candidates: [{ content: { parts: [{ text: "Studio is healthy.\n```mft-actions\n{\"actions\":[{\"label\":\"HR\",\"href\":\"/admin/hr\"}]}\n```" }] } }],
      });
    }
    return makeJsonResponse(500, { error: "unexpected" });
  };

  const res = await aiGateway.callAiGateway(
    {
      systemPrompt: "You are MFT Super AI.",
      messages: [{ role: "user", content: "Briefing?" }],
    },
    {
      fetchImpl: mockFetch,
      env: {
        AI_BASE_URL: "https://custom.local/v1",
        AI_MODEL: "local-llama",
        OPENCODE_API_KEY: "oc_test",
        GROQ_API_KEY: "gsk_test",
        GEMINI_API_KEY: "AIza_test",
        OPENROUTER_API_KEY: "sk_or_test",
      },
    },
  );

  assert.equal(res.ok, true);
  assert.equal(res.provider, "gemini");
  assert.equal(res.model, "gemini-2.5-flash");
  assert.ok(calls.some((u) => u.includes("custom.local")));
  assert.ok(calls.some((u) => u.includes("opencode.ai/zen")));
  assert.ok(calls.some((u) => u.includes("api.groq.com")));
  assert.equal(calls.some((u) => u.includes("openrouter.ai")), false, "Should stop once Gemini succeeds");

  const extracted = aiGateway.extractMftActionsBlock(res.text);
  assert.equal(extracted.cleanReply, "Studio is healthy.");
  assert.ok(Array.isArray(extracted.parsed?.actions));
});

await test("Gemini auto-detects Vertex AI Express (AQ.) vs AI Studio (AIza...) with x-goog-api-key header & model fallback", async () => {
  const vertexCalls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  const mockVertexFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = JSON.parse(String(init?.body || "{}"));
    vertexCalls.push({ url, headers, body });

    // Simulate gemini-2.5-flash 404 -> falls back cleanly to gemini-2.5-flash-lite on Vertex Express
    if (url.includes("/models/gemini-2.5-flash:generateContent")) {
      return makeJsonResponse(404, { error: "not_found" });
    }
    if (url === "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash-lite:generateContent") {
      return makeJsonResponse(200, {
        candidates: [{ content: { parts: [{ text: "Vertex Express response OK" }] } }],
      });
    }
    return makeJsonResponse(500, {});
  };

  const aqKey = "AQ.Ab8RN6MockVertexExpressKey12345";
  const rVertex = await aiGateway.callAiGateway(
    {
      systemPrompt: "Sys",
      messages: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello" },
        { role: "user", content: "Briefing" },
      ],
    },
    { fetchImpl: mockVertexFetch, env: { GEMINI_API_KEY: aqKey } },
  );

  assert.equal(rVertex.ok, true);
  assert.equal(rVertex.provider, "gemini");
  assert.equal(rVertex.model, "gemini-2.5-flash-lite");
  assert.equal(rVertex.text, "Vertex Express response OK");
  assert.equal(vertexCalls.length, 2);
  for (const c of vertexCalls) {
    assert.ok(c.url.startsWith("https://aiplatform.googleapis.com/v1/publishers/google/models/"));
    assert.equal(c.url.includes(aqKey), false, "API key MUST NEVER appear in URL");
    assert.equal(c.headers["x-goog-api-key"], aqKey);
    const contents = (c.body as { contents?: Array<{ role?: string }> }).contents ?? [];
    assert.deepEqual(
      contents.map((x) => x.role),
      ["user", "model", "user"],
      "Every contents entry must carry explicit role",
    );
  }

  // Standard AI Studio key (AIza...) routes to generativelanguage.googleapis.com with x-goog-api-key header
  let studioUrl = "";
  let studioHeaderKey = "";
  const aizaKey = "AIzaSyMockStudioKey67890";
  const rStudio = await aiGateway.callAiGateway(
    { systemPrompt: "Sys", messages: [{ role: "user", content: "Hi" }] },
    {
      fetchImpl: async (input, init) => {
        studioUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        studioHeaderKey = ((init?.headers ?? {}) as Record<string, string>)["x-goog-api-key"] ?? "";
        return makeJsonResponse(200, {
          candidates: [{ content: { parts: [{ text: "AI Studio OK" }] } }],
        });
      },
      env: { GEMINI_API_KEY: aizaKey },
    },
  );
  assert.equal(rStudio.ok, true);
  assert.equal(studioUrl, "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
  assert.equal(studioUrl.includes(aizaKey), false, "API key MUST NEVER appear in URL");
  assert.equal(studioHeaderKey, aizaKey);
});

await test("OpenRouter fallback sends HTTP-Referer + X-Title and handles malformed mft-actions JSON safely", async () => {
  let sawHeaders: Record<string, string> = {};
  const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://openrouter.ai/api/v1/chat/completions")) {
      sawHeaders = (init?.headers ?? {}) as Record<string, string>;
      return makeJsonResponse(200, {
        choices: [{ message: { content: "Hello from OpenRouter.\n```mft-actions\n{not valid json\n```" } }],
      });
    }
    return makeJsonResponse(429, {});
  };

  const res = await aiGateway.callAiGateway(
    { systemPrompt: "sys", messages: [{ role: "user", content: "hi" }] },
    {
      fetchImpl: mockFetch,
      env: { OPENROUTER_API_KEY: "sk-or-test" },
    },
  );

  assert.equal(res.ok, true);
  assert.equal(res.provider, "openrouter");
  assert.equal(res.model, "openrouter/free");
  assert.equal(sawHeaders["X-Title"], "MFT Studio AI");
  assert.ok(sawHeaders["HTTP-Referer"]);

  const extracted = aiGateway.extractMftActionsBlock(res.text);
  assert.equal(extracted.cleanReply, "Hello from OpenRouter.");
  assert.equal(extracted.parsed, null);
});

await test("Zero external keys falls back seamlessly to local mode with setupHint=true", async () => {
  const mockDb = createMockFirestore(SAMPLE_DOCS);
  const mockFetch = createAuthMockFetch(ACCOUNTS);
  const limiter = new adminAiHandler.AdminAiRateLimiter();

  const res = await adminAiHandler.handleAdminAiPost(
    `Bearer ${TOKEN_SUPER}`,
    { message: "ملخص الحضور اليوم ومين متأخر؟", pathname: "/admin/hr" },
    { fetchImpl: mockFetch, firestore: mockDb.client, env: {}, rateLimiter: limiter, nowMs: NOW_MS },
  );

  assert.equal(res.status, 200);
  assert.equal(res.body.mode, "local");
  assert.equal(res.body.provider, "local");
  assert.equal(res.body.setupHint, true);
  assert.match(String(res.body.reply), /Ahmed Ali/);
  assert.match(String(res.body.reply), /Mona Hassan/);
});

console.log("\n[4] Context size cap (Groq 8K TPM safety) & HR-POL-2026 local accuracy");

await test("Huge workspace serializes strictly <= 6,500 chars for Groq 8K TPM safety", async () => {
  const hugeDocs: Record<string, Record<string, unknown>> = {
    "settings/hr": { standardHours: 8, shiftStartTime: "10:00", lateCutoffTime: "11:00", policy2026Enabled: true },
  };
  for (let i = 0; i < 80; i++) {
    hugeDocs[`workers/w${i}`] = {
      firstName: `WorkerNumber${i}WithAVeryLongName`,
      lastName: `FamilyName${i}`,
      department: "development",
      role: "senior_engineer",
      status: "approved",
    };
    hugeDocs[`projects/p${i}`] = {
      name: `Enterprise Studio Project Alpha Beta Gamma ${i}`,
      clientName: `Client Organization Long Name ${i}`,
      status: "active",
    };
    hugeDocs[`tasks/t${i}`] = {
      title: `Deliverable Milestone With Extended Description ${i}`,
      status: i % 2 === 0 ? "pending-approval" : "in-progress",
      assignedWorkerName: `WorkerNumber${i}`,
      projectName: `Enterprise Studio Project ${i}`,
      dueDate: "2026-11-10",
    };
    hugeDocs[`workSessions/w${i}_2026-11-26`] = {
      workerId: `w${i}`,
      workerName: `WorkerNumber${i}`,
      date: "2026-11-26",
      isActive: true,
      startTime: new Date(T1130_MS),
      segmentStartAt: new Date(T1130_MS),
      presenceStatus: "idle",
    };
  }
  const mockDb = createMockFirestore(hugeDocs);
  const ctx = await adminAiContext.loadAdminAiContext({
    role: "super_admin",
    pathname: "/admin",
    firestore: mockDb.client,
    nowMs: NOW_MS,
  });
  const serialized = adminAiContext.serializeAdminContext(ctx, 6_200);
  assert.ok(serialized.length <= 6_500, `Expected <= 6500 chars, got ${serialized.length}`);
});

await test("Local engine answers HR-POL-2026 rules accurately in Arabic & English and builds confirmed drafts", async () => {
  const mockDb = createMockFirestore(SAMPLE_DOCS);
  const ctx = await adminAiContext.loadAdminAiContext({
    role: "super_admin",
    pathname: "/admin/hr",
    firestore: mockDb.client,
    nowMs: NOW_MS,
  });

  const polEn = adminAiLocal.runAdminAiLocal("Explain HR-POL-2026 overtime and 240m permission policy", ctx);
  assert.match(polEn.reply, /1\.35x/);
  assert.match(polEn.reply, /1\.70x/);
  assert.match(polEn.reply, /240/);
  assert.match(polEn.reply, /1 shift clock-in/i);

  const polAr = adminAiLocal.runAdminAiLocal("ما هي قواعد لائحة HR-POL-2026 للأوفرتايم والتأخير؟", ctx);
  assert.match(polAr.reply, /11:01/);
  assert.match(polAr.reply, /240/);
  assert.match(polAr.reply, /موافقة الأدمن/);

  const taskDraft = adminAiLocal.runAdminAiLocal("Create task for design team to update ARC social grid", ctx);
  assert.equal(taskDraft.draft?.type, "create_task");
  assert.equal(taskDraft.draft?.department, "design");

  const alertDraft = adminAiLocal.runAdminAiLocal("Send HR alert reminding everyone about 2h check-in", ctx);
  assert.equal(alertDraft.draft?.type, "send_hr_alert");
});

console.log("\n[5] GET status secret safety & per-UID rate limiting (429)");

await test("GET /api/ai/admin returns provider readiness without leaking any API key values", async () => {
  const mockFetch = createAuthMockFetch(ACCOUNTS);
  const secretKey = "gsk_super_secret_should_never_leak_999";
  const res = await adminAiHandler.handleAdminAiGet(`Bearer ${TOKEN_SUPER}`, {
    fetchImpl: mockFetch,
    env: { GROQ_API_KEY: secretKey },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.activeProvider, "groq");
  assert.equal(res.body.localFallbackReady, true);
  assert.equal(JSON.stringify(res.body).includes(secretKey), false, "API key MUST NEVER appear in status response");
});

await test("Per-UID rate limiter enforces 25 req/min and returns 429 on 26th request", async () => {
  const mockFetch = createAuthMockFetch(ACCOUNTS);
  const mockDb = createMockFirestore(SAMPLE_DOCS);
  const limiter = new adminAiHandler.AdminAiRateLimiter();

  for (let i = 0; i < 25; i++) {
    const r = await adminAiHandler.handleAdminAiPost(
      `Bearer ${TOKEN_HR}`,
      { message: "HR briefing" },
      { fetchImpl: mockFetch, firestore: mockDb.client, env: {}, rateLimiter: limiter, nowMs: NOW_MS + i * 100 },
    );
    assert.equal(r.status, 200, `Request #${i + 1} should succeed`);
  }

  const r26 = await adminAiHandler.handleAdminAiPost(
    `Bearer ${TOKEN_HR}`,
    { message: "HR briefing" },
    { fetchImpl: mockFetch, firestore: mockDb.client, env: {}, rateLimiter: limiter, nowMs: NOW_MS + 3_000 },
  );
  assert.equal(r26.status, 429);
  assert.ok(r26.headers?.["Retry-After"]);
});

console.log("\n[6] Prompt-to-Task Creation (EN / AR / Franco-Arabic, Multi-Task Batch, LLM Fallback, Alias Sanitization & Role Isolation)");

await test("Prompt-to-Task parser handles English single task with worker, project, account, urgent priority, Cairo tomorrow & inline subtasks", async () => {
  const mockDb = createMockFirestore(SAMPLE_DOCS);
  const ctx = await adminAiContext.loadAdminAiContext({
    role: "super_admin",
    pathname: "/admin/tasks",
    firestore: mockDb.client,
    nowMs: NOW_MS, // 2026-11-26 14:00 Cairo
  });

  const res = adminAiLocal.runAdminAiLocal(
    "Create an urgent task for Ahmed Ali on ARC Launch due tomorrow: Build checkout funnel. subtasks: wireframe, API wiring, QA review",
    ctx,
  );
  assert.ok(res.draft && res.draft.type === "create_task", "Expected single create_task draft");
  assert.equal(res.drafts?.length, 1);
  assert.deepEqual(res.draft.workerIds, ["w1"]);
  assert.deepEqual(res.draft.assignedWorkerNames, ["Ahmed Ali"]);
  assert.equal(res.draft.projectId, "p1");
  assert.equal(res.draft.projectName, "ARC Launch");
  assert.equal(res.draft.accountId, "acc1");
  assert.equal(res.draft.priority, "urgent");
  assert.equal(res.draft.dueDate, "2026-11-27");
  assert.equal(res.draft.department, "development");
  assert.deepEqual(res.draft.subtasks, ["wireframe", "API wiring", "QA review"]);
});

await test("Prompt-to-Task parser handles Arabic & Franco-Arabic prompts accurately", async () => {
  const mockDb = createMockFirestore(SAMPLE_DOCS);
  const ctx = await adminAiContext.loadAdminAiContext({
    role: "ops_admin",
    actorEmail: "doaa@mft.com",
    pathname: "/admin/workspace",
    firestore: mockDb.client,
    nowMs: NOW_MS, // 2026-11-26 Cairo
  });

  const arRes = adminAiLocal.runAdminAiLocal(
    "اعمل تاسك عاجل لـ Mona على مشروع ARC Launch بكرة: تصميم بوستات مايو",
    ctx,
  );
  assert.ok(arRes.draft && arRes.draft.type === "create_task");
  assert.deepEqual(arRes.draft.workerIds, ["w2"]);
  assert.equal(arRes.draft.projectId, "p1");
  assert.equal(arRes.draft.accountId, "acc1");
  assert.equal(arRes.draft.priority, "urgent");
  assert.equal(arRes.draft.dueDate, "2026-11-27");
  assert.equal(arRes.draft.department, "design");
  assert.match(arRes.draft.title, /تصميم بوستات مايو/);

  const francoRes = adminAiLocal.runAdminAiLocal(
    "e3mel task l Ahmed 3an ARC Launch bokra: Fix mobile navbar",
    ctx,
  );
  assert.ok(francoRes.draft && francoRes.draft.type === "create_task");
  assert.deepEqual(francoRes.draft.workerIds, ["w1"]);
  assert.equal(francoRes.draft.projectId, "p1");
  assert.equal(francoRes.draft.dueDate, "2026-11-27");
  assert.match(francoRes.draft.title, /Fix mobile navbar/i);
});

await test("Multi-task batch prompt generates multiple create_task drafts inheriting shared project & dueDate", async () => {
  const mockDb = createMockFirestore(SAMPLE_DOCS);
  const ctx = await adminAiContext.loadAdminAiContext({
    role: "super_admin",
    pathname: "/admin/projects",
    firestore: mockDb.client,
    nowMs: NOW_MS,
  });

  const batchRes = adminAiLocal.runAdminAiLocal(
    "Create 3 tasks for ARC Launch due 2026-12-05:\n1. Design hero banner for Mona\n2. Build landing page for Ahmed\n3. Run Meta ads campaign",
    ctx,
  );
  assert.equal(batchRes.drafts?.length, 3, `Expected 3 task drafts, got ${batchRes.drafts?.length}`);
  const d0 = batchRes.drafts![0];
  const d1 = batchRes.drafts![1];
  const d2 = batchRes.drafts![2];
  assert.equal(d0.type, "create_task");
  assert.equal(d1.type, "create_task");
  assert.equal(d2.type, "create_task");
  if (d0.type === "create_task" && d1.type === "create_task" && d2.type === "create_task") {
    assert.deepEqual(d0.workerIds, ["w2"]);
    assert.equal(d0.department, "design");
    assert.equal(d0.projectId, "p1");
    assert.equal(d0.dueDate, "2026-12-05");

    assert.deepEqual(d1.workerIds, ["w1"]);
    assert.equal(d1.department, "development");
    assert.equal(d1.projectId, "p1");
    assert.equal(d1.dueDate, "2026-12-05");

    assert.equal(d2.department, "marketing");
    assert.equal(d2.projectId, "p1");
    assert.equal(d2.dueDate, "2026-12-05");
  }
});

await test("External LLM fallback auto-attaches editable create_task draft(s) when LLM replies in prose without mft-actions JSON", async () => {
  const mockDb = createMockFirestore(SAMPLE_DOCS);
  const authMock = createAuthMockFetch(ACCOUNTS);
  const limiter = new adminAiHandler.AdminAiRateLimiter();

  const combinedFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("identitytoolkit.googleapis.com")) {
      return authMock(input, init);
    }
    if (url.includes("generativelanguage.googleapis.com")) {
      // Simulate an LLM that forgets the ```mft-actions``` block completely!
      return makeJsonResponse(200, {
        candidates: [{ content: { parts: [{ text: "Sure! I have prepared a task for Ahmed on ARC Launch due tomorrow." }] } }],
      });
    }
    return makeJsonResponse(500, {});
  };

  const res = await adminAiHandler.handleAdminAiPost(
    `Bearer ${TOKEN_OPS_DOAA}`,
    {
      message: "Create a high priority task for Ahmed on ARC Launch due tomorrow: Optimize hero images",
      pathname: "/admin/workspace",
    },
    {
      fetchImpl: combinedFetch,
      firestore: mockDb.client,
      env: { GEMINI_API_KEY: "AIzaSyMockStudioKey67890" },
      rateLimiter: limiter,
      nowMs: NOW_MS,
    },
  );

  assert.equal(res.status, 200);
  assert.equal(res.body.mode, "llm");
  assert.equal(res.body.provider, "gemini");
  assert.ok(res.body.draft && res.body.draft.type === "create_task", "LLM fallback MUST attach create_task draft");
  assert.equal(res.body.drafts?.length, 1);
  if (res.body.draft && res.body.draft.type === "create_task") {
    assert.deepEqual(res.body.draft.workerIds, ["w1"]);
    assert.equal(res.body.draft.projectId, "p1");
    assert.equal(res.body.draft.priority, "high");
    assert.equal(res.body.draft.dueDate, "2026-11-27");
  }
  // ops_admin actions MUST stay strictly scoped to /admin/workspace
  const actions = Array.isArray(res.body.actions) ? res.body.actions : [];
  assert.ok(actions.every((a) => a.href.startsWith("/admin/workspace")));
});

await test("Alias normalization & strict ops_admin isolation + hr_admin rejection for AI task creation", async () => {
  const mockDb = createMockFirestore(SAMPLE_DOCS);
  const doaaCtx = await adminAiContext.loadAdminAiContext({
    role: "ops_admin",
    actorEmail: "doaa@mft.com",
    pathname: "/admin/workspace",
    firestore: mockDb.client,
    nowMs: NOW_MS,
  });

  // LLM emits type/field aliases AND references studio project "Cairo Reels" + Gloria's private account "acc2"
  const normalized = adminAiLocal.sanitizeAdminAiDraft(
    {
      type: "task",
      name: "Fix CTA button",
      assignee: "Ahmed",
      project: "Cairo Reels",
      accountId: "acc2",
      due: "tomorrow",
      steps: ["Audit color contrast", "Deploy fix"],
    },
    "ops_admin",
    doaaCtx,
  );
  assert.ok(normalized && normalized.type === "create_task");
  assert.equal(normalized.title, "Fix CTA button");
  assert.deepEqual(normalized.workerIds, ["w1"]);
  assert.deepEqual(normalized.assignedWorkerNames, ["Ahmed Ali"]);
  assert.equal(normalized.dueDate, "2026-11-27");
  assert.deepEqual(normalized.subtasks, ["Audit color contrast", "Deploy fix"]);
  assert.equal(normalized.projectId, "p2", "Studio project visible in /admin/projects is allowed");
  assert.equal(normalized.accountId, undefined, "Gloria's private account MUST be stripped for Doaa");

  // Also accept trailing ```json``` fenced blocks containing drafts[]
  const jsonExtracted = aiGateway.extractMftActionsBlock(
    'Done!\n```json\n{"drafts":[{"type":"new_task","name":"Banner A"},{"type":"add_task","name":"Banner B"}]}\n```',
  );
  assert.equal(jsonExtracted.cleanReply, "Done!");
  assert.equal(jsonExtracted.parsed?.drafts?.length, 2);

  // hr_admin MUST be rejected on EN, AR, and Franco-Arabic task-creation prompts
  const hrCtx = await adminAiContext.loadAdminAiContext({
    role: "hr_admin",
    pathname: "/admin/hr",
    firestore: mockDb.client,
    nowMs: NOW_MS,
  });
  for (const hrPrompt of [
    "Create task for Mona on ARC Launch",
    "اعمل تاسك لـ Ahmed بكرة",
    "e3mel task l Mona",
  ]) {
    const denied = adminAiLocal.runAdminAiLocal(hrPrompt, hrCtx);
    assert.equal(denied.draft, null, `hr_admin must NOT get a task draft for "${hrPrompt}"`);
    assert.equal(denied.drafts?.length ?? 0, 0);
    assert.match(denied.reply, /hr_admin|restricted/i);
  }
});

await test("AdminAiDrawer.tsx supports 1-click single & batch task creation, real worker names, multi-picker & worker alerts", () => {
  const drawerSrc = fs.readFileSync(
    path.join(rootDir, "src/components/admin/AdminAiDrawer.tsx"),
    "utf8",
  );
  assert.match(drawerSrc, /async function executeCreateTaskFromDraft/);
  assert.match(drawerSrc, /function CreateTaskDraftCard/);
  assert.match(drawerSrc, /function TaskDraftBatchBlock/);
  assert.match(drawerSrc, /Create All \(\$\{remainingIndices\.length\}\) Tasks/);
  assert.doesNotMatch(drawerSrc, /\$\{workerIds\.length\} assigned/, "Must store real worker names, never 'N assigned'");
  assert.match(drawerSrc, /collection\(db, "alerts"\)/, "Must write real worker in-app alerts docs");
  assert.match(drawerSrc, /sendExpoPushToWorkers/);
  assert.match(drawerSrc, /buildTaskCreateAttribution/);
  assert.match(drawerSrc, /sanitizeSubtasks/);
  // Async picker hydration safety: preserves server-validated project/account/workerNames even if clicked before getDocs settle
  assert.match(drawerSrc, /workerNamesById:\s*Record<string,\s*string>/);
  assert.match(drawerSrc, /\{\s*id:\s*state\.projectId,\s*name:\s*state\.projectName \|\| ""\s*\}/);
  assert.match(drawerSrc, /\{\s*id:\s*chosenAccountId,\s*name:\s*state\.accountName \|\| ""\s*\}/);
  // Ensure executeCreateTaskFromDraft does NOT invoke confirmDialog (1-click execution)
  const execFnMatch = drawerSrc.match(/async function executeCreateTaskFromDraft[\s\S]*?\n\}/);
  assert.ok(execFnMatch, "executeCreateTaskFromDraft function must exist");
  assert.doesNotMatch(execFnMatch![0], /confirmDialog/, "Task creation must execute in 1 click without double confirm popup");
});

console.log("\n[7] Round-14 Complete Agent Actions, RBAC, Reports Engine, Egyptian Arabic & Voice STT/TTS");

await test("All 9 agent draft types enforce strict RBAC across super_admin, hr_admin (incl. self-approval block), and ops_admin", async () => {
  const docsWithSelfHrEx: Record<string, Record<string, unknown>> = {
    ...SAMPLE_DOCS,
    "exceptionRequests/ex_hr_self": {
      workerId: "uid_hr",
      workerName: "HR Admin",
      type: "overtime",
      status: "pending",
      exceptionDate: "2026-11-26",
      lateMinutes: 60,
    },
  };
  const mockDb = createMockFirestore(docsWithSelfHrEx);

  const superCtx = await adminAiContext.loadAdminAiContext({
    role: "super_admin",
    actorUid: "uid_super",
    actorEmail: "admin@mft.com",
    pathname: "/admin",
    firestore: mockDb.client,
    nowMs: NOW_MS,
  });
  const hrCtx = await adminAiContext.loadAdminAiContext({
    role: "hr_admin",
    actorUid: "uid_hr",
    actorEmail: "hr@mft.com",
    pathname: "/admin/hr",
    firestore: mockDb.client,
    nowMs: NOW_MS,
  });
  const doaaCtx = await adminAiContext.loadAdminAiContext({
    role: "ops_admin",
    actorUid: "uid_ops_doaa",
    actorEmail: "doaa@mft.com",
    pathname: "/admin/workspace",
    firestore: mockDb.client,
    nowMs: NOW_MS,
  });

  // Super Admin gets ALL 9 executable/interactive drafts
  assert.ok(adminAiLocal.sanitizeAdminAiDraft({ type: "update_task", action: "approve", taskId: "t1" }, "super_admin", superCtx));
  assert.ok(adminAiLocal.sanitizeAdminAiDraft({ type: "create_project", name: "Nile Launch", accountManagerEmails: ["doaa@mft.com", "gloria@mft.com"] }, "super_admin", superCtx));
  assert.ok(adminAiLocal.sanitizeAdminAiDraft({ type: "create_workspace_account", name: "Nile Co", ownerEmail: "gloria@mft.com" }, "super_admin", superCtx));
  const assignAm = adminAiLocal.sanitizeAdminAiDraft({ type: "assign_project_am", projectId: "p1", accountManagerEmails: ["Doaa", "Gloria"] }, "super_admin", superCtx);
  assert.ok(assignAm && assignAm.type === "assign_project_am");
  assert.deepEqual(assignAm.accountManagerEmails, ["doaa@mft.com", "gloria@mft.com"]);
  assert.ok(adminAiLocal.sanitizeAdminAiDraft({ type: "review_exception", exceptionId: "ex_hr_self", decision: "approved" }, "super_admin", superCtx));
  assert.ok(adminAiLocal.sanitizeAdminAiDraft({ type: "review_worker", workerId: "w3", decision: "approved" }, "super_admin", superCtx));
  assert.ok(adminAiLocal.sanitizeAdminAiDraft({ type: "generate_report", reportType: "payroll", period: "cycle" }, "super_admin", superCtx));
  assert.ok(adminAiLocal.sanitizeAdminAiDraft({ type: "generate_report", reportType: "am_workload" }, "super_admin", superCtx));

  // HR Admin: allowed review_exception on OTHER worker (ex1), STRICTLY BLOCKED on OWN exception (ex_hr_self)!
  const hrOtherEx = adminAiLocal.sanitizeAdminAiDraft({ type: "review_exception", exceptionId: "ex1", decision: "approved" }, "hr_admin", hrCtx);
  assert.ok(hrOtherEx && hrOtherEx.type === "review_exception");
  const hrSelfEx = adminAiLocal.sanitizeAdminAiDraft({ type: "review_exception", exceptionId: "ex_hr_self", decision: "approved" }, "hr_admin", hrCtx);
  assert.equal(hrSelfEx, null, "hr_admin MUST NEVER self-approve own exception request");
  assert.ok(adminAiLocal.sanitizeAdminAiDraft({ type: "review_worker", workerId: "w3", decision: "approved" }, "hr_admin", hrCtx));
  assert.ok(adminAiLocal.sanitizeAdminAiDraft({ type: "generate_report", reportType: "attendance", period: "month" }, "hr_admin", hrCtx));
  assert.equal(adminAiLocal.sanitizeAdminAiDraft({ type: "generate_report", reportType: "projects_tasks" }, "hr_admin", hrCtx), null);
  assert.equal(adminAiLocal.sanitizeAdminAiDraft({ type: "create_project", name: "No" }, "hr_admin", hrCtx), null);
  assert.equal(adminAiLocal.sanitizeAdminAiDraft({ type: "assign_project_am", projectId: "p1", accountManagerEmails: ["doaa@mft.com"] }, "hr_admin", hrCtx), null);

  // Ops Admin (Doaa): own tasks/projects/accounts locked to doaa@mft.com, foreign task/account/HR reports blocked!
  // Round-15 Sherif-Only Completion Lock: ops_admin MUST NEVER approve or mark tasks completed!
  assert.equal(
    adminAiLocal.sanitizeAdminAiDraft({ type: "update_task", action: "approve", taskId: "t1" }, "ops_admin", doaaCtx),
    null,
    "ops_admin MUST be blocked from approving/completing tasks (Sherif-only lock)",
  );
  assert.equal(
    adminAiLocal.sanitizeAdminAiDraft({ type: "update_task", action: "status", status: "completed", taskId: "t1" }, "ops_admin", doaaCtx),
    null,
    "ops_admin MUST be blocked from setting status='completed' (Sherif-only lock)",
  );
  // ops_admin CAN move own task t1 to 'edit' (AM Edit) or 'pending-approval' (Review by Sherif), NEVER foreign task t3
  const doaaSendSherif = adminAiLocal.sanitizeAdminAiDraft(
    { type: "update_task", action: "status", status: "pending-approval", taskId: "t1" },
    "ops_admin",
    doaaCtx,
  );
  assert.ok(doaaSendSherif && doaaSendSherif.type === "update_task" && doaaSendSherif.status === "pending-approval");
  const doaaMoveEdit = adminAiLocal.sanitizeAdminAiDraft(
    { type: "update_task", action: "status", status: "edit", taskId: "t1" },
    "ops_admin",
    doaaCtx,
  );
  assert.ok(doaaMoveEdit && doaaMoveEdit.type === "update_task" && doaaMoveEdit.status === "edit");
  assert.equal(
    adminAiLocal.sanitizeAdminAiDraft({ type: "update_task", action: "status", status: "pending-approval", taskId: "t3" }, "ops_admin", doaaCtx),
    null,
    "Doaa must NOT update Gloria's task t3",
  );

  const doaaProj = adminAiLocal.sanitizeAdminAiDraft({ type: "create_project", name: "Doaa Campaign", accountId: "acc2", accountManagerEmails: ["gloria@mft.com"] }, "ops_admin", doaaCtx);
  assert.ok(doaaProj && doaaProj.type === "create_project");
  assert.equal(doaaProj.accountId, undefined, "Foreign accountId acc2 must be stripped for Doaa");
  assert.deepEqual(doaaProj.accountManagerEmails, ["doaa@mft.com"], "ops_admin project AM must be locked to own email");

  const doaaAcc = adminAiLocal.sanitizeAdminAiDraft({ type: "create_workspace_account", name: "New Client", ownerEmail: "gloria@mft.com" }, "ops_admin", doaaCtx);
  assert.ok(doaaAcc && doaaAcc.type === "create_workspace_account");
  assert.equal(doaaAcc.ownerEmail, "doaa@mft.com", "ops_admin workspace account owner MUST be locked to own email");

  assert.equal(adminAiLocal.sanitizeAdminAiDraft({ type: "assign_project_am", projectId: "p1", accountManagerEmails: ["doaa@mft.com"] }, "ops_admin", doaaCtx), null);
  assert.equal(adminAiLocal.sanitizeAdminAiDraft({ type: "review_exception", exceptionId: "ex1", decision: "approved" }, "ops_admin", doaaCtx), null);
  assert.equal(adminAiLocal.sanitizeAdminAiDraft({ type: "review_worker", workerId: "w3", decision: "approved" }, "ops_admin", doaaCtx), null);
  assert.equal(adminAiLocal.sanitizeAdminAiDraft({ type: "generate_report", reportType: "payroll" }, "ops_admin", doaaCtx), null);
  assert.equal(adminAiLocal.sanitizeAdminAiDraft({ type: "generate_report", reportType: "attendance" }, "ops_admin", doaaCtx), null);

  const doaaRep = adminAiLocal.sanitizeAdminAiDraft({ type: "generate_report", reportType: "am_workload", filterAmEmail: "gloria@mft.com" }, "ops_admin", doaaCtx);
  assert.ok(doaaRep && doaaRep.type === "generate_report");
  assert.equal(doaaRep.filterAmEmail, "doaa@mft.com", "ops_admin report filterAmEmail must lock to own email");

  // ops_admin team reminder: allowed ONLY for individual approved workers with non-penalty type
  const doaaReminder = adminAiLocal.sanitizeAdminAiDraft(
    { type: "send_hr_alert", title: "Follow up", message: "Please upload reel", alertType: "schedule", priority: "medium", recipient: "individual", workerIds: ["w1"] },
    "ops_admin",
    doaaCtx,
  );
  assert.ok(doaaReminder && doaaReminder.type === "send_hr_alert");
  assert.equal(doaaReminder.recipient, "individual");
  assert.equal(doaaReminder.alertType, "schedule");
});

await test("Egyptian Arabic (مصري), Arabic, & English intent parsing covers reports, projects, accounts, AM assignment, approvals & compound plans", async () => {
  const mockDb = createMockFirestore(SAMPLE_DOCS);
  const superCtx = await adminAiContext.loadAdminAiContext({
    role: "super_admin",
    actorUid: "uid_super",
    actorEmail: "admin@mft.com",
    pathname: "/admin",
    firestore: mockDb.client,
    nowMs: NOW_MS,
  });

  // Egyptian Arabic reports
  const rPayroll = adminAiLocal.runAdminAiLocal("طلعلي تقرير المرتبات للشهر ده", superCtx, { dialect: "ar-EG" });
  assert.equal(rPayroll.draft?.type, "generate_report");
  if (rPayroll.draft?.type === "generate_report") {
    assert.equal(rPayroll.draft.reportType, "payroll");
    assert.equal(rPayroll.draft.period, "month");
  }

  const rProj = adminAiLocal.runAdminAiLocal("طلعلي تقرير المشاريع والتاسكات", superCtx, { dialect: "ar-EG" });
  assert.equal(rProj.draft?.type, "generate_report");
  if (rProj.draft?.type === "generate_report") assert.equal(rProj.draft.reportType, "projects_tasks");

  const rAm = adminAiLocal.runAdminAiLocal("طلعلي تقرير الاكونت مانجرز", superCtx, { dialect: "ar-EG" });
  assert.equal(rAm.draft?.type, "generate_report");
  if (rAm.draft?.type === "generate_report") assert.equal(rAm.draft.reportType, "am_workload");

  // Create project in Egyptian Arabic
  const cProj = adminAiLocal.runAdminAiLocal("اعملي مشروع جديد باسم Nile Rebrand للعميل Nile Co", superCtx, { dialect: "ar-EG" });
  assert.equal(cProj.draft?.type, "create_project");
  if (cProj.draft?.type === "create_project") {
    assert.equal(cProj.draft.name, "Nile Rebrand");
  }

  // Create workspace account in Egyptian Arabic
  const cAcc = adminAiLocal.runAdminAiLocal("ضيف اكونت جديد لـ Solar Egypt بأولوية عالية لدعاء", superCtx, { dialect: "ar-EG" });
  assert.equal(cAcc.draft?.type, "create_workspace_account");
  if (cAcc.draft?.type === "create_workspace_account") {
    assert.equal(cAcc.draft.name, "Solar Egypt");
    assert.equal(cAcc.draft.priority, "high");
    assert.equal(cAcc.draft.ownerEmail, "doaa@mft.com");
  }

  // Assign both AMs to project in Egyptian Arabic
  const assignBoth = adminAiLocal.runAdminAiLocal("اسند مشروع ARC Launch لدعاء وجلوريا", superCtx, { dialect: "ar-EG" });
  assert.equal(assignBoth.draft?.type, "assign_project_am");
  if (assignBoth.draft?.type === "assign_project_am") {
    assert.equal(assignBoth.draft.projectId, "p1");
    assert.deepEqual(assignBoth.draft.accountManagerEmails, ["doaa@mft.com", "gloria@mft.com"]);
  }

  // Approve pending exception, pending worker, & pending task
  const exApprove = adminAiLocal.runAdminAiLocal("وافق على طلب أوفرتايم Ahmed Ali", superCtx, { dialect: "ar-EG" });
  assert.equal(exApprove.draft?.type, "review_exception");
  if (exApprove.draft?.type === "review_exception") {
    assert.equal(exApprove.draft.exceptionId, "ex1");
    assert.equal(exApprove.draft.decision, "approved");
  }

  const wApprove = adminAiLocal.runAdminAiLocal("وافق على الموظف الجديد New Applicant", superCtx, { dialect: "ar-EG" });
  assert.equal(wApprove.draft?.type, "review_worker");
  if (wApprove.draft?.type === "review_worker") {
    assert.equal(wApprove.draft.workerId, "w3");
    assert.equal(wApprove.draft.decision, "approved");
  }

  const tApprove = adminAiLocal.runAdminAiLocal("وافق على تاسك Finalize landing page", superCtx, { dialect: "ar-EG" });
  assert.equal(tApprove.draft?.type, "update_task");
  if (tApprove.draft?.type === "update_task") {
    assert.equal(tApprove.draft.taskId, "t1");
    assert.equal(tApprove.draft.action, "approve");
  }

  // Compound multi-step prompt: Create Project + 2 Tasks
  const compound = adminAiLocal.runAdminAiLocal(
    "Create project Nile Rebrand for Nile Co and create 2 tasks:\n1. Design logo for Mona\n2. Build site for Ahmed",
    superCtx,
  );
  assert.equal(compound.drafts.length, 3, `Expected 3 compound drafts (project + 2 tasks), got ${compound.drafts.length}`);
  assert.equal(compound.drafts[0].type, "create_project");
  assert.equal(compound.drafts[1].type, "create_task");
  assert.equal(compound.drafts[2].type, "create_task");

  // External LLM handler passes dialect="ar-EG" & voiceMode=true into system prompt AND synthesizes report card if LLM forgets JSON
  const authMock = createAuthMockFetch(ACCOUNTS);
  let capturedSysPrompt = "";
  const combinedFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("identitytoolkit.googleapis.com")) return authMock(input, init);
    if (url.includes("generativelanguage.googleapis.com")) {
      const body = JSON.parse(String(init?.body || "{}")) as {
        systemInstruction?: { parts?: Array<{ text?: string }> };
      };
      capturedSysPrompt = body.systemInstruction?.parts?.[0]?.text ?? "";
      return makeJsonResponse(200, {
        candidates: [{ content: { parts: [{ text: "حاضر! جهزتلك تقرير الحضور تحت." }] } }],
      });
    }
    return makeJsonResponse(500, {});
  };
  const handlerRes = await adminAiHandler.handleAdminAiPost(
    `Bearer ${TOKEN_HR}`,
    { message: "طلعلي تقرير الحضور للشهر ده", pathname: "/admin/hr", dialect: "ar-EG", voiceMode: true },
    {
      fetchImpl: combinedFetch,
      firestore: mockDb.client,
      env: { GEMINI_API_KEY: "AIzaSyMockVoiceKey12345" },
      rateLimiter: new adminAiHandler.AdminAiRateLimiter(),
      nowMs: NOW_MS,
    },
  );
  assert.equal(handlerRes.status, 200);
  assert.match(capturedSysPrompt, /Egyptian Arabic/);
  assert.match(capturedSysPrompt, /VOICE MODE ACTIVE/);
  const respDraft = handlerRes.body.draft as { type?: string; reportType?: string } | null;
  assert.equal(respDraft?.type, "generate_report");
  assert.equal(respDraft?.reportType, "attendance");
});

await test("audioTranscribe.ts validates MIME/size, shapes Groq Whisper Egyptian prompt, and falls back to Gemini Audio (AIza & AQ.)", async () => {
  // Validation checks
  const okWebm = audioTranscribe.validateAudioUpload({ mimeType: "audio/webm;codecs=opus", sizeBytes: 12_000 });
  assert.equal(okWebm.ok, true);
  if (okWebm.ok) {
    assert.equal(okWebm.cleanMime, "audio/webm");
    assert.equal(okWebm.extension, "webm");
  }
  const badMime = audioTranscribe.validateAudioUpload({ mimeType: "image/png", sizeBytes: 5_000 });
  assert.equal(badMime.ok, false);
  if (!badMime.ok) assert.equal(badMime.status, 400);

  const tooBig = audioTranscribe.validateAudioUpload({ mimeType: "audio/webm", sizeBytes: 7 * 1024 * 1024 });
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.equal(tooBig.status, 413);

  const emptyBuf = audioTranscribe.validateAudioUpload({ mimeType: "audio/mp4", sizeBytes: 0 });
  assert.equal(emptyBuf.ok, false);

  // Groq Whisper primary call
  let sawGroqModel = "";
  let sawGroqLang = "";
  let sawGroqPrompt = "";
  const sampleAudio = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const groqRes = await audioTranscribe.transcribeAudioBuffer(
    { buffer: sampleAudio, mimeType: "audio/webm;codecs=opus", dialect: "ar-EG" },
    {
      env: { GROQ_API_KEY: "gsk_voice_test" },
      fetchImpl: async (input, init) => {
        const url = String(input);
        assert.equal(url, "https://api.groq.com/openai/v1/audio/transcriptions");
        const fd = init?.body as FormData;
        sawGroqModel = String(fd.get("model") || "");
        sawGroqLang = String(fd.get("language") || "");
        sawGroqPrompt = String(fd.get("prompt") || "");
        return makeJsonResponse(200, { text: "عايز اطلع تقرير المرتبات" });
      },
    },
  );
  assert.equal(groqRes.ok, true);
  assert.equal(groqRes.provider, "groq");
  assert.equal(sawGroqModel, "whisper-large-v3-turbo");
  assert.equal(sawGroqLang, "ar");
  assert.match(sawGroqPrompt, /تاسك/);
  assert.equal(groqRes.text, "عايز اطلع تقرير المرتبات");

  // Groq fails (503) -> automatic fallback to Gemini Vertex Express (AQ.) with inlineData
  let geminiFallbackUrl = "";
  let geminiInlineMime = "";
  const fallbackRes = await audioTranscribe.transcribeAudioBuffer(
    { buffer: sampleAudio, mimeType: "audio/mp4", dialect: "ar-EG" },
    {
      env: { GROQ_API_KEY: "gsk_down", GEMINI_API_KEY: "AQ.MockVertexVoiceKey12345" },
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes("api.groq.com")) return makeJsonResponse(503, { error: "down" });
        geminiFallbackUrl = url;
        const parsed = JSON.parse(String(init?.body || "{}")) as {
          contents?: Array<{ parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> }>;
        };
        geminiInlineMime = parsed.contents?.[0]?.parts?.[1]?.inlineData?.mimeType ?? "";
        return makeJsonResponse(200, {
          candidates: [{ content: { parts: [{ text: "اعملي تاسك جديد لأحمد بكرة" }] } }],
        });
      },
    },
  );
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.provider, "gemini");
  assert.ok(geminiFallbackUrl.startsWith("https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent"));
  assert.equal(geminiInlineMime, "audio/mp4");
  assert.equal(fallbackRes.text, "اعملي تاسك جديد لأحمد بكرة");
});

await test("voiceSpeech.ts (sanitizeTextForSpeech, pickBestVoice ar-EG priority, detectDialectFromText), UTF-8 BOM CSV & UI/API wiring", () => {
  const dirtyMd =
    "**تمام!** جهزتلك التاسك [id:t123] على [ARC](https://example.com) 🎉\n```mft-actions\n{\"draft\":null}\n```\n- خطوة `1` مهمة";
  const cleanSpeech = voiceSpeech.sanitizeTextForSpeech(dirtyMd);
  assert.equal(cleanSpeech.includes("mft-actions"), false);
  assert.equal(cleanSpeech.includes("https://"), false);
  assert.equal(cleanSpeech.includes("[id:t123]"), false);
  assert.equal(cleanSpeech.includes("**"), false);
  assert.match(cleanSpeech, /تمام/);
  assert.match(cleanSpeech, /ARC/);

  const voices = [
    { name: "Google US English", lang: "en-US" },
    { name: "Microsoft Hamed Online", lang: "ar-SA" },
    { name: "Microsoft Salma Online (Natural) - Arabic (Egypt)", lang: "ar-EG" },
  ];
  assert.equal(voiceSpeech.pickBestVoice(voices, "ar-EG")?.lang, "ar-EG");
  assert.equal(voiceSpeech.pickBestVoice(voices, "ar-SA")?.lang, "ar-SA");
  assert.equal(voiceSpeech.pickBestVoice(voices, "en-US")?.lang, "en-US");
  // Fallback to any ar-* when ar-EG voice is unavailable
  assert.equal(
    voiceSpeech.pickBestVoice(voices.filter((v) => v.lang !== "ar-EG"), "ar-EG")?.lang,
    "ar-SA",
  );

  assert.equal(voiceSpeech.detectDialectFromText("عايز اطلع تقرير المرتبات بكرة"), "ar-EG");
  assert.equal(voiceSpeech.detectDialectFromText("يرجى مراجعة جدول الأعمال اليوم"), "ar-SA");
  assert.equal(voiceSpeech.detectDialectFromText("Generate monthly attendance report"), "en-US");

  // UTF-8 BOM CSV check for Arabic Excel compatibility
  const csvStr = csvMod.buildCsvContent([
    ["الاسم", "الساعات"],
    ["أحمد علي", 40],
  ]);
  assert.equal(csvStr.charCodeAt(0), 0xfeff, "CSV MUST start with UTF-8 BOM for Arabic Excel");
  assert.match(csvStr, /"أحمد علي","40"/);

  // Transcribe API route + AdminAiDrawer + layout + AiActionCards security hygiene checks
  const transcribeRoute = fs.readFileSync(
    path.join(rootDir, "src/app/api/ai/admin/transcribe/route.ts"),
    "utf8",
  );
  assert.match(transcribeRoute, /verifyAdminAiRequest/);
  assert.match(transcribeRoute, /defaultAdminAiRateLimiter/);
  assert.match(transcribeRoute, /transcribeAudioBuffer/);
  const preValidateIdx = transcribeRoute.indexOf("validateAudioUpload(");
  const arrayBufferIdx = transcribeRoute.indexOf("audioField.arrayBuffer()");
  assert.ok(
    preValidateIdx > 0 && arrayBufferIdx > 0 && preValidateIdx < arrayBufferIdx,
    "transcribe route must call validateAudioUpload() before buffering audioField.arrayBuffer()",
  );

  const drawerSrc = fs.readFileSync(
    path.join(rootDir, "src/components/admin/AdminAiDrawer.tsx"),
    "utf8",
  );
  assert.doesNotMatch(drawerSrc, /const adminEmail\s*=/, "send_hr_alert must use canonical resolveTaskActor, not raw adminEmail");
  assert.match(drawerSrc, /mft_admin_ai_v1_/);
  assert.match(drawerSrc, /export function clearAdminAiHistory/);
  assert.match(drawerSrc, /AiReportCard/);
  assert.match(drawerSrc, /AiActionCard/);
  assert.match(drawerSrc, /\/api\/ai\/admin\/transcribe/);
  assert.match(drawerSrc, /مصري/);
  const sendAlertBlock = drawerSrc.slice(
    drawerSrc.indexOf("const handleConfirmSendAlert"),
    drawerSrc.indexOf("toast.success(`Alert sent"),
  );
  assert.match(
    sendAlertBlock,
    /\.\.\.\(isOpsTeamReminder\s*\?\s*\{\s*assignedByName:/,
    "handleConfirmSendAlert must only stamp assignedByName on ops team reminders, not HR broadcasts",
  );

  const layoutSrc = fs.readFileSync(
    path.join(rootDir, "src/app/admin/layout.tsx"),
    "utf8",
  );
  assert.match(layoutSrc, /clearAdminAiHistory/);
  assert.ok(
    (layoutSrc.match(/clearAdminAiHistory\(/g) || []).length >= 3,
    "layout.tsx must call clearAdminAiHistory() across sign-out and unauthorized fallback paths",
  );

  const actionCardsSrc = fs.readFileSync(
    path.join(rootDir, "src/components/admin/AiActionCards.tsx"),
    "utf8",
  );
  assert.match(actionCardsSrc, /if\s*\(!canOps\)/, "executeAgentActionDraft must guard ops actions against hr_admin");
  assert.match(actionCardsSrc, /if\s*\(!canHr\)/, "executeAgentActionDraft must guard HR actions against ops_admin");
  assert.match(actionCardsSrc, /if\s*\(!isSuper\)/, "executeAgentActionDraft must guard assign_project_am for super_admin");
  assert.match(actionCardsSrc, /Only Sherif \(Super Admin\) can (?:approve and complete tasks|mark a task completed)\./);
  assert.match(actionCardsSrc, /approveTaskBySherif/);
  assert.match(actionCardsSrc, /sendTaskToSherifReview/);
  assert.match(actionCardsSrc, /returnTaskWithFileEdits/);
});

console.log("\n[8] Round-15 5-Stage Sherif Workflow AI Alignment (Sherif Lock, AM Edit, Send to Sherif, Brief & Strategy)");

await test("Round-15 AI local parser & sanitizer enforce Sherif-only completion lock, AM Edit / Review by Sherif intents, and XSS-safe briefItems", async () => {
  const mockDb = createMockFirestore(SAMPLE_DOCS);
  const doaaCtx = await adminAiContext.loadAdminAiContext({
    role: "ops_admin",
    actorUid: "uid_ops_doaa",
    actorEmail: "doaa@mft.com",
    pathname: "/admin/workspace",
    firestore: mockDb.client,
    nowMs: NOW_MS,
  });
  const superCtx = await adminAiContext.loadAdminAiContext({
    role: "super_admin",
    actorUid: "uid_super",
    actorEmail: "admin@mft.com",
    pathname: "/admin/tasks",
    firestore: mockDb.client,
    nowMs: NOW_MS,
  });

  // (a) ops_admin asking to send task to Sherif -> status: "pending-approval"
  const sendSherif = adminAiLocal.runAdminAiLocal("Send Finalize landing page to Sherif for review", doaaCtx);
  assert.ok(sendSherif.draft && sendSherif.draft.type === "update_task");
  if (sendSherif.draft?.type === "update_task") {
    assert.equal(sendSherif.draft.taskId, "t1");
    assert.equal(sendSherif.draft.status, "pending-approval");
  }

  // (b) ops_admin asking to move task to AM edit -> status: "edit"
  const moveEdit = adminAiLocal.runAdminAiLocal("Move Finalize landing page to AM edit", doaaCtx);
  assert.ok(moveEdit.draft && moveEdit.draft.type === "update_task");
  if (moveEdit.draft?.type === "update_task") {
    assert.equal(moveEdit.draft.taskId, "t1");
    assert.equal(moveEdit.draft.status, "edit");
  }

  // (c) ops_admin asking to approve/complete task -> blocked with clear Sherif explanation (draft === null)
  const opsTryApprove = adminAiLocal.runAdminAiLocal("Approve task Finalize landing page", doaaCtx);
  assert.equal(opsTryApprove.draft, null, "ops_admin must NOT get an approve draft from local parser");
  assert.match(opsTryApprove.reply, /Sherif/i);

  // (d) Sherif rejecting/requesting edits -> targets status: "edit"
  const sherifReject = adminAiLocal.runAdminAiLocal("Request edits on Finalize landing page", superCtx);
  assert.ok(sherifReject.draft && sherifReject.draft.type === "update_task");
  if (sherifReject.draft?.type === "update_task") {
    assert.equal(sherifReject.draft.action, "reject");
    assert.equal(sherifReject.draft.status, "edit");
  }

  // (e) create_task briefItems sanitizes XSS links while preserving safe https links
  const briefTask = adminAiLocal.sanitizeAdminAiDraft(
    {
      type: "create_task",
      title: "Launch Reels",
      briefItems: [
        { title: "Creative Deck", link: "https://figma.com/file/xyz", description: "Brand tone" },
        { title: "Bad Link", link: "javascript:alert(1)", description: "Unsafe" },
      ],
    },
    "super_admin",
    superCtx,
  );
  assert.ok(briefTask && briefTask.type === "create_task");
  assert.equal(briefTask.briefItems?.length, 2);
  assert.equal(briefTask.briefItems![0].link, "https://figma.com/file/xyz");
  assert.equal(briefTask.briefItems![1].link, undefined, "Unsafe javascript: URL MUST be stripped from briefItems");

  // (f) AdminAiDrawer persists both briefItems & legacy subtasks compatibility + taskStage: "assigned"
  const drawerSrc = fs.readFileSync(
    path.join(rootDir, "src/components/admin/AdminAiDrawer.tsx"),
    "utf8",
  );
  assert.match(drawerSrc, /briefItems:\s*cleanBriefItems/);
  assert.match(drawerSrc, /Brief &amp; Strategy/);
  assert.match(drawerSrc, /taskStage:\s*"assigned"/);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("Failed:\n - " + failures.join("\n - "));
  process.exit(1);
}
