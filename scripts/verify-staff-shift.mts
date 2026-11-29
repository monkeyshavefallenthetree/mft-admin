/**
 * Automated verification for HR & Account Manager Shift Timer ("Start Shift / Just Browsing"):
 *  1. Pure `staffShiftLifecycle` worker-parity invariants (1 shift/day, 2h check-in cycle &
 *     suppression, 8h + approved-only OT, 2m auto-clock-out cap, Cairo midnight boundary,
 *     strict verified staff email-to-role allowlist rejecting `mayamahmoud@mft.com` & spoofs).
 *  2. `reconcileShifts.ts`: verified HR (`hr@mft.com`) & AM (`doaa@mft.com`, `gloria@mft.com`)
 *     sessions preserved (never killed as ghosts), lock-screen push fallback to
 *     `adminPushSubscriptions/{uid}`, while forged/unauthorized `staffRole` sessions ARE
 *     silently cleaned up with zero pushes.
 *  3. `useHrData` / `computeScopedTodayHrKpis` separation: staff shifts NEVER inflate worker
 *     attendanceRate > 100% or corrupt worker payroll hours.
 *  4. `adminAiContext.ts`: verified HR & AM live shifts included in Super AI HR context (tagged
 *     with role), spoofed staff sessions excluded.
 *  5. `firestore.rules` & UI security gates: tightened `workSessions` privacy, `staffRole`
 *     anti-spoofing, `exceptionRequests` non-self-approval, `StaffShiftManager` never mounted
 *     for `super_admin`, and `workspace/page.tsx` `workSessions` strictly gated to `isSuperAdmin`.
 *
 * Run:  node scripts/verify-staff-shift.mts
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

const cairoTime = await import("../src/lib/admin/cairoTime.ts");
const staffLife = await import("../src/lib/admin/staffShiftLifecycle.ts");
const hrReports = await import("../src/lib/admin/hrReports.ts");
const reconcileMod = await import("../src/lib/server/reconcileShifts.ts");
const aiContextMod = await import("../src/lib/server/adminAiContext.ts");

let passed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`  FAIL  ${name}\n        ${err instanceof Error ? err.stack : String(err)}`);
  }
}

const MIN = 60_000;
const HOUR = 3_600_000;
const t10 = cairoTime.cairoWallTimeToDate(2026, 11, 25, 10, 0, 0).getTime();

function createMockFirestore(initialDocs: Record<string, Record<string, unknown>>) {
  const store = new Map<string, { data: Record<string, unknown>; version: number }>();
  for (const [docPath, data] of Object.entries(initialDocs)) {
    store.set(docPath, { data: { ...data }, version: 1 });
  }
  const patchedPaths: string[] = [];

  const toRecord = (docPath: string) => {
    const entry = store.get(docPath);
    if (!entry) return null;
    const parts = docPath.split("/");
    return {
      id: parts[parts.length - 1],
      path: docPath,
      data: { ...entry.data },
      updateTime: `2026-11-25T00:00:0${entry.version}.000000Z`,
    };
  };

  const client = {
    async getDocument(docPath: string) {
      return toRecord(docPath);
    },
    async queryCollection(
      collectionId: string,
      filters: Array<{ field: string; op: string; value: unknown }> = [],
    ) {
      const out = [];
      for (const [docPath] of store.entries()) {
        if (!docPath.startsWith(`${collectionId}/`)) continue;
        const rec = toRecord(docPath)!;
        let match = true;
        for (const f of filters) {
          const val = rec.data[f.field];
          if (f.op === "EQUAL" && val !== f.value) match = false;
        }
        if (match) out.push(rec);
      }
      return out;
    },
    async patchDocument(
      docPath: string,
      fields: Record<string, unknown>,
      opts?: { updateTime?: string },
    ) {
      const cur = store.get(docPath);
      if (!cur) return false;
      const curUt = `2026-11-25T00:00:0${cur.version}.000000Z`;
      if (opts?.updateTime && opts.updateTime !== curUt) return false;
      cur.data = { ...cur.data, ...fields };
      cur.version += 1;
      patchedPaths.push(docPath);
      return true;
    },
    async createDocumentIfAbsent(
      collectionId: string,
      docId: string,
      fields: Record<string, unknown>,
    ) {
      const docPath = `${collectionId}/${docId}`;
      if (store.has(docPath)) return { created: false, id: docId };
      store.set(docPath, { data: { ...fields }, version: 1 });
      return { created: true, id: docId };
    },
    async createDocument(collectionId: string, fields: Record<string, unknown>) {
      const id = `gen_${store.size + 1}`;
      store.set(`${collectionId}/${id}`, { data: { ...fields }, version: 1 });
      return id;
    },
  };

  return { store, patchedPaths, client };
}

/* ─────────────────────────── [1] Staff Shift Lifecycle Parity ─────────────────────────── */
console.log("\n[1] Staff Shift Lifecycle Parity & Verified Staff Identity");

