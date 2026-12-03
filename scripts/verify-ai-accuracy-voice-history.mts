/**
 * Verification Suite: AI Accuracy (Last-N-Days + Bilingual Entity & Role Resolution),
 * Gemini Primary STT / Neural TTS Ordering, and Saved Chat History & Problem Review.
 *
 * Run with: `node scripts/verify-ai-accuracy-voice-history.mts`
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

import type { AdminAiWorkspaceContext } from "../src/lib/server/adminAiContext.ts";

const {
  bilingualFuzzyMatch,
  filterTasksByDateWindow,
  formatReportPeriodLabel,
  matchRoleKeywords,
  parseDateRangeFromText,
  resolveReportDateWindow,
  resolveTaskProjectName,
  scoreBilingualMatch,
} = await import("../src/lib/admin/bilingualMatch.ts");
const { createAdminAiToolExecutor, getAdminAiToolDefinitions } = await import("../src/lib/server/adminAiTools.ts");
const {
  parseAgentDraftsFromPrompt,
  resolveConversationContextCarryover,
  sanitizeAdminAiDraft,
  sanitizeAdminAiDrafts,
} = await import("../src/lib/server/adminAiLocal.ts");
const { handleAdminAiPost } = await import("../src/lib/server/adminAiHandler.ts");
const { transcribeAudioBuffer } = await import("../src/lib/server/audioTranscribe.ts");
const {
  GEMINI_TTS_MODELS,
  clearAudioTtsCache,
  synthesizeSpeechBuffer,
} = await import("../src/lib/server/audioTts.ts");
const { GEMINI_DEEP_MODELS, GEMINI_DEFAULT_MODELS, callAiGatewayWithTools } = await import("../src/lib/server/aiGateway.ts");

let passed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed += 1;
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    console.error(`  FAIL  ${name}\n        ${msg}`);
    failures.push(`${name}: ${msg}`);
  }
}

console.log("Running AI Accuracy, Voice STT/TTS & Saved History Verification...\n");

/* ─── Suite 1: Bilingual Matching, Role Keywords & Relative Date Parsing ──────── */

await test("1. Bilingual phonetic matching & date parsing handle Arabic studio phrasings + Whisper slips", () => {
  // Arabic <-> English project & worker names
  assert.equal(bilingualFuzzyMatch("Money Makers", "الموني ميكرز"), true);
  assert.equal(bilingualFuzzyMatch("Money Makers", "موني ميكرز"), true);
  assert.equal(bilingualFuzzyMatch("Boslaty", "بصلتي"), true);
  assert.equal(bilingualFuzzyMatch("Silk Meadow", "سيلك ميدو"), true);
  assert.equal(bilingualFuzzyMatch("Mohamed Elshuwihy", "محمد الشويحي"), true);
  assert.equal(bilingualFuzzyMatch("sylvia guirguis", "سيلفيا جرجس"), true);
  assert.ok(
    scoreBilingualMatch("Money Makers", "الموني ميكرز") >
      scoreBilingualMatch("Mohamed Foad barber", "الموني ميكرز"),
    "Money Makers must clearly outscore unrelated client projects",
  );

  // Relative date ranges anchored to Cairo today (2026-12-02)
  const r10 = parseDateRangeFromText("قولي التاسكات اللي اتعملت في آخر 10 أيام", "2026-12-02");
  assert.ok(r10);
  assert.equal(r10.fromDate, "2026-11-23");
  assert.equal(r10.toDate, "2026-12-02");
  assert.equal(r10.lastDays, 10);

  // Handles Egyptian STT slip "آخر 10 تيم"
  const rSlip = parseDateRangeFromText("قولي التسكات اللي ما عمول آخر 10 تيم", "2026-12-02");
  assert.ok(rSlip);
  assert.equal(rSlip.fromDate, "2026-11-23");
  assert.equal(rSlip.toDate, "2026-12-02");
  assert.equal(rSlip.lastDays, 10);

  // Role keywords
  const roles = matchRoleKeywords("عايز أعمل تاسك الموني ميكرز Assigned Media Buyer");
  assert.ok(roles.some((r) => r.canonicalRole === "Media Buyer"));
});

/* ─── Suite 2: search_tasks Strict Last-N-Days Filtering ───────────────────────── */

