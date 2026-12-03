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
  matchRoleKeywords,
  parseDateRangeFromText,
  resolveReportDateWindow,
  scoreBilingualMatch,
} = await import("../src/lib/admin/bilingualMatch.ts");
const { createAdminAiToolExecutor } = await import("../src/lib/server/adminAiTools.ts");
const {
  parseAgentDraftsFromPrompt,
  sanitizeAdminAiDraft,
  sanitizeAdminAiDrafts,
} = await import("../src/lib/server/adminAiLocal.ts");
const { transcribeAudioBuffer } = await import("../src/lib/server/audioTranscribe.ts");
const {
  GEMINI_TTS_MODELS,
  clearAudioTtsCache,
  synthesizeSpeechBuffer,
} = await import("../src/lib/server/audioTts.ts");
const { GEMINI_DEFAULT_MODELS } = await import("../src/lib/server/aiGateway.ts");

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

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("Failed:\n - " + failures.join("\n - "));
  process.exit(1);
}