await test("Deterministic daily session ID respects Cairo midnight boundary (even under TZ=UTC)", () => {
  // 2026-11-25 22:30 UTC is 2026-11-26 00:30 Africa/Cairo (UTC+2 winter)
  const lateUtcMs = Date.UTC(2026, 10, 25, 22, 30, 0);
  assert.equal(staffLife.deterministicStaffSessionId("uid_doaa", lateUtcMs), "uid_doaa_2026-11-26");
  assert.equal(staffLife.staffShiftBrowseStorageKey("uid_doaa", "2026-11-26"), "staffShiftMode:uid_doaa:2026-11-26");
});

await test("Staff shift lifecycle matches worker 2h check-in, 15m warning suppression, approved-only OT, and 2m auto-clock-out cap", () => {
  const baseSession = {
    id: "uid_doaa_2026-11-25",
    date: "2026-11-25",
    isActive: true,
    startTime: new Date(t10),
    segmentStartAt: new Date(t10),
    bankedWorkTime: 0,
    lastActiveCheckAtMs: t10,
    presenceStatus: "active",
  };

  // 1h49m -> ok
  const r149 = staffLife.evaluateShiftLifecycle(baseSession, {
    nowMs: t10 + 109 * MIN,
    todayCairoYmd: "2026-11-25",
    standardHours: 8,
    overtimeMinutes: 0,
  });
  assert.equal(r149.action, "ok");

  // 1h50m -> checkin_due
  const r150 = staffLife.evaluateShiftLifecycle(baseSession, {
    nowMs: t10 + 110 * MIN,
    todayCairoYmd: "2026-11-25",
    standardHours: 8,
    overtimeMinutes: 0,
  });
  assert.equal(r150.action, "checkin_due");
  assert.equal(r150.shouldMarkIdle, false);

  // 2h01m -> checkin_due + shouldMarkIdle
  const r201 = staffLife.evaluateShiftLifecycle(baseSession, {
    nowMs: t10 + 121 * MIN,
    todayCairoYmd: "2026-11-25",
    standardHours: 8,
    overtimeMinutes: 0,
  });
  assert.equal(r201.action, "checkin_due");
  assert.equal(r201.shouldMarkIdle, true);

  // Last 15m (7h50m) -> shift_warning_15m suppresses check-in even if last check-in was 1h55m ago
  const r750 = staffLife.evaluateShiftLifecycle(
    { ...baseSession, lastActiveCheckAtMs: t10 + 6 * HOUR - 5 * MIN },
    {
      nowMs: t10 + 7 * HOUR + 50 * MIN,
      todayCairoYmd: "2026-11-25",
      standardHours: 8,
      overtimeMinutes: 0,
    },
  );
  assert.equal(r750.action, "shift_warning_15m");

  // Approved-only OT: ignores pending/rejected
  const approvedOt = staffLife.resolveTodayOvertimeMinutes("2026-11-25", [
    { type: "overtime", status: "pending", exceptionDate: "2026-11-25", lateMinutes: 120 },
    { type: "overtime", status: "rejected", exceptionDate: "2026-11-25", lateMinutes: 60 },
    { type: "overtime", status: "approved", exceptionDate: "2026-11-25", lateMinutes: 30 },
  ]);
  assert.equal(approvedOt, 30);

  // 8h31m with 30m approved OT -> shift_complete (inside 2m grace)
  const r831 = staffLife.evaluateShiftLifecycle(baseSession, {
    nowMs: t10 + 8 * HOUR + 31 * MIN,
    todayCairoYmd: "2026-11-25",
    standardHours: 8,
    overtimeMinutes: approvedOt,
  });
  assert.equal(r831.action, "shift_complete");

  // 8h33m with 30m approved OT -> auto_clock_out capped strictly at 8h30m
  const r833 = staffLife.evaluateShiftLifecycle(baseSession, {
    nowMs: t10 + 8 * HOUR + 33 * MIN,
    todayCairoYmd: "2026-11-25",
    standardHours: 8,
    overtimeMinutes: approvedOt,
  });
  assert.equal(r833.action, "auto_clock_out");
  assert.equal(r833.cappedTotalWorkTimeMs, 8.5 * HOUR);
  assert.equal(r833.cappedLogoutMs, t10 + 8.5 * HOUR);
});