function buildFixtureContext(): AdminAiWorkspaceContext {
  return {
    role: "super_admin",
    pathname: "/admin",
    todayCairoYmd: "2026-12-02",
    cairoTimeLabel: "05:00 PM",
    ops: {
      projectsTotal: 4,
      activeProjects: [
        { id: "proj-mm", name: "Money Makers", client: "Money Makers", status: "active" },
        { id: "proj-foad", name: "Mohamed Foad barber", client: "Mohamed Foad", status: "active" },
        { id: "proj-silk", name: "Silk Meadow", client: "Silk Meadow", status: "active" },
        { id: "proj-67", name: "67 Studio", client: "67 Studio", status: "active" },
      ],
      workspaceAccountsTotal: 0,
      workspaceAccounts: [],
      tasksTotal: 4,
      openTasks: 3,
      assignedCount: 2,
      inProgressCount: 1,
      editCount: 0,
      pendingApprovalCount: 0,
      overdueCount: 2,
      completedCount: 1,
      returnedBySherifCount: 0,
      pendingApprovalTasks: [],
      overdueTasks: [],
      openTasksList: [],
      newSubmissionsCount: 0,
      latestSubmissions: [],
      clientPortalsCount: 0,
      clientPortalsSummary: [],
      approvedWorkerRoster: [
        {
          id: "w-elshuwihy",
          name: "Mohamed Elshuwihy",
          department: "marketing",
          role: "member",
          status: "approved",
          specialties: ["Media Buyer"],
        },
        {
          id: "w-sylvia",
          name: "sylvia guirguis",
          department: "design",
          role: "member",
          status: "approved",
          specialties: ["Graphic Designer"],
        },
        {
          id: "w-khaled",
          name: "Mohamed Khaled",
          department: "video",
          role: "member",
          status: "approved",
          specialties: ["Video Editor"],
        },
      ],
    },
    toolStore: {
      tasks: [
        {
          id: "t-oct",
          title: "Making Videos (Old Oct)",
          description: "",
          status: "assigned",
          priority: "medium",
          department: "video",
          dueDate: "2026-10-14",
          activityYmd: "2026-10-14",
          assignedTo: ["w-khaled"],
          assignedWorkerNames: ["Mohamed Khaled"],
          projectId: "proj-67",
          projectName: "67 Studio",
          briefItems: [],
          submissions: [],
          edits: [],
          returnedBySherif: false,
        },
        {
          id: "t-nov19",
          title: "Boslaty Old Nov 19",
          description: "",
          status: "in-progress",
          priority: "medium",
          department: "marketing",
          dueDate: "2026-11-19",
          createdAtYmd: "2026-11-15",
          updatedAtYmd: "2026-11-19",
          activityYmd: "2026-11-19",
          assignedTo: ["w-elshuwihy"],
          assignedWorkerNames: ["Mohamed Elshuwihy"],
          projectId: "proj-silk",
          projectName: "Silk Meadow",
          briefItems: [],
          submissions: [],
          edits: [],
          returnedBySherif: false,
        },
        {
          id: "t-recent-1",
          title: "Ads Performance Report & Recommendations",
          description: "",
          status: "assigned",
          priority: "urgent",
          department: "marketing",
          dueDate: "2026-12-02",
          createdAtYmd: "2026-12-01",
          activityYmd: "2026-12-01",
          assignedTo: ["w-elshuwihy"],
          assignedWorkerNames: ["Mohamed Elshuwihy"],
          projectId: "proj-silk",
          projectName: "Silk Meadow",
          briefItems: [],
          submissions: [],
          edits: [],
          returnedBySherif: false,
        },
        {
          id: "t-recent-2",
          title: "MONEY MAKERS – Design Requirements",
          description: "",
          status: "completed",
          priority: "high",
          department: "design",
          dueDate: "2026-11-28",
          completedAtYmd: "2026-11-27",
          activityYmd: "2026-11-27",
          assignedTo: ["w-sylvia"],
          assignedWorkerNames: ["sylvia guirguis"],
          projectId: "proj-mm",
          projectName: "Money Makers",
          briefItems: [],
          submissions: [],
          edits: [],
          returnedBySherif: false,
        },
      ],
      projects: [
        {
          id: "proj-mm",
          name: "Money Makers",
          clientName: "Money Makers",
          status: "active",
          description: "",
          accountIds: [],
          accountManagerEmails: [],
          accountManagerNames: [],
        },
        {
          id: "proj-foad",
          name: "Mohamed Foad barber",
          clientName: "Mohamed Foad",
          status: "active",
          description: "",
          accountIds: [],
          accountManagerEmails: [],
          accountManagerNames: [],
        },
      ],
      workspaceAccounts: [],
      approvedRoster: [
        {
          id: "w-elshuwihy",
          name: "Mohamed Elshuwihy",
          department: "marketing",
          role: "member",
          status: "approved",
          specialties: ["Media Buyer"],
        },
        {
          id: "w-sylvia",
          name: "sylvia guirguis",
          department: "design",
          role: "member",
          status: "approved",
          specialties: ["Graphic Designer"],
        },
        {
          id: "w-khaled",
          name: "Mohamed Khaled",
          department: "video",
          role: "member",
          status: "approved",
          specialties: ["Video Editor"],
        },
      ],
    },
  };
}

await test("2. search_tasks lastDays=10 strictly excludes Oct & Nov-19 tasks and returns summaries", async () => {
  const ctx = buildFixtureContext();
  const exec = createAdminAiToolExecutor(ctx, null);
  const res = (await exec("search_tasks", { lastDays: 10 })) as {
    dateRange: { fromDate: string; toDate: string } | null;
    totalMatched: number;
    tasks: Array<{ id: string }>;
    summaryByProject: Array<{ projectName: string; count: number }>;
    summaryByWorker: Array<{ workerName: string; count: number }>;
  };

  assert.equal(res.dateRange?.fromDate, "2026-11-23");
  assert.equal(res.dateRange?.toDate, "2026-12-02");
  assert.equal(res.totalMatched, 2);
  const ids = res.tasks.map((t) => t.id);
  assert.ok(ids.includes("t-recent-1"));
  assert.ok(ids.includes("t-recent-2"));
  assert.equal(ids.includes("t-oct"), false);
  assert.equal(ids.includes("t-nov19"), false);
  assert.ok(res.summaryByProject.length >= 2);
  assert.ok(res.summaryByWorker.length >= 2);
});

/* ─── Suite 3: Specialty Lookup + Anti-Hallucination Draft Guard ──────────────── */

