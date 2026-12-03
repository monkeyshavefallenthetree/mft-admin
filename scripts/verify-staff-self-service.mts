/**
 * Automated verification for Account Manager & HR Staff Self-Service HR Portal (/admin/my-requests):
 *  1. HR-POL-2026 permission quota reservation, rejection refund, daily 120m cap, same-kind block
 *  2. All 10 self-service exception/leave/overtime/advance payload builders & edge cases
 *  3. External mission builder (0.5–16h bounds, compressed screenshot requirement, staffRole tag)
 *  4. Expenses & reimbursement validation (outdoor route/proof, purchase quote/link, SHA-256 duplicates)
 *  5. Private notification routing & non-self-approval locks (`isStaffSelfDecisionNotification`, `isSelfOwnedHrRecord`)
 *  6. Nav RBAC, Firestore security rules, and strict `workerId == uid` privacy source checks
 *
 * Run:  node scripts/verify-staff-self-service.mts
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

const policyMod = await import("../src/lib/admin/hrPolicy2026.ts");
const navMod = await import("../src/lib/admin/nav.ts");
const logicMod = await import("../src/lib/admin/staffSelfServiceLogic.ts");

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

const cycleRange = { startYmd: "2026-11-21", endYmd: "2026-12-20" };
const todayYmd = "2026-12-03";
const cfg = policyMod.POLICY_2026_DEFAULTS;

/* ─────────────────────────── [1] Permission Quota & Daily Context ─────────────────────────── */
console.log("\n[1] Permission Usage, Pending Reservation & Daily Cap");

await test("computeStaffPermissionUsage sums ledger + pending requests, refunds rejected, and computes daily context", () => {
  const ledger = [
    {
      id: "uid_doaa_2026-11-24_late",
      workerId: "uid_doaa",
      date: "2026-11-24",
      kind: "late" as const,
      actualMinutes: 30,
      chargedMinutes: 30,
      covered: true,
      status: "applied" as const,
      source: "admin" as const,
    },
    // Prior cycle entry MUST NOT be counted in current cycle
    {
      id: "uid_doaa_2026-10-25_late",
      workerId: "uid_doaa",
      date: "2026-10-25",
      kind: "late" as const,
      actualMinutes: 60,
      chargedMinutes: 60,
      covered: true,
      status: "applied" as const,
      source: "admin" as const,
    },
  ];
  const exceptions = [
    {
      id: "ex_pending_early",
      workerId: "uid_doaa",
      type: "early_permission",
      exceptionDate: "2026-12-03",
      lateMinutes: 60,
      status: "pending",
    },
    {
      id: "ex_rejected_late",
      workerId: "uid_doaa",
      type: "advance_late",
      exceptionDate: "2026-12-01",
      lateMinutes: 120,
      status: "rejected",
    },
  ];

  const usage = logicMod.computeStaffPermissionUsage(ledger, exceptions, cycleRange, cfg, todayYmd);
  assert.equal(usage.count, 2, "Expected 1 ledger + 1 pending permission = 2");
  assert.equal(usage.minutes, 90, "Expected 30 + 60 = 90 minutes (rejected & prior-cycle excluded)");

  const sameDayEarly = logicMod.computeStaffDailyPermissionCtx(
    "2026-12-03",
    "early_permission",
    ledger,
    exceptions,
    cycleRange,
    cfg,
    todayYmd,
  );
  assert.equal(sameDayEarly.dailyUsedMinutes, 60);
  assert.equal(sameDayEarly.sameKindAlreadyBooked, true);

  const sameDayLate = logicMod.computeStaffDailyPermissionCtx(
    "2026-12-03",
    "advance_late",
    ledger,
    exceptions,
    cycleRange,
    cfg,
    todayYmd,
  );
  assert.equal(sameDayLate.dailyUsedMinutes, 60);
  assert.equal(sameDayLate.sameKindAlreadyBooked, false);
});

/* ─────────────────────────── [2] All 10 Request Builders ─────────────────────────── */
console.log("\n[2] Self-Service Exception, Leave, Overtime, Excuse & Advance Builders");