await test("isVerifiedAdminStaffSession accepts authorized HR & AM emails and rejects mayamahmoud@mft.com & forged roles", () => {
  assert.equal(staffLife.isVerifiedAdminStaffSession({ staffRole: "hr_admin", workerEmail: "hr@mft.com" }), true);
  assert.equal(staffLife.isVerifiedAdminStaffSession({ staffRole: "hr_admin", workerEmail: "HR@MFT.COM" }), true);
  assert.equal(staffLife.isVerifiedAdminStaffSession({ staffRole: "ops_admin", workerEmail: "doaa@mft.com" }), true);
  assert.equal(staffLife.isVerifiedAdminStaffSession({ staffRole: "ops_admin", workerEmail: "gloria@mft.com" }), true);

  // Env allowlist extensions work
  assert.equal(
    staffLife.isVerifiedAdminStaffSession(
      { staffRole: "ops_admin", workerEmail: "am3@mft.com" },
      { ADMIN_OPS_EMAILS: "am3@mft.com" },
    ),
    true,
  );
  assert.equal(
    staffLife.isVerifiedAdminStaffSession(
      { staffRole: "hr_admin", workerEmail: "hr2@mft.com" },
      { ADMIN_HR_EMAILS: "hr2@mft.com" },
    ),
    true,
  );

  // Removed account & spoofed roles MUST be rejected!
  assert.equal(staffLife.isVerifiedAdminStaffSession({ staffRole: "ops_admin", workerEmail: "mayamahmoud@mft.com" }), false);
  assert.equal(staffLife.isVerifiedAdminStaffSession({ staffRole: "hr_admin", workerEmail: "mayamahmoud@mft.com" }), false);
  assert.equal(staffLife.isVerifiedAdminStaffSession({ staffRole: "ops_admin", workerEmail: "hr@mft.com" }), false);
  assert.equal(staffLife.isVerifiedAdminStaffSession({ staffRole: "hr_admin", workerEmail: "doaa@mft.com" }), false);
  assert.equal(staffLife.isVerifiedAdminStaffSession({ staffRole: "ops_admin", workerEmail: "worker@mft.com" }), false);
  assert.equal(staffLife.isVerifiedAdminStaffSession({ staffRole: "super_admin", workerEmail: "admin@mft.com" }), false);
  assert.equal(staffLife.isVerifiedAdminStaffSession({ staffRole: "ops_admin" }), false);
});