await test("3. find_team_members & draft sanitizer resolve Media Buyer + Money Makers & strip 'mohamed-fouad'", async () => {
  const ctx = buildFixtureContext();
  const exec = createAdminAiToolExecutor(ctx, null);

  // Specialty lookup
  const mediaRes = (await exec("find_team_members", { roleOrSpecialty: "الميديا باير" })) as {
    matchedCount: number;
    workers: Array<{ id: string; name: string }>;
  };
  assert.equal(mediaRes.matchedCount, 1);
  assert.equal(mediaRes.workers[0]?.id, "w-elshuwihy");
  assert.equal(mediaRes.workers[0]?.name, "Mohamed Elshuwihy");

  // Client project name collision detection ("Mohamed Foad" -> client project warning)
  const conflictRes = (await exec("find_team_members", { nameOrQuery: "Mohamed Foad" })) as {
    matchedCount: number;
    clientProjectWarning?: string;
  };
  assert.equal(conflictRes.matchedCount, 0);
  assert.ok(conflictRes.clientProjectWarning?.includes("Mohamed Foad barber"));

  // Sanitizer strips hallucinated worker slug + auto-links Money Makers & Mohamed Elshuwihy from Arabic prompt
  const sanitized = sanitizeAdminAiDraft(
    {
      type: "create_task",
      title: "Competitor Analysis",
      projectName: "No project",
      workerIds: ["mohamed-fouad"],
      briefItems: [{ title: "Ref", link: "https://example.com/fake" }],
    },
    "super_admin",
    ctx,
    "طب عايز أعمل تاسك دلوقتي الموني ميكرز أعمل له Assigned Media Buyer والتاسك ده عايز فيه Competitor Analysis",
  );
  assert.ok(sanitized && sanitized.type === "create_task");
  assert.equal(sanitized.projectId, "proj-mm");
  assert.equal(sanitized.projectName, "Money Makers");
  assert.deepEqual(sanitized.workerIds, ["w-elshuwihy"]);
  assert.equal((sanitized.workerIds ?? []).includes("mohamed-fouad"), false);
  assert.equal(sanitized.briefItems?.[0]?.link, undefined, "Dummy example.com URLs must be stripped");

  // Local prompt parser on same request produces report/task cleanly with Money Makers
  const reportDrafts = parseAgentDraftsFromPrompt("طلع لي تقرير المشاريع آخر 10 أيام", ctx);
  assert.ok(reportDrafts.length >= 1);
  const rep = reportDrafts[0];
  assert.ok(rep && rep.type === "generate_report");
  assert.equal(rep.lastDays, 10);
  assert.equal(rep.startDate, "2026-11-23");
  assert.equal(rep.endDate, "2026-12-02");
});

/* ─── Suite 4: Report Date Window Resolution & Task Filtering ─────────────────── */

await test("4. aiReportBuilder date window filters 'تقرير المشاريع والمهام خلال آخر 10 أيام' accurately", () => {
  const win = resolveReportDateWindow(
    { title: "تقرير المشاريع والمهام خلال آخر 10 أيام" },
    "2026-12-02",
  );
  assert.ok(win);
  assert.equal(win.fromDate, "2026-11-23");
  assert.equal(win.toDate, "2026-12-02");

  const sampleTasks = [
    { id: "old", activityDates: ["2026-10-14"], activityYmd: "2026-10-14", dueYmd: "2026-10-14" },
    { id: "nov12", activityDates: ["2026-11-12"], activityYmd: "2026-11-12", dueYmd: "2026-11-12" },
    { id: "recent", activityDates: ["2026-11-30"], activityYmd: "2026-11-30", dueYmd: "2026-12-02" },
  ];
  const filtered = filterTasksByDateWindow(sampleTasks, win);
  assert.deepEqual(filtered.map((t) => t.id), ["recent"]);

  // sanitizeAdminAiDrafts preserves date ranges from prompt when LLM omits lastDays
  const drafts = sanitizeAdminAiDrafts(
    [{ type: "generate_report", reportType: "projects_tasks", period: "all" }],
    null,
    "super_admin",
    buildFixtureContext(),
    "طلعلي ريبورت المشاريع في آخر 10 أيام",
  );
  assert.ok(drafts[0]?.type === "generate_report");
  assert.equal(drafts[0].lastDays, 10);
  assert.equal(drafts[0].startDate, "2026-11-23");
});

/* ─── Suite 5: Gemini Primary Models (Gateway / STT / Neural TTS) ────────────── */