await test("buildStaffExceptionPayload validates all 10 request types with strict caps & graceful missing hireDate", () => {
  const baseInput = {
    workerId: "uid_doaa",
    workerName: "Doaa",
    workerEmail: "DOAA@MFT.COM",
    staffRole: "ops_admin" as const,
    todayCairoYmd: todayYmd,
    cycleRange,
    ledger: [],
    existingExceptions: [],
    adjustments: [],
    weekendDays: [5, 6],
    holidays: ["2026-12-07"],
    cfg,
  };

  // Valid advance_late (rounds 35m -> 45m via HR-POL-2026 block)
  const latePerm = logicMod.buildStaffExceptionPayload({
    ...baseInput,
    type: "advance_late",
    exceptionDate: "2026-12-03",
    lateMinutes: 35,
    reason: "Doctor appointment",
  });
  assert.equal(latePerm.ok, true);
  if (latePerm.ok) {
    assert.equal(latePerm.payload.lateMinutes, 45);
    assert.equal(latePerm.payload.staffRole, "ops_admin");
    assert.equal(latePerm.payload.workerEmail, "doaa@mft.com");
    assert.equal(latePerm.payload.status, "pending");
  }

  // Duplicate permission same kind same day blocked
  const dupPerm = logicMod.buildStaffExceptionPayload({
    ...baseInput,
    type: "advance_late",
    exceptionDate: "2026-12-03",
    lateMinutes: 30,
    reason: "Second morning permission",
    existingExceptions: [
      {
        id: "ex1",
        workerId: "uid_doaa",
        type: "advance_late",
        exceptionDate: "2026-12-03",
        lateMinutes: 30,
        status: "pending",
      },
    ],
  });
  assert.equal(dupPerm.ok, false);

  // Leave working days exclude Fri/Sat (2026-12-04 Fri, 2026-12-05 Sat) & Holiday (2026-12-07)
  // Range 2026-12-03 (Thu) -> 2026-12-08 (Tue) = Thu(1), Sun(2), Tue(3) = 3 working days!
  const annualNoHireDate = logicMod.buildStaffExceptionPayload({
    ...baseInput,
    type: "annual_leave",
    exceptionDate: "2026-12-03",
    endDate: "2026-12-08",
    reason: "Family travel",
    workerProfile: null, // No linked hireDate -> gracefully allowed for HR review
  });
  assert.equal(annualNoHireDate.ok, true);
  if (annualNoHireDate.ok) {
    assert.equal(annualNoHireDate.payload.leaveDays, 3);
    assert.equal(annualNoHireDate.payload.endDate, "2026-12-08");
  }

  // Annual leave WITH probation hireDate MUST enforce HR-POL-2026 probation lock!
  const probationAnnual = logicMod.buildStaffExceptionPayload({
    ...baseInput,
    type: "annual_leave",
    exceptionDate: "2026-12-03",
    endDate: "2026-12-03",
    reason: "Vacation",
    workerProfile: { hireDate: "2026-10-01", leaveLawType: "new_15" },
  });
  assert.equal(probationAnnual.ok, false);

  // Entirely weekend leave rejected
  const weekendLeave = logicMod.buildStaffExceptionPayload({
    ...baseInput,
    type: "unpaid_leave",
    exceptionDate: "2026-12-04",
    endDate: "2026-12-05",
    reason: "Weekend",
  });
  assert.equal(weekendLeave.ok, false);

  // Overtime bounds
  const badOt = logicMod.buildStaffExceptionPayload({
    ...baseInput,
    type: "overtime",
    exceptionDate: "2026-12-03",
    lateMinutes: 5,
    reason: "Too short",
  });
  assert.equal(badOt.ok, false);

  const okOt = logicMod.buildStaffExceptionPayload({
    ...baseInput,
    type: "overtime",
    exceptionDate: "2026-12-03",
    lateMinutes: 90,
    reason: "Campaign launch",
  });
  assert.equal(okOt.ok, true);

  // Advance salary cap
  const overAdvance = logicMod.buildStaffExceptionPayload({
    ...baseInput,
    type: "advance_request",
    exceptionDate: "2026-12-03",
    requestedAmount: 4000,
    reason: "Urgent expense",
    workerProfile: { expectedSalary: 5000 },
    adjustments: [{ type: "advance", amount: 2000, date: "2026-11-28", status: "applied" }],
  });
  assert.equal(overAdvance.ok, false);

  // Other types (early_permission, sick_leave, emergency_leave, late, absent)
  for (const t of ["early_permission", "sick_leave", "emergency_leave", "late", "absent"] as const) {
    const res = logicMod.buildStaffExceptionPayload({
      ...baseInput,
      type: t,
      exceptionDate: "2026-12-03",
      endDate: t.endsWith("_leave") ? "2026-12-03" : null,
      lateMinutes: t === "early_permission" ? 30 : t === "late" ? 20 : null,
      reason: `Valid ${t}`,
    });
    assert.equal(res.ok, true, `Type ${t} should succeed`);
  }
});

/* ─────────────────────────── [3] External Mission Builder ─────────────────────────── */
console.log("\n[3] External Mission Builder");