await test("computeStaffAttendanceStatus matches Cairo shiftStartTime + grace thresholds", () => {
  assert.equal(
    staffLife.computeStaffAttendanceStatus(cairoTime.cairoWallTimeToDate(2026, 11, 25, 10, 45, 0), hrReports.DEFAULT_HR_SETTINGS).attendanceStatus,
    "on-time",
  );
  assert.equal(
    staffLife.computeStaffAttendanceStatus(cairoTime.cairoWallTimeToDate(2026, 11, 25, 11, 15, 0), hrReports.DEFAULT_HR_SETTINGS).attendanceStatus,
    "late",
  );
  assert.equal(
    staffLife.computeStaffAttendanceStatus(cairoTime.cairoWallTimeToDate(2026, 11, 25, 12, 30, 0), hrReports.DEFAULT_HR_SETTINGS).attendanceStatus,
    "very-late",
  );
});

/* ─────────────────────────── [2] reconcileShifts.ts Staff Support ─────────────────────────── */
console.log("\n[2] reconcileShifts.ts Staff Recognition, Push Fallback & Spoof Rejection");

await test("reconcileActiveShifts preserves HR & AM sessions without workers/{uid} docs, delivers adminPushSubscriptions fallback, and kills spoofed/removed staffRole docs", async () => {
  const mockDb = createMockFirestore({
    "settings/hr": { standardHours: 8, autoClockOutGraceMinutes: 2 },
    // Valid Account Manager (Doaa) at 1h55m -> check-in due, push via adminPushSubscriptions/uid_doaa
    "workSessions/uid_doaa_2026-11-25": {
      workerId: "uid_doaa",
      workerEmail: "doaa@mft.com",
      workerName: "Doaa",
      staffRole: "ops_admin",
      date: "2026-11-25",
      isActive: true,
      startTime: new Date(t10),
      segmentStartAt: new Date(t10),
      lastActiveCheckAtMs: t10,
      presenceStatus: "active",
    },
    "adminPushSubscriptions/uid_doaa": {
      uid: "uid_doaa",
      role: "ops_admin",
      subscriptions: [{ endpoint: "https://push.example/doaa-phone", keys: { p256dh: "p1", auth: "a1" } }],
    },
    // Valid Account Manager (Gloria) at 1h00m -> active, untouched
    "workSessions/uid_gloria_2026-11-25": {
      workerId: "uid_gloria",
      workerEmail: "gloria@mft.com",
      workerName: "Gloria",
      staffRole: "ops_admin",
      date: "2026-11-25",
      isActive: true,
      startTime: new Date(t10 + 55 * MIN),
      segmentStartAt: new Date(t10 + 55 * MIN),
      lastActiveCheckAtMs: t10 + 55 * MIN,
      presenceStatus: "active",
    },
    // Valid HR Admin (hr@mft.com) -> active, untouched
    "workSessions/uid_hr_2026-11-25": {
      workerId: "uid_hr",
      workerEmail: "hr@mft.com",
      workerName: "HR Admin",
      staffRole: "hr_admin",
      date: "2026-11-25",
      isActive: true,
      startTime: new Date(t10 + 50 * MIN),
      segmentStartAt: new Date(t10 + 50 * MIN),
      lastActiveCheckAtMs: t10 + 50 * MIN,
      presenceStatus: "active",
    },
    // Spoofed/removed account mayamahmoud@mft.com claiming ops_admin -> MUST be killed as ghost!
    "workSessions/uid_maya_2026-11-25": {
      workerId: "uid_maya",
      workerEmail: "mayamahmoud@mft.com",
      workerName: "Maya",
      staffRole: "ops_admin",
      date: "2026-11-25",
      isActive: true,
      startTime: new Date(t10),
      segmentStartAt: new Date(t10),
    },
    // Unauthorized worker forging hr_admin -> MUST be killed as ghost!
    "workSessions/uid_spoof_2026-11-25": {
      workerId: "uid_spoof",
      workerEmail: "attacker@mft.com",
      workerName: "Attacker",
      staffRole: "hr_admin",
      date: "2026-11-25",
      isActive: true,
      startTime: new Date(t10),
      segmentStartAt: new Date(t10),
    },
  });

  const pushed: Array<{ endpoint: string; url?: string; title: string }> = [];
  const summary = await reconcileMod.reconcileActiveShifts({
    firestore: mockDb.client,
    nowMs: t10 + 115 * MIN, // 1h55m after Doaa clocked in
    sendWebPush: async (subs, payload) => {
      for (const s of subs) {
        pushed.push({ endpoint: s.endpoint, url: payload.url, title: payload.title });
      }
      return { sent: subs.length, failed: 0, goneEndpoints: [], errors: [] };
    },
  });

  assert.equal(summary.silentlyClosedGhosts, 2, "Only the 2 spoofed/unauthorized staffRole docs should be closed as ghosts");
  assert.equal(mockDb.store.get("workSessions/uid_doaa_2026-11-25")!.data.isActive, true, "Doaa must stay active");
  assert.equal(mockDb.store.get("workSessions/uid_gloria_2026-11-25")!.data.isActive, true, "Gloria must stay active");
  assert.equal(mockDb.store.get("workSessions/uid_hr_2026-11-25")!.data.isActive, true, "HR Admin must stay active");

  assert.equal(mockDb.store.get("workSessions/uid_maya_2026-11-25")!.data.isActive, false);
  assert.equal(mockDb.store.get("workSessions/uid_maya_2026-11-25")!.data.autoClockOutReason, "invalid_or_unapproved_cleanup");
  assert.equal(mockDb.store.get("workSessions/uid_spoof_2026-11-25")!.data.isActive, false);
  assert.equal(mockDb.store.get("workSessions/uid_spoof_2026-11-25")!.data.autoClockOutReason, "invalid_or_unapproved_cleanup");

  // Doaa received 2h check-in push via adminPushSubscriptions fallback with /admin/workspace URL
  assert.equal(summary.checkInNotified, 1);
  const doaaPush = pushed.find((p) => p.endpoint === "https://push.example/doaa-phone");
  assert.ok(doaaPush, "Doaa should receive check-in push from adminPushSubscriptions/{uid}");
  assert.equal(doaaPush!.url, "/admin/workspace");

  // Never attempted to patch nonexistent workers/ docs for staff
  assert.equal(mockDb.patchedPaths.some((p) => p.startsWith("workers/")), false);
});