await test("5. Gateway prefers gemini-3.8-flash, STT prefers gemini-3.5-transcribe, TTS prefers gemini-3.8-flash-tts", async () => {
  assert.equal(GEMINI_DEFAULT_MODELS[0], "gemini-3.8-flash");
  assert.equal(GEMINI_TTS_MODELS[0], "gemini-3.8-flash-tts");

  const sampleAudio = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const sttOrder: string[] = [];
  const sttRes = await transcribeAudioBuffer(
    { buffer: sampleAudio, mimeType: "audio/webm", dialect: "ar-EG", promptHint: "Money Makers, Mohamed Elshuwihy" },
    {
      env: { GEMINI_API_KEY: "AQ.PrimarySttTest", GROQ_API_KEY: "gsk_backup" },
      fetchImpl: async (input) => {
        const url = String(input);
        sttOrder.push(url);
        if (url.includes("gemini-3.5-transcribe")) {
          return new Response(JSON.stringify({ error: "busy" }), { status: 503 });
        }
        if (url.includes("gemini-3.1-flash-lite")) {
          return new Response(JSON.stringify({ error: "busy" }), { status: 503 });
        }
        return new Response(
          JSON.stringify({
            text: "اعمل تاسك الموني ميكرز",
            segments: [{ text: "اعمل تاسك الموني ميكرز", no_speech_prob: 0.04, avg_logprob: -0.2 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    },
  );
  assert.equal(sttRes.ok, true);
  assert.equal(sttRes.provider, "groq");
  assert.ok(sttOrder[0]?.includes("gemini-3.5-transcribe"), "Gemini 3.5 Transcribe MUST run first by default");

  clearAudioTtsCache();
  const ttsOrder: string[] = [];
  const rawPcm = new Uint8Array(64);
  const ttsRes = await synthesizeSpeechBuffer(
    { text: "تمام يا شريف", dialect: "ar-EG" },
    {
      env: { GEMINI_API_KEY: "AQ.PrimaryTtsTest" },
      fetchImpl: async (input) => {
        ttsOrder.push(String(input));
        return new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: "audio/l16; rate=24000; channels=1", data: Buffer.from(rawPcm).toString("base64") } }] } },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    },
  );
  assert.equal(ttsRes.ok, true);
  assert.equal(ttsRes.model, "gemini-3.8-flash-tts");
  assert.ok(ttsOrder[0]?.includes("gemini-3.8-flash-tts"));
  clearAudioTtsCache();
});

/* ─── Suite 6: Saved Chat History & Problem Review Wiring + Firestore Rules ── */

await test("6. firestore.rules & Admin/Worker UI drawers wire saved multi-session history, feedback & JSON export", () => {
  const rootDir = path.resolve(import.meta.dirname, "..");
  const rules = fs.readFileSync(path.join(rootDir, "firestore.rules"), "utf8");
  assert.match(rules, /match \/aiChatSessions\/\{sessionId\}/);
  assert.match(rules, /resource\.data\.ownerUid == request\.auth\.uid \|\| isSuperAdmin\(\)/);
  assert.match(rules, /request\.resource\.data\.app in \['admin', 'worker'\]/);

  const adminDrawer = fs.readFileSync(path.join(rootDir, "src/components/admin/AdminAiDrawer.tsx"), "utf8");
  assert.match(adminDrawer, /exportSessionsDebugJson/);
  assert.match(adminDrawer, /Saved Chats/);
  assert.match(adminDrawer, /Flagged Only/);
  assert.match(adminDrawer, /All Team/);
  assert.match(adminDrawer, /handleSetMessageFeedback/);
  assert.match(adminDrawer, /Tools \(/);

  const workerDrawerPath = path.resolve(rootDir, "../mft-monkeys-main/src/components/worker/WorkerAiAssistant.tsx");
  if (fs.existsSync(workerDrawerPath)) {
    const workerDrawer = fs.readFileSync(workerDrawerPath, "utf8");
    assert.match(workerDrawer, /exportWorkerSessionsDebugJson/);
    assert.match(workerDrawer, /Saved Chats/);
    assert.match(workerDrawer, /Whisper مصري/);
    assert.match(workerDrawer, /Hands-Free/);
    assert.match(workerDrawer, /mft_worker_ai_v1_/);
  }
});

/* ─── Suite 7: Bilingual Month/Shahr Ranges, Multi-Turn Carryover, Period HR Tools & Report Card ─── */

await test("7a. parseDateRangeFromText handles Egyptian شهر ranges, DD/MM, Arabic/EN named months & single month", () => {
  const today = "2026-12-03";
  assert.deepEqual(
    parseDateRangeFromText("اديني ريبورت للناس الي اشتغلت من 25 شهر 10 لحد 25 شهر 11", today),
    { fromDate: "2026-10-25", toDate: "2026-11-25", label: "2026-10-25 → 2026-11-25" },
  );
  assert.deepEqual(parseDateRangeFromText("من 25/10 لحد 25/11", today), {
    fromDate: "2026-10-25",
    toDate: "2026-11-25",
    label: "2026-10-25 → 2026-11-25",
  });
  assert.deepEqual(parseDateRangeFromText("من 25 أكتوبر إلى 25 نوفمبر", today), {
    fromDate: "2026-10-25",
    toDate: "2026-11-25",
    label: "2026-10-25 → 2026-11-25",
  });
  assert.deepEqual(parseDateRangeFromText("from Oct 25 to Nov 25", today), {
    fromDate: "2026-10-25",
    toDate: "2026-11-25",
    label: "2026-10-25 → 2026-11-25",
  });
  assert.deepEqual(parseDateRangeFromText("تقرير شهر 11", today), {
    fromDate: "2026-11-01",
    toDate: "2026-11-30",
    label: "2026-11-01 → 2026-11-30",
  });
  // Year rollover when asking in Feb 2026 about Oct 25 -> Nov 25
  assert.deepEqual(parseDateRangeFromText("من 25 شهر 10 لحد 25 شهر 11", "2026-02-05"), {
    fromDate: "2025-10-25",
    toDate: "2025-11-25",
    label: "2025-10-25 → 2025-11-25",
  });
});

await test("7b. Multi-turn carryover & RBAC: Turn 2 'طب ك hr و حضور' inherits 2026-10-25..2026-11-25 for super_admin & blocks ops_admin", async () => {
  const history = [
    { role: "user" as const, content: "اديني ريبورت للناس الي اشتغلت من 25 شهر 10 لحد 25 شهر 11" },
    { role: "assistant" as const, content: "تقرير إنجاز المهام للفترة 2026-10-25 → 2026-11-25 جاهز." },
  ];

  const carry = resolveConversationContextCarryover("طب ك hr و حضور", history, "2026-12-03");
  assert.equal(carry.isFollowUp, true);
  assert.equal(carry.inheritedDateRange?.fromDate, "2026-10-25");
  assert.equal(carry.inheritedDateRange?.toDate, "2026-11-25");

  const superCtx: AdminAiWorkspaceContext = {
    role: "super_admin",
    actorEmail: "admin@mft.com",
    pathname: "/admin",
    todayCairoYmd: "2026-12-03",
    cairoTimeLabel: "15:30 Cairo",
    toolStore: { projects: [], tasks: [], workspaceAccounts: [], approvedRoster: [] },
  };
  const drafts = parseAgentDraftsFromPrompt("طب ك hr و حضور", superCtx, history);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]?.type, "generate_report");
  if (drafts[0]?.type === "generate_report") {
    assert.equal(drafts[0].reportType, "attendance");
    assert.equal(drafts[0].startDate, "2026-10-25");
    assert.equal(drafts[0].endDate, "2026-11-25");
  }

  // ops_admin MUST NOT receive HR attendance draft on follow-up
  const opsCtx: AdminAiWorkspaceContext = {
    role: "ops_admin",
    actorEmail: "doaa@mft.com",
    pathname: "/admin/workspace",
    todayCairoYmd: "2026-12-03",
    cairoTimeLabel: "15:30 Cairo",
    toolStore: { projects: [], tasks: [], workspaceAccounts: [], approvedRoster: [] },
  };
  assert.equal(parseAgentDraftsFromPrompt("طب ك hr و حضور", opsCtx, history).length, 0);

  // Full handleAdminAiPost local fallback test carrying over Turn 2 history
  const tokSuper = "eyJhbGciOiJSUzI1NiJ9.mock-super-token-history-001";
  const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = String(input);
    if (u.includes("identitytoolkit.googleapis.com/v1/accounts:lookup")) {
      const parsed = JSON.parse(String(init?.body || "{}")) as { idToken?: string };
      if (parsed.idToken === tokSuper) {
        return new Response(JSON.stringify({ users: [{ localId: "uid_s", email: "admin@mft.com" }] }), { status: 200 });
      }
    }
    return new Response("Not Found", { status: 404 });
  };
  const postRes = await handleAdminAiPost(
    `Bearer ${tokSuper}`,
    {
      message: "طب ك hr و حضور",
      history,
      dialect: "ar-EG",
    },
    {
      fetchImpl: mockFetch,
      env: {},
      nowMs: Date.parse("2026-12-03T13:30:00.000Z"),
      firestore: {
        async getDocument() {
          return null;
        },
        async queryCollection() {
          return [];
        },
        async patchDocument() {
          return true;
        },
      },
    },
  );
  assert.equal(postRes.status, 200);
  const body = postRes.body as { draft?: { type?: string; reportType?: string; startDate?: string; endDate?: string } };
  assert.equal(body.draft?.type, "generate_report");
  assert.equal(body.draft?.reportType, "attendance");
  assert.equal(body.draft?.startDate, "2026-10-25");
  assert.equal(body.draft?.endDate, "2026-11-25");
});