await test("buildStaffMissionPayload validates hours (0.5-16) and compressed screenshot proof", () => {
  const validProof = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";

  const badProof = logicMod.buildStaffMissionPayload({
    workerId: "uid_gloria",
    workerName: "Gloria",
    workerEmail: "gloria@mft.com",
    staffRole: "ops_admin",
    exceptionDate: todayYmd,
    missionHours: 4,
    reason: "Client meeting",
    proofDataUrl: "https://example.com/not-data-url.png",
  });
  assert.equal(badProof.ok, false);

  const badHours = logicMod.buildStaffMissionPayload({
    workerId: "uid_gloria",
    workerName: "Gloria",
    workerEmail: "gloria@mft.com",
    staffRole: "ops_admin",
    exceptionDate: todayYmd,
    missionHours: 20,
    reason: "Client meeting",
    proofDataUrl: validProof,
  });
  assert.equal(badHours.ok, false);

  const good = logicMod.buildStaffMissionPayload({
    workerId: "uid_gloria",
    workerName: "Gloria",
    workerEmail: "gloria@mft.com",
    staffRole: "ops_admin",
    exceptionDate: todayYmd,
    missionHours: 3.5,
    reason: "Shoot supervision at 67 Studio",
    proofDataUrl: validProof,
    proofFileName: "uber.jpg",
    proofSha256: "abc123",
  });
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.payload.type, "external_mission");
    assert.equal(good.payload.lateMinutes, 210);
    assert.equal(good.payload.screenshotUrl, validProof);
    assert.equal(good.payload.missionProofDataUrl, validProof);
    assert.equal(good.payload.staffRole, "ops_admin");
  }
});

/* ─────────────────────────── [4] Reimbursements & Duplicate Image Check ─────────────────────────── */
console.log("\n[4] Reimbursements & Duplicate Receipt SHA-256 Guard");

await test("validateStaffReimbursementSubmission enforces outdoor screenshot, purchase quote, and duplicate receipt hash detection", () => {
  const existing = [{ id: "r1", imageHashes: ["hash_used_before"] }];

  const noScreenshot = logicMod.validateStaffReimbursementSubmission(
    {
      type: "outdoor",
      purpose: "Visit Silk Meadow client",
      date: todayYmd,
      amount: 145,
      routeFrom: "Maadi",
      routeTo: "Zamalek",
    },
    existing,
    cfg,
  );
  assert.equal(noScreenshot.ok, false);

  const dupReceipt = logicMod.validateStaffReimbursementSubmission(
    {
      type: "outdoor",
      purpose: "Visit Silk Meadow client",
      date: todayYmd,
      amount: 145,
      routeFrom: "Maadi",
      routeTo: "Zamalek",
      imageSha256: "hash_used_before",
    },
    existing,
    cfg,
  );
  assert.equal(dupReceipt.ok, false);
  assert.equal(dupReceipt.flags.some((f) => f.code === "duplicate_image"), true);

  const validOutdoor = logicMod.validateStaffReimbursementSubmission(
    {
      type: "outdoor",
      purpose: "Visit Silk Meadow client",
      date: todayYmd,
      amount: 145,
      routeFrom: "Maadi",
      routeTo: "Zamalek",
      imageSha256: "fresh_hash_001",
    },
    existing,
    cfg,
  );
  assert.equal(validOutdoor.ok, true);

  const validPurchaseLink = logicMod.validateStaffReimbursementSubmission(
    {
      type: "purchase",
      purpose: "SD card 256GB",
      date: todayYmd,
      amount: 950,
      quoteLink: "https://store.example/sd",
    },
    existing,
    cfg,
  );
  assert.equal(validPurchaseLink.ok, true);
});

/* ─────────────────────────── [5] Notifications & Non-Self-Approval Locks ─────────────────────────── */
console.log("\n[5] Private AM Decision Notifications & HR Self-Approval Locks");

await test("isStaffSelfDecisionNotification delivers strictly to matching targetEmail and never leaks across AMs", () => {
  const doaaApproved = {
    eventType: "staff_exception_approved",
    targetEmails: ["doaa@mft.com"],
  };
  assert.equal(logicMod.isStaffSelfDecisionNotification(doaaApproved, "doaa@mft.com"), true);
  assert.equal(logicMod.isStaffSelfDecisionNotification(doaaApproved, "DOAA@MFT.COM"), true);
  assert.equal(logicMod.isStaffSelfDecisionNotification(doaaApproved, "gloria@mft.com"), false);
  assert.equal(
    logicMod.isStaffSelfDecisionNotification(
      { eventType: "exception_approved", targetEmails: ["doaa@mft.com"] },
      "doaa@mft.com",
    ),
    false,
    "Generic worker HR events must NOT leak to ops_admin",
  );
  assert.equal(
    logicMod.isStaffSelfDecisionNotification({ eventType: "staff_exception_approved", targetEmails: [] }, "doaa@mft.com"),
    false,
  );
});