await test("reconcileActiveShifts auto-clocks-out overdue HR shift at exact 8h cap, pushes HR once (no self-spam), and notifies Super Admin", async () => {
  const mockDb = createMockFirestore({
    "settings/hr": { standardHours: 8, autoClockOutGraceMinutes: 2 },
    "workSessions/uid_hr_2026-11-25": {
      workerId: "uid_hr",
      workerEmail: "hr@mft.com",
      workerName: "HR Admin",
      staffRole: "hr_admin",
      date: "2026-11-25",
      isActive: true,
      startTime: new Date(t10),
      segmentStartAt: new Date(t10),
      bankedWorkTime: 0,
    },
    "adminPushSubscriptions/uid_hr": {
      uid: "uid_hr",
      role: "hr_admin",
      subscriptions: [{ endpoint: "https://push.example/hr-phone", keys: { p256dh: "p2", auth: "a2" } }],
    },
    "adminPushSubscriptions/uid_super": {
      uid: "uid_super",
      role: "super_admin",
      subscriptions: [{ endpoint: "https://push.example/super-phone", keys: { p256dh: "p3", auth: "a3" } }],
    },
  });

  const pushed: Array<{ endpoint: string; url?: string }> = [];
  const summary = await reconcileMod.reconcileActiveShifts({
    firestore: mockDb.client,
    nowMs: t10 + 8 * HOUR + 5 * MIN,
    sendWebPush: async (subs, payload) => {
      for (const s of subs) pushed.push({ endpoint: s.endpoint, url: payload.url });
      return { sent: subs.length, failed: 0, goneEndpoints: [], errors: [] };
    },
  });

  assert.equal(summary.silentlyClosedGhosts, 0);
  assert.equal(summary.autoClockedOut, 1);
  const closed = mockDb.store.get("workSessions/uid_hr_2026-11-25")!.data;
  assert.equal(closed.isActive, false);
  assert.equal(closed.totalWorkTime, 8 * HOUR);
  assert.equal(closed.autoClockOutReason, "shift_limit_reached");
  const hrPushes = pushed.filter((p) => p.endpoint === "https://push.example/hr-phone");
  assert.equal(hrPushes.length, 1, "HR must receive exactly 1 auto-clock-out push (no duplicate watchdog self-push)");
  assert.equal(hrPushes[0]!.url, "/admin/hr");
  const superPushes = pushed.filter((p) => p.endpoint === "https://push.example/super-phone");
  assert.equal(superPushes.length, 1, "Super Admin must receive the HR auto-clock-out watchdog push");
  const notif = mockDb.store.get("adminNotifications/shift_autoclose_uid_hr_2026-11-25")?.data;
  assert.ok(notif);
  assert.deepEqual(notif!.readBy, ["uid_hr"], "Notification must mark actorUid as already read to avoid self-unread badge");
});