await test("7c. get_hr_and_payroll_summary (period_attendance & period_payroll) aggregates exact range metrics & enforces RBAC", async () => {
  const hrCtx: AdminAiWorkspaceContext = {
    role: "super_admin",
    actorEmail: "admin@mft.com",
    pathname: "/admin",
    todayCairoYmd: "2026-12-03",
    cairoTimeLabel: "15:30 Cairo",
    toolStore: {
      projects: [],
      tasks: [],
      workspaceAccounts: [],
      approvedRoster: [],
      hrWorkers: [
        {
          id: "w_esraa",
          name: "Esraa Dawood",
          email: "esraa@mft.com",
          department: "marketing",
          role: "specialist",
          status: "approved",
          hireDate: "2025-01-01",
          systemStartDate: "2025-01-01",
          hourlyRate: 100,
          expectedSalary: 17600,
          employmentType: "full-time",
        },
        {
          id: "w_sylvia",
          name: "Sylvia Guirguis",
          email: "sylvia@mft.com",
          department: "design",
          role: "designer",
          status: "approved",
          hireDate: "2025-01-01",
          systemStartDate: "2025-01-01",
          hourlyRate: 120,
          expectedSalary: 21120,
          employmentType: "full-time",
        },
      ],
      hrExceptions: [
        {
          id: "ex_ot_1",
          workerId: "w_esraa",
          workerName: "Esraa Dawood",
          type: "overtime",
          status: "approved",
          date: "2026-11-10",
          minutes: 120,
        },
        {
          id: "ex_out",
          workerId: "w_esraa",
          workerName: "Esraa Dawood",
          type: "overtime",
          status: "approved",
          date: "2026-12-01",
          minutes: 180,
        },
      ],
      hrReimbursements: [],
      hrPenalties: [],
      hrPayrollAdjustments: [],
    },
  };

  const mockFirestore = {
    async getDocument() {
      return null;
    },
    async queryCollection(collectionId: string) {
      if (collectionId !== "workSessions") return [];
      return [
        {
          id: "w_esraa_2026-11-10",
          path: "workSessions/w_esraa_2026-11-10",
          data: {
            workerId: "w_esraa",
            date: "2026-11-10",
            startTime: "2026-11-10T08:15:00.000Z", // 10:15 Cairo (on-time)
            endTime: "2026-11-10T18:15:00.000Z",   // 20:15 Cairo (8h base + 2h OT)
            totalWorkTime: 36_000_000,
            workedMinutes: 600,
          },
        },
        {
          id: "w_esraa_2026-11-12",
          path: "workSessions/w_esraa_2026-11-12",
          data: {
            workerId: "w_esraa",
            date: "2026-11-12",
            startTime: "2026-11-12T09:30:00.000Z", // 11:30 Cairo (late after 11:00)
            endTime: "2026-11-12T17:30:00.000Z",
            totalWorkTime: 28_800_000,
            workedMinutes: 480,
          },
        },
        {
          id: "w_esraa_2026-12-02",
          path: "workSessions/w_esraa_2026-12-02",
          data: {
            workerId: "w_esraa",
            date: "2026-12-02", // outside Nov 25 cutoff!
            startTime: "2026-12-02T08:00:00.000Z",
            endTime: "2026-12-02T16:00:00.000Z",
            totalWorkTime: 28_800_000,
            workedMinutes: 480,
          },
        },
      ];
    },
    async patchDocument() {
      return true;
    },
  };

  const execSuper = createAdminAiToolExecutor(hrCtx, mockFirestore);
  const attRes = (await execSuper("get_hr_and_payroll_summary", {
    scope: "period_attendance",
    fromDate: "2026-10-25",
    toDate: "2026-11-25",
  })) as {
    period: { fromDate: string; toDate: string };
    summary: { workersWithAttendanceCount: number; workersWithoutAttendance: string[]; totalWorkdaysLogged: number; totalApprovedOvertimeHours: number };
    byWorker: Array<{ name: string; daysWorked: number; onTimeDays: number; lateDays: number; approvedOvertimeHours: number }>;
  };

  assert.equal(attRes.period.fromDate, "2026-10-25");
  assert.equal(attRes.period.toDate, "2026-11-25");
  assert.equal(attRes.summary.workersWithAttendanceCount, 1);
  assert.deepEqual(attRes.summary.workersWithoutAttendance, ["Sylvia Guirguis"]);
  assert.equal(attRes.summary.totalWorkdaysLogged, 2);
  assert.equal(attRes.summary.totalApprovedOvertimeHours, 2);
  const esraaRow = attRes.byWorker.find((r) => r.name === "Esraa Dawood")!;
  assert.equal(esraaRow.daysWorked, 2);
  assert.equal(esraaRow.onTimeDays, 1);
  assert.equal(esraaRow.lateDays, 1);
  assert.equal(esraaRow.approvedOvertimeHours, 2);

  const payRes = (await execSuper("get_hr_and_payroll_summary", {
    scope: "period_payroll",
    fromDate: "2026-11-10",
    toDate: "2026-11-10",
    workerNameOrId: "Esraa",
  })) as {
    summary: { totalNetPayrollEgp?: number };
    byWorker: Array<{ name: string; netPayableEgp?: number; overtimePayEgp?: number }>;
  };
  assert.equal(payRes.byWorker.length, 1);
  assert.ok((payRes.summary.totalNetPayrollEgp ?? 0) > 0);
  const esraaPay = payRes.byWorker[0]!;
  assert.equal(esraaPay.name, "Esraa Dawood");
  assert.ok((esraaPay.netPayableEgp ?? 0) > 0);
  assert.ok((esraaPay.overtimePayEgp ?? 0) > 0);

  const opsExec = createAdminAiToolExecutor(
    { ...hrCtx, role: "ops_admin", actorEmail: "doaa@mft.com" },
    mockFirestore,
  );
  const opsDenied = (await opsExec("get_hr_and_payroll_summary", {
    scope: "period_attendance",
    fromDate: "2026-10-25",
    toDate: "2026-11-25",
  })) as { error?: string };
  assert.ok(opsDenied.error?.includes("restricted"));
});