await test("isSelfOwnedHrRecord blocks hr_admin & ops_admin self-approval while permitting super_admin review", () => {
  const hrClaim = { workerId: "uid_hr", workerEmail: "hr@mft.com" };
  const amClaim = { workerId: "uid_doaa", workerEmail: "doaa@mft.com" };

  assert.equal(logicMod.isSelfOwnedHrRecord(hrClaim, "uid_hr", "hr@mft.com", "hr_admin"), true);
  assert.equal(logicMod.isSelfOwnedHrRecord(hrClaim, "other_uid", "HR@MFT.COM", "hr_admin"), true);
  assert.equal(logicMod.isSelfOwnedHrRecord(hrClaim, "uid_super", "admin@mft.com", "super_admin"), false);
  assert.equal(logicMod.isSelfOwnedHrRecord(amClaim, "uid_hr", "hr@mft.com", "hr_admin"), false);
});

/* ─────────────────────────── [6] Nav Guards, Firestore Rules & Privacy Queries ─────────────────────────── */
console.log("\n[6] Nav Guards, Firestore Rules & Privacy Isolation");

await test("Nav allows /admin/my-requests for ops_admin & hr_admin while blocking admin HR queues from ops_admin", () => {
  assert.equal(navMod.isPathAllowedForRole("/admin/my-requests", "ops_admin"), true);
  assert.equal(navMod.isPathAllowedForRole("/admin/my-requests", "hr_admin"), true);
  assert.equal(navMod.isPathAllowedForRole("/admin/my-requests", "super_admin"), true);
  assert.equal(navMod.resolveHrefForRole("/admin/my-requests?tab=expenses", "ops_admin"), "/admin/my-requests?tab=expenses");

  for (const blocked of [
    "/admin/exceptions",
    "/admin/reimbursements",
    "/admin/hr",
    "/admin/workers",
    "/admin/work-sessions",
    "/admin/reports",
    "/admin/tasks",
    "/admin/submissions",
    "/admin/client-portal",
  ]) {
    assert.equal(navMod.isPathAllowedForRole(blocked, "ops_admin"), false, `ops_admin blocked from ${blocked}`);
  }
});

await test("firestore.rules supports HR mission credit for ops_admin, blocks HR self-approval on reimbursements, and preserves query-prover rules", () => {
  const rules = fs.readFileSync(path.join(rootDir, "firestore.rules"), "utf8");
  const wsBlock = rules.match(/match \/workSessions\/\{id\}\s*\{[\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(wsBlock, /\(!ownsIncoming\(\) && !\('staffRole' in request\.resource\.data\)\)/);
  assert.match(wsBlock, /id\.matches\('\^mission_\.\+\$'\)/);
  assert.match(wsBlock, /request\.resource\.data\.get\('staffRole', ''\) == 'ops_admin'/);

  const reimbBlock = rules.match(/match \/reimbursements\/\{id\}\s*\{[\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(reimbBlock, /allow list:\s*if isHrAdmin\(\) \|\| ownsExisting\(\);/);
  assert.match(reimbBlock, /allow create:\s*if isSuperAdmin\(\)\s*\|\|\s*\(isHrAdmin\(\) && !ownsIncoming\(\)\)/);
  assert.match(reimbBlock, /allow update:\s*if isSuperAdmin\(\)\s*\|\|\s*\(isHrAdmin\(\) && !ownsExistingSafe\(\)\)/);
  assert.match(reimbBlock, /allow delete:\s*if isSuperAdmin\(\) \|\| \(isHrAdmin\(\) && !ownsExistingSafe\(\)\);/);
});

await test("my-requests page & staffSelfService.ts ONLY run workerId-scoped subscriptions (no unscoped HR collection reads)", () => {
  const svcSrc = fs.readFileSync(path.join(srcDir, "lib/admin/staffSelfService.ts"), "utf8");
  const subMatches = svcSrc.match(/collection\(db,\s*"(permissionLedger|exceptionRequests|reimbursements|payrollAdjustments)"\)/g) ?? [];
  assert.ok(subMatches.length >= 4);
  for (const colName of ["permissionLedger", "exceptionRequests", "reimbursements", "payrollAdjustments"]) {
    const subRegex = new RegExp(`subscribeOwn[A-Za-z]+\\([\\s\\S]*?collection\\(db,\\s*"${colName}"\\),\\s*where\\("workerId",\\s*"==",\\s*uid\\)`);
    assert.match(svcSrc, subRegex, `${colName} subscription must strictly filter by workerId == uid`);
  }
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("Failed:\n - " + failures.join("\n - "));
  process.exit(1);
}