/* ─────────────────────────── [3] HR KPI Separation (Never > 100%) ─────────────────────────── */
console.log("\n[3] HR Dashboard Worker KPI Separation (Attendance Rate <= 100%)");

await test("computeScopedTodayHrKpis excludes HR & Account Manager staff shifts from worker attendanceRate and payrollHoursToday", () => {
  const approvedIds = new Set(["w1", "w2"]);
  const nowMs = t10 + 4 * HOUR;
  const todaysSessions = [
    // 2 approved workers (both clocked in -> 4h each = 8h worker payroll)
    { id: "w1_2026-11-25", workerId: "w1", date: "2026-11-25", isActive: true, startTime: new Date(t10), segmentStartAt: new Date(t10) },
    { id: "w2_2026-11-25", workerId: "w2", date: "2026-11-25", isActive: true, startTime: new Date(t10), segmentStartAt: new Date(t10) },
    // 3 staff shifts (HR + Doaa + Gloria, 4h each = 12h staff)
    { id: "hr_2026-11-25", workerId: "uid_hr", workerEmail: "hr@mft.com", staffRole: "hr_admin", date: "2026-11-25", isActive: true, startTime: new Date(t10), segmentStartAt: new Date(t10) },
    { id: "doaa_2026-11-25", workerId: "uid_doaa", workerEmail: "doaa@mft.com", staffRole: "ops_admin", date: "2026-11-25", isActive: true, startTime: new Date(t10), segmentStartAt: new Date(t10) },
    { id: "gloria_2026-11-25", workerId: "uid_gloria", workerEmail: "gloria@mft.com", staffRole: "ops_admin", date: "2026-11-25", isActive: true, startTime: new Date(t10), segmentStartAt: new Date(t10) },
  ];

  const { workerSessions, staffSessions } = staffLife.partitionTodaySessionsForHr(todaysSessions, approvedIds);
  assert.equal(workerSessions.length, 2);
  assert.equal(staffSessions.length, 3);

  const kpisAllPresent = staffLife.computeScopedTodayHrKpis({
    todaysSessions,
    approvedWorkerIds: approvedIds,
    settings: hrReports.DEFAULT_HR_SETTINGS,
    liveNowMs: nowMs,
    approvedTodayOtByWorker: new Map(),
  });
  assert.equal(kpisAllPresent.presentToday, 2);
  assert.equal(kpisAllPresent.absentToday, 0);
  assert.equal(kpisAllPresent.attendanceRate, 100, "Attendance rate must NEVER exceed 100%");
  assert.equal(kpisAllPresent.payrollHoursToday, 8, "Worker payroll hours must NOT include staff shifts");

  // Now with only 1 of 2 approved workers clocked in + 3 staff shifts
  const kpisHalfPresent = staffLife.computeScopedTodayHrKpis({
    todaysSessions: todaysSessions.filter((s) => s.workerId !== "w2"),
    approvedWorkerIds: approvedIds,
    settings: hrReports.DEFAULT_HR_SETTINGS,
    liveNowMs: nowMs,
    approvedTodayOtByWorker: new Map(),
  });
  assert.equal(kpisHalfPresent.presentToday, 1);
  assert.equal(kpisHalfPresent.absentToday, 1);
  assert.equal(kpisHalfPresent.attendanceRate, 50);
  assert.equal(kpisHalfPresent.payrollHoursToday, 4);
});