await test("7d. Report period label deduplication & legacy project attribution work cleanly", () => {
  assert.equal(
    formatReportPeriodLabel(
      { fromDate: "2026-10-25", toDate: "2026-11-25", label: "2026-10-25 → 2026-11-25" },
      "Live",
    ),
    "2026-10-25 → 2026-11-25",
  );
  assert.equal(
    formatReportPeriodLabel(
      { fromDate: "2026-11-24", toDate: "2026-12-03", label: "Last 10 days" },
      "Live",
    ),
    "Last 10 days · 2026-11-24 → 2026-12-03",
  );

  const projMap = new Map([
    ["p_mm", "Money Makers"],
    ["p_mft", "MFT"],
    ["p_67", "67 Studio"],
    ["p_sm", "Silk Meadow"],
  ]);
  const projs = Array.from(projMap.values()).map((name) => ({ name }));
  assert.equal(resolveTaskProjectName(null, "", "MONEY MAKERS | Design Requirements", projMap, projs), "Money Makers");
  assert.equal(resolveTaskProjectName(null, "", "DESIENG CLANDER MFT", projMap, projs), "MFT");
  assert.equal(resolveTaskProjectName(null, "", "CLANDER 67", projMap, projs), "67 Studio");
  assert.equal(resolveTaskProjectName(null, "", "Random Internal Check", projMap, projs), "General");
});

/* ─── Suite 8: Full-System Tools, New Action Drafts, Executive Reports & Deep Routing ─── */