/* ─────────────────────────── [4] Super AI Context Inclusion ─────────────────────────── */
console.log("\n[4] Super AI Context Live Staff Shifts Visibility");

await test("loadAdminAiContext includes verified HR & Account Manager shifts (tagged with role) and excludes spoofed staffRole docs", async () => {
  const mockDb = createMockFirestore({
    "settings/hr": { standardHours: 8, shiftStartTime: "10:00", gracePeriodMinutes: 60 },
    "workers/w1": { firstName: "Ali", lastName: "Hassan", department: "design", role: "designer", status: "approved" },
    "workSessions/w1_2026-11-25": {
      workerId: "w1",
      workerName: "Ali Hassan",
      date: "2026-11-25",
      isActive: true,
      startTime: new Date(t10),
      segmentStartAt: new Date(t10),
      presenceStatus: "active",
    },
    "workSessions/uid_doaa_2026-11-25": {
      workerId: "uid_doaa",
      workerName: "Doaa",
      workerEmail: "doaa@mft.com",
      staffRole: "ops_admin",
      date: "2026-11-25",
      isActive: true,
      startTime: new Date(t10),
      segmentStartAt: new Date(t10),
      presenceStatus: "active",
    },
    "workSessions/uid_hr_2026-11-25": {
      workerId: "uid_hr",
      workerName: "HR Admin",
      workerEmail: "hr@mft.com",
      staffRole: "hr_admin",
      date: "2026-11-25",
      isActive: true,
      startTime: new Date(t10 + 90 * MIN), // 11:30 Cairo -> late
      segmentStartAt: new Date(t10 + 90 * MIN),
      presenceStatus: "active",
    },
    "workSessions/uid_maya_2026-11-25": {
      workerId: "uid_maya",
      workerName: "Maya Spoof",
      workerEmail: "mayamahmoud@mft.com",
      staffRole: "ops_admin",
      date: "2026-11-25",
      isActive: true,
      startTime: new Date(t10),
      segmentStartAt: new Date(t10),
      presenceStatus: "active",
    },
  });

  const ctx = await aiContextMod.loadAdminAiContext({
    role: "super_admin",
    pathname: "/admin",
    firestore: mockDb.client,
    nowMs: t10 + 2 * HOUR,
  });

  assert.ok(ctx.hr, "super_admin must receive hr snapshot");
  const onlineNames = ctx.hr!.liveOnlineWorkers.map((w) => `${w.name}:${w.department}`);
  assert.ok(onlineNames.includes("Ali Hassan:design"));
  assert.ok(onlineNames.includes("Doaa:Account Manager"));
  assert.ok(onlineNames.includes("HR Admin:HR"));
  assert.equal(onlineNames.some((x) => x.includes("Maya")), false, "Spoofed/removed account must not appear in AI context");
  assert.ok(ctx.hr!.lateTodayWorkers.some((w) => w.name.includes("HR Admin") && w.name.includes("HR")));
});

/* ─────────────────────────── [5] Firestore Rules & UI Gating ─────────────────────────── */
console.log("\n[5] Firestore Rules Hardening & UI Gating Checks");

await test("firestore.rules tightens workSessions privacy, enforces staffRole anti-spoofing, and blocks HR self-approval on exceptionRequests", () => {
  const rules = fs.readFileSync(path.join(rootDir, "firestore.rules"), "utf8");

  const wsBlock = rules.match(/match \/workSessions\/\{id\}\s*\{[\s\S]*?\n    \}/);
  assert.ok(wsBlock, "match /workSessions/{id} block must exist");
  const ws = wsBlock![0];
  assert.doesNotMatch(ws, /allow read:\s*if isSignedIn\(\);/, "workSessions must NOT allow unrestricted read for all signed-in users");
  assert.match(ws, /allow get:\s*if isHrAdmin\(\) \|\| ownsExistingSafe\(\) \|\| \(isSignedIn\(\) && resource == null\);/);
  assert.match(ws, /allow list:\s*if isHrAdmin\(\) \|\| ownsExisting\(\);/);
  assert.match(ws, /\(!ownsIncoming\(\) && !\('staffRole' in request\.resource\.data\)\)/, "SS-2: hr_admin non-staffRole create branch must require !ownsIncoming()");
  assert.match(ws, /!\('staffRole' in request\.resource\.data\)/);
  assert.match(ws, /request\.resource\.data\.get\('staffRole', ''\) == 'ops_admin'/);
  assert.match(ws, /request\.resource\.data\.get\('staffRole', ''\) == 'hr_admin'/);
  assert.match(ws, /lowerStr\(request\.resource\.data, 'workerEmail'\) == authEmail\(\)/);
  assert.match(ws, /'staffRole', 'workerEmail'/);
  assert.match(ws, /isSuperAdmin\(\)[\s\S]*isHrAdmin\(\) && !ownsExistingSafe\(\)/);

  const exBlock = rules.match(/match \/exceptionRequests\/\{id\}\s*\{[\s\S]*?\n    \}/);
  assert.ok(exBlock, "match /exceptionRequests/{id} block must exist");
  const ex = exBlock![0];
  assert.match(ex, /allow update, delete:\s*if isSuperAdmin\(\) \|\| \(isHrAdmin\(\) && !ownsExistingSafe\(\)\);/);
});

await test("AdminLayout strictly gates StaffShiftManager to hr_admin & ops_admin (NEVER super_admin) and Workspace gates workSessions to isSuperAdmin", () => {
  const layoutSrc = fs.readFileSync(path.join(rootDir, "src/app/admin/layout.tsx"), "utf8");
  assert.match(
    layoutSrc,
    /user && \(user\.role === "hr_admin" \|\| user\.role === "ops_admin"\)[\s\S]{0,120}<StaffShiftManager/,
    "StaffShiftManager must be strictly gated on hr_admin || ops_admin (never super_admin)",
  );

  const wsPageSrc = fs.readFileSync(path.join(rootDir, "src/app/admin/workspace/page.tsx"), "utf8");
  assert.match(
    wsPageSrc,
    /if \(!isSuperAdmin\) return;[\s\S]{0,160}collection\(db, "workSessions"\)/,
    "workspace/page.tsx must NEVER subscribe to workSessions for ops_admin",
  );

  const managerSrc = fs.readFileSync(path.join(rootDir, "src/components/admin/shift/StaffShiftManager.tsx"), "utf8");
  assert.match(
    managerSrc,
    /if \(!hrSettingsLoaded \|\| !serverTimeSynced\) return;[\s\S]{0,220}reconcileStaleStaffPastSessions/,
    "SS-3: reconcileStaleStaffPastSessions must wait for both hrSettingsLoaded and serverTimeSynced",
  );

  const serverTimeSrc = fs.readFileSync(path.join(rootDir, "src/app/api/server-time/route.ts"), "utf8");
  assert.match(serverTimeSrc, /no-store/);
  assert.match(serverTimeSrc, /nowMs/);
  assert.match(serverTimeSrc, /cairoYmd/);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("Failed:\n - " + failures.join("\n - "));
  process.exit(1);
}