await test("8a. Smart model routing keeps gemini-3.8-flash first, promotes gemini-2.5-flash/pro before lite, and supports 5 tool rounds", async () => {
  assert.equal(GEMINI_DEFAULT_MODELS[0], "gemini-3.8-flash");
  assert.equal(GEMINI_DEFAULT_MODELS[1], "gemini-2.5-flash");
  assert.equal(GEMINI_DEEP_MODELS[0], "gemini-3.8-flash");
  assert.equal(GEMINI_DEEP_MODELS[1], "gemini-2.5-pro");

  const calledUrls: string[] = [];
  let roundCounter = 0;
  const gwRes = await callAiGatewayWithTools(
    {
      systemPrompt: "Sys",
      messages: [{ role: "user", content: "Compare everything" }],
      tools: [{ name: "ping", description: "Ping", parameters: { type: "object", properties: {} } }],
      executeTool: async () => ({ pong: ++roundCounter }),
      maxToolRounds: 5,
      reasoningTier: "deep",
    },
    {
      env: { GEMINI_API_KEY: "AIza_deep_test" },
      fetchImpl: async (input) => {
        const u = String(input);
        calledUrls.push(u);
        if (u.includes("gemini-3.8-flash")) {
          return new Response(JSON.stringify({ error: "busy" }), { status: 503 });
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "Deep Pro synthesis ready." }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    },
  );
  assert.equal(gwRes.ok, true);
  assert.equal(gwRes.model, "gemini-2.5-pro");
  assert.ok(calledUrls.some((u) => u.includes("gemini-2.5-pro")));
});

await test("8b. Full-system read tools (client portals, submissions, Supabase activity logs) enforce strict RBAC", async () => {
  assert.equal(getAdminAiToolDefinitions("super_admin").length, 10);
  assert.equal(getAdminAiToolDefinitions("ops_admin").some((t) => t.name === "get_client_portals"), true);
  assert.equal(getAdminAiToolDefinitions("ops_admin").some((t) => t.name === "search_submissions_and_leads"), false);
  assert.equal(getAdminAiToolDefinitions("ops_admin").some((t) => t.name === "search_activity_logs"), false);
  assert.equal(getAdminAiToolDefinitions("hr_admin").some((t) => t.name === "get_client_portals"), false);

  const mockFirestore = {
    async getDocument(docPath: string) {
      if (docPath === "settings/client_portals_v1") {
        return {
          id: "client_portals_v1",
          path: docPath,
          data: {
            portals: {
              arc: {
                id: "arc",
                clientCode: "ARC",
                clientName: "ARC Brand",
                projectTitle: "ARC 3-Month Rollout",
                accountManagerName: "Doaa",
                contractSigned: true,
                feedCalendar: [
                  { id: "fp1", cycle: "Cycle 01", contentName: "Post 1", publishDate: "2026-12-01", publishStatus: "Approved" },
                  { id: "fp2", cycle: "Cycle 01", contentName: "Post 2", publishDate: "2026-12-03", publishStatus: "Revision Requested", clientComment: "Fix logo" },
                ],
                milestones: [
                  { id: "ms1", cycle: "Cycle 01", milestone: "Shoot", status: "Done", owner: "Agency", endDate: "2026-12-02" },
                ],
                dailyStories: [],
                paidCampaigns: [],
              },
            },
          },
        };
      }
      return null;
    },
    async queryCollection(col: string) {
      if (col === "submissions") {
        return [
          {
            id: "sub_1",
            path: "submissions/sub_1",
            data: {
              fullName: "Nour El-Din",
              company: "Cairo Roasters",
              email: "nour@cairo.eg",
              status: "new",
              services: ["branding", "media-buying"],
              submittedAt: new Date("2026-12-01T10:00:00Z"),
              projectDescription: "Need full launch campaign.",
            },
          },
        ];
      }
      return [];
    },
  };

  const mockSb = {
    from() {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        gte: () => chain,
        or: () => chain,
        order: () => chain,
        limit: async () => ({
          data: [
            {
              id: "act_1",
              action: "approved",
              entity_type: "task",
              entity_id: "t1",
              label: "ARC Hero Reel",
              detail: "Completed by Sherif",
              actor_email: "admin@mft.com",
              actor_uid: "u_super",
              actor_role: "super_admin",
              created_at: "2026-12-02T14:00:00.000Z",
            },
          ],
          error: null,
        }),
      };
      return chain;
    },
  };

  const baseCtx = {
    role: "super_admin" as const,
    actorUid: "u_super",
    actorEmail: "admin@mft.com",
    todayCairoYmd: "2026-12-03",
    cairoTimeLabel: "17:00",
    toolStore: {
      tasks: [],
      projects: [],
      workspaceAccounts: [],
      approvedRoster: [],
    },
  } as unknown as AdminAiWorkspaceContext;

  const execSuper = createAdminAiToolExecutor(baseCtx, mockFirestore, {
    supabase: mockSb as never,
  });

  const portalRes = (await execSuper("get_client_portals", { clientOrPortalName: "ARC" })) as {
    totalPortals: number;
    portals: Array<{ id: string; feedSummary: { revisionRequested: number; approvedOrPublished: number } }>;
  };
  assert.equal(portalRes.totalPortals, 1);
  assert.equal(portalRes.portals[0]?.feedSummary.revisionRequested, 1);
  assert.equal(portalRes.portals[0]?.feedSummary.approvedOrPublished, 1);

  const leadsRes = (await execSuper("search_submissions_and_leads", { status: "new" })) as {
    totalSubmissions: number;
    leads: Array<{ company: string }>;
  };
  assert.equal(leadsRes.totalSubmissions, 1);
  assert.equal(leadsRes.leads[0]?.company, "Cairo Roasters");

  const actRes = (await execSuper("search_activity_logs", { actor: "admin@mft.com" })) as {
    source: string;
    totalMatched: number;
    entries: Array<{ label: string }>;
  };
  assert.equal(actRes.source, "supabase");
  assert.equal(actRes.totalMatched, 1);
  assert.equal(actRes.entries[0]?.label, "ARC Hero Reel");

  const execOps = createAdminAiToolExecutor(
    { ...baseCtx, role: "ops_admin", actorEmail: "doaa@mft.com" },
    mockFirestore,
    { supabase: mockSb as never },
  );
  const opsDeniedLeads = (await execOps("search_submissions_and_leads", {})) as { error?: string };
  assert.ok(opsDeniedLeads.error?.includes("restricted"));
  const opsDeniedLogs = (await execOps("search_activity_logs", {})) as { error?: string };
  assert.ok(opsDeniedLogs.error?.includes("restricted"));
});

await test("8c. New confirmed drafts (reimbursement, task edits, payroll adjustments) & executive report RBAC validate cleanly", () => {
  const ctx = {
    role: "super_admin" as const,
    actorUid: "u_super",
    actorEmail: "admin@mft.com",
    todayCairoYmd: "2026-12-03",
    cairoTimeLabel: "17:00",
    ops: {
      projectsTotal: 1,
      activeProjects: [{ id: "p1", name: "ARC", client: "ARC" }],
      accountsTotal: 1,
      openTasks: 1,
      inProgressCount: 1,
      editCount: 0,
      pendingApprovalCount: 0,
      pendingApprovalTasks: [],
      overdueTasks: [],
      openTasksList: [],
      newSubmissionsCount: 1,
      clientPortalsCount: 1,
    },
    hr: {
      approvedWorkersCount: 1,
      approvedRoster: [{ id: "w_esraa", name: "Esraa Dawood", department: "marketing", role: "member", emailPrefix: "esraa" }],
      liveOnlineWorkers: [],
      lateTodayWorkers: [],
      idleTodayWorkers: [],
      pendingExceptionsCount: 0,
      pendingExceptions: [],
      pendingReimbursementsCount: 1,
      pendingWorkersCount: 0,
      pendingWorkers: [],
      hrSettings: { standardHours: 8, lateCutoffTime: "11:00" },
      policySummary: "",
    },
    toolStore: {
      tasks: [
        {
          id: "t_arc_1",
          title: "ARC Monthly Reel",
          description: "",
          status: "in-progress",
          priority: "medium",
          department: "video",
          dueDate: "2026-12-05",
          assignedTo: ["w_esraa"],
          assignedWorkerNames: ["Esraa Dawood"],
          projectId: "p1",
          projectName: "ARC",
          briefItems: [],
          submissions: [],
          edits: [],
          returnedBySherif: false,
        },
      ],
      projects: [],
      workspaceAccounts: [],
      approvedRoster: [{ id: "w_esraa", name: "Esraa Dawood", department: "marketing", role: "member", emailPrefix: "esraa" }],
      hrReimbursements: [
        {
          id: "rm_1",
          workerId: "w_esraa",
          workerName: "Esraa Dawood",
          type: "outdoor",
          stage: "review",
          amount: 180,
          date: "2026-12-02",
          purpose: "Uber to client shoot",
        },
      ],
    },
  } as unknown as AdminAiWorkspaceContext;

  // Natural-language payroll bonus draft
  const bonusDrafts = parseAgentDraftsFromPrompt("ضيف بونص 500 جنيه لـ Esraa عشان حملة ARC", ctx);
  assert.equal(bonusDrafts[0]?.type, "add_payroll_adjustment");
  if (bonusDrafts[0]?.type === "add_payroll_adjustment") {
    assert.equal(bonusDrafts[0].workerId, "w_esraa");
    assert.equal(bonusDrafts[0].adjustmentType, "bonus");
    assert.equal(bonusDrafts[0].amount, 500);
  }

  // Natural-language reimbursement approval draft
  const reimbDrafts = parseAgentDraftsFromPrompt("Approve reimbursement for Esraa", ctx);
  assert.equal(reimbDrafts[0]?.type, "review_reimbursement");

  // Natural-language task detail edit draft (due date without triggering create_task!)
  const taskEditDrafts = parseAgentDraftsFromPrompt("Change due date of ARC Monthly Reel to 2026-12-10", ctx);
  assert.equal(taskEditDrafts.length, 1);
  assert.equal(taskEditDrafts[0]?.type, "edit_task_details");
  if (taskEditDrafts[0]?.type === "edit_task_details") {
    assert.equal(taskEditDrafts[0].taskId, "t_arc_1");
    assert.equal(taskEditDrafts[0].dueDate, "2026-12-10");
  }

  // Strict RBAC on new drafts & reports
  assert.equal(sanitizeAdminAiDraft({ type: "edit_task_details", taskId: "t_arc_1", dueDate: "2026-12-10" }, "hr_admin", ctx), null);
  assert.equal(sanitizeAdminAiDraft({ type: "add_payroll_adjustment", workerId: "w_esraa", adjustmentType: "bonus", amount: 200, reason: "test" }, "ops_admin", ctx), null);
  assert.equal(sanitizeAdminAiDraft({ type: "review_reimbursement", reimbursementId: "rm_1", decision: "approve_final" }, "ops_admin", ctx), null);

  assert.equal(sanitizeAdminAiDraft({ type: "generate_report", reportType: "executive_overview" }, "super_admin", ctx)?.type, "generate_report");
  assert.equal(sanitizeAdminAiDraft({ type: "generate_report", reportType: "client_leads_portals" }, "super_admin", ctx)?.type, "generate_report");
  assert.equal(sanitizeAdminAiDraft({ type: "generate_report", reportType: "executive_overview" }, "ops_admin", ctx), null);
  assert.equal(sanitizeAdminAiDraft({ type: "generate_report", reportType: "client_leads_portals" }, "hr_admin", ctx), null);
  assert.equal(sanitizeAdminAiDraft({ type: "generate_report", reportType: "worker_scorecard", filterWorkerId: "w_esraa" }, "ops_admin", ctx)?.type, "generate_report");
});

await test("8d. Franco-Arabic report range parsing, LLM period:all override & completed-task metadata isolation", async () => {
  const ctx = buildFixtureContext();

  // Franco-Arabic range parsing
  const r10 = parseDateRangeFromText("3ayz rreport a5er 10 days", "2026-12-03");
  assert.equal(r10?.lastDays, 10);
  assert.equal(r10?.fromDate, "2026-11-24");
  assert.equal(r10?.toDate, "2026-12-03");

  const rAyam = parseDateRangeFromText("hatly ta2rir a5er 10 ayam", "2026-12-03");
  assert.equal(rAyam?.lastDays, 10);
  assert.equal(rAyam?.fromDate, "2026-11-24");

  const rSlash = parseDateRangeFromText("men 25/10 l7ad 25/11", "2026-12-03");
  assert.equal(rSlash?.fromDate, "2026-10-25");
  assert.equal(rSlash?.toDate, "2026-11-25");

  // Local prompt parser builds exact 10-day report draft from Franco-Arabic prompt
  const drafts = parseAgentDraftsFromPrompt("3ayz rreport a5er 10 days", ctx);
  assert.equal(drafts.length >= 1, true);
  assert.equal(drafts[0]?.type, "generate_report");
  if (drafts[0]?.type === "generate_report") {
    assert.equal(drafts[0].lastDays, 10);
    assert.equal(drafts[0].startDate, "2026-11-23");
    assert.equal(drafts[0].endDate, "2026-12-02");
  }

  // LLM emitted period: "all" (overall) — sanitizer MUST enforce user's explicit "a5er 10 days"
  const enforced = sanitizeAdminAiDraft(
    { type: "generate_report", reportType: "projects_tasks", period: "all" },
    "super_admin",
    ctx,
    "3ayz rreport a5er 10 days",
  );
  assert.equal(enforced?.type, "generate_report");
  if (enforced?.type === "generate_report") {
    assert.equal(enforced.lastDays, 10);
    assert.equal(enforced.startDate, "2026-11-23");
    assert.equal(enforced.endDate, "2026-12-02");
    assert.notEqual(enforced.period, "all");
  }

  // Old completed task touched later (updatedAt = 2026-12-01) must NOT leak into last 10 days
  const filtered = filterTasksByDateWindow(
    [
      {
        id: "old-done-touched",
        status: "completed",
        completedYmd: "2026-10-29",
        activityDates: ["2026-12-01", "2026-10-29"],
        activityYmd: "2026-10-29",
        dueYmd: "2026-10-28",
      },
      {
        id: "recent-done",
        status: "completed",
        completedYmd: "2026-11-29",
        activityDates: ["2026-11-29"],
        activityYmd: "2026-11-29",
        dueYmd: "2026-11-29",
      },
      {
        id: "recent-open",
        status: "in-progress",
        completedYmd: null,
        activityDates: ["2026-12-01"],
        activityYmd: "2026-12-01",
        dueYmd: "2026-12-05",
      },
    ],
    { fromDate: "2026-11-24", toDate: "2026-12-03", label: "Last 10 days" },
  );
  assert.deepEqual(
    filtered.map((t) => t.id),
    ["recent-done", "recent-open"],
  );
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("Failed:\n - " + failures.join("\n - "));
  process.exit(1);
}
