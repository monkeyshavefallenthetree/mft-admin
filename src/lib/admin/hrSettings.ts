import {
  collection,
  doc,
  onSnapshot,
  setDoc,
  addDoc,
  deleteDoc,
  updateDoc,
  serverTimestamp,
  getDocs,
  getDoc,
  query,
  where,
  writeBatch,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import { cairoYmd } from "./cairoTime";
import { computeAllowedShiftMs } from "./shiftLifecycle";
import { buildManualWorkSessionPayload, type ManualSessionInput } from "./workTime";
export { buildManualWorkSessionPayload, type ManualSessionInput };
import {
  DEFAULT_HR_SETTINGS,
  EGYPTIAN_HOLIDAYS_TEMPLATE,
  type HrSettings,
  type HolidayItem,
  type PayrollAdjustment,
} from "./hrReports";
import {
  effectiveLeaveDaysForRequest,
  type PermissionLedgerEntry,
  type ReimbursementFlag,
  type ReimbursementStage,
  type ReimbursementType,
} from "./hrPolicy2026";

export interface PayrollCycleRecord {
  id: string; // e.g. "cycle_2026-09-21_2026-10-20"
  cycleLabel: string;
  periodStart: string; // YYYY-MM-DD
  periodEnd: string; // YYYY-MM-DD
  status: "draft" | "approved" | "paid";
  totalGrossPay?: number;
  totalNetPay?: number;
  totalWorkers?: number;
  approvedAt?: { toDate: () => Date } | Date | null;
  approvedBy?: string;
  paidAt?: { toDate: () => Date } | Date | null;
  paidBy?: string;
  notes?: string;
  updatedAt?: unknown;
}

const HR_SETTINGS_LOCAL_CACHE_KEY = "mft_hr_settings_cache_v1";
const HR_MIRROR_TASK_ID = "__hr_system_config__";
let inMemoryHrSettings: HrSettings = { ...DEFAULT_HR_SETTINGS };

function readCachedHrSettings(): Partial<HrSettings> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(HR_SETTINGS_LOCAL_CACHE_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Partial<HrSettings>;
  } catch {
    return {};
  }
}

function writeCachedHrSettings(s: HrSettings): void {
  inMemoryHrSettings = s;
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(HR_SETTINGS_LOCAL_CACHE_KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out as T;
}

/**
 * Real-time subscription to HR settings from Firestore (`settings/hr` + universal mirror).
 */
export function subscribeHrSettings(callback: (settings: HrSettings) => void): () => void {
  let primaryData: (Partial<HrSettings> & { _mirrorUpdatedAtMs?: number }) | null = null;
  let mirrorData: (Partial<HrSettings> & { _mirrorUpdatedAtMs?: number }) | null = null;

  const emitMerged = () => {
    const cached = readCachedHrSettings();
    const pTs = Number(primaryData?._mirrorUpdatedAtMs || 0);
    const mTs = Number(mirrorData?._mirrorUpdatedAtMs || 0);
    const ordered =
      mTs >= pTs
        ? [DEFAULT_HR_SETTINGS, cached, primaryData || {}, mirrorData || {}]
        : [DEFAULT_HR_SETTINGS, cached, mirrorData || {}, primaryData || {}];

    const merged = Object.assign({}, ...ordered) as HrSettings;
    const netCandidates = [
      mTs >= pTs ? mirrorData?.officeNetworks : primaryData?.officeNetworks,
      mTs >= pTs ? primaryData?.officeNetworks : mirrorData?.officeNetworks,
      cached.officeNetworks,
    ];
    for (const nets of netCandidates) {
      if (Array.isArray(nets) && nets.length > 0) {
        merged.officeNetworks = nets;
        break;
      }
    }
    writeCachedHrSettings(merged);
    callback(merged);
  };

  const ref = doc(db, "settings", "hr");
  const unsubPrimary = onSnapshot(
    ref,
    (snap) => {
      if (snap.exists()) {
        primaryData = snap.data() as Partial<HrSettings>;
      }
      emitMerged();
    },
    (err) => {
      console.warn("Error subscribing to hr settings primary:", err);
      emitMerged();
    },
  );

  const mirrorCol = collection(db, "tasks", HR_MIRROR_TASK_ID, "messages");
  const unsubMirror = onSnapshot(
    mirrorCol,
    (snap) => {
      let newest: (Partial<HrSettings> & { _mirrorUpdatedAtMs?: number }) | null = null;
      let maxTs = -1;
      snap.forEach((d) => {
        const data = d.data() as Partial<HrSettings> & { _mirrorUpdatedAtMs?: number };
        const ts = Number(data._mirrorUpdatedAtMs || 0);
        if (ts >= maxTs) {
          maxTs = ts;
          newest = data;
        }
      });
      if (newest) {
        mirrorData = newest;
      }
      emitMerged();
    },
    () => {
      emitMerged();
    },
  );

  return () => {
    unsubPrimary();
    unsubMirror();
  };
}

/**
 * Saves/updates HR settings in Firestore (`settings/hr` + universal mirror `tasks/__hr_system_config__/messages`).
 */
export async function saveHrSettings(settings: Partial<HrSettings>, adminEmail = "admin"): Promise<void> {
  const nowMs = Date.now();
  const base = {
    ...DEFAULT_HR_SETTINGS,
    ...readCachedHrSettings(),
    ...inMemoryHrSettings,
    ...settings,
  };
  const cleanPayload = stripUndefined({
    ...base,
    _mirrorUpdatedAtMs: nowMs,
    updatedAt: serverTimestamp(),
    updatedBy: adminEmail,
  });

  writeCachedHrSettings(base);

  const primaryRef = doc(db, "settings", "hr");
  const mirrorRef = doc(db, "tasks", HR_MIRROR_TASK_ID, "messages", `cfg_${nowMs}`);

  const [primaryRes, mirrorRes] = await Promise.allSettled([
    setDoc(primaryRef, cleanPayload, { merge: true }),
    setDoc(mirrorRef, cleanPayload),
  ]);

  if (primaryRes.status === "rejected" && mirrorRes.status === "rejected") {
    throw primaryRes.reason || mirrorRes.reason;
  }
}

/**
 * Real-time subscription to official holidays collection.
 */
export function subscribeHolidays(callback: (holidays: HolidayItem[]) => void): () => void {
  const ref = collection(db, "holidays");
  return onSnapshot(
    ref,
    (snap) => {
      const list: HolidayItem[] = [];
      snap.forEach((d) => {
        list.push({ id: d.id, ...d.data() } as HolidayItem);
      });
      list.sort((a, b) => (a.date || "").localeCompare(b.date || ""));
      callback(list);
    },
    (err) => {
      console.warn("Error subscribing to holidays:", err);
      callback([]);
    },
  );
}

/**
 * Adds an official holiday to Firestore.
 */
export async function addHoliday(
  item: Omit<HolidayItem, "id">,
  adminEmail = "admin",
): Promise<string> {
  const ref = collection(db, "holidays");
  const docRef = await addDoc(ref, {
    ...item,
    createdAt: serverTimestamp(),
    createdBy: adminEmail,
  });
  return docRef.id;
}

/**
 * Deletes an official holiday by ID.
 */
export async function deleteHoliday(id: string): Promise<void> {
  await deleteDoc(doc(db, "holidays", id));
}

/**
 * Imports the standard Egyptian national holidays template into Firestore.
 * Skips items that already exist for the same date.
 */
export async function seedDefaultEgyptianHolidays(adminEmail = "admin"): Promise<number> {
  const snap = await getDocs(collection(db, "holidays"));
  const existingDates = new Set<string>();
  snap.forEach((d) => {
    const data = d.data();
    if (data.date) existingDates.add(data.date);
  });

  const batch = writeBatch(db);
  let addedCount = 0;

  for (const h of EGYPTIAN_HOLIDAYS_TEMPLATE) {
    if (!existingDates.has(h.date)) {
      const newRef = doc(collection(db, "holidays"));
      batch.set(newRef, {
        ...h,
        createdAt: serverTimestamp(),
        createdBy: adminEmail,
      });
      addedCount++;
    }
  }

  if (addedCount > 0) {
    await batch.commit();
  }
  return addedCount;
}

/**
 * Real-time subscription to payroll adjustments (advances, allowances, bonuses, deductions).
 */
export function subscribePayrollAdjustments(
  callback: (adjustments: PayrollAdjustment[]) => void,
): () => void {
  const ref = collection(db, "payrollAdjustments");
  return onSnapshot(
    ref,
    (snap) => {
      const list: PayrollAdjustment[] = [];
      snap.forEach((d) => {
        list.push({ id: d.id, ...d.data() } as PayrollAdjustment);
      });
      list.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
      callback(list);
    },
    (err) => {
      console.warn("Error subscribing to payroll adjustments:", err);
      callback([]);
    },
  );
}

/**
 * Records a cash advance (سلفة), allowance (بدل), bonus, or disciplinary deduction.
 */
export async function addPayrollAdjustment(
  adjustment: Omit<PayrollAdjustment, "id">,
  adminEmail = "admin",
): Promise<string> {
  const ref = collection(db, "payrollAdjustments");
  const docRef = await addDoc(ref, {
    ...adjustment,
    status: adjustment.status || "applied",
    createdAt: serverTimestamp(),
    createdBy: adminEmail,
  });
  return docRef.id;
}

/**
 * Deletes a payroll adjustment.
 */
export async function deletePayrollAdjustment(id: string): Promise<void> {
  await deleteDoc(doc(db, "payrollAdjustments", id));
}

/**
 * Real-time subscription to payroll cycle records.
 */
export function subscribePayrollCycles(
  callback: (cycles: Record<string, PayrollCycleRecord>) => void,
): () => void {
  const ref = collection(db, "payrollCycles");
  return onSnapshot(
    ref,
    (snap) => {
      const map: Record<string, PayrollCycleRecord> = {};
      snap.forEach((d) => {
        map[d.id] = { id: d.id, ...d.data() } as PayrollCycleRecord;
      });
      callback(map);
    },
    (err) => {
      console.warn("Error subscribing to payroll cycles:", err);
      callback({});
    },
  );
}

/**
 * Updates or sets the status of a payroll cycle (e.g. draft, approved, paid).
 */
export async function setPayrollCycleStatus(
  cycleId: string,
  data: Partial<PayrollCycleRecord>,
  adminEmail = "admin",
): Promise<void> {
  const ref = doc(db, "payrollCycles", cycleId);
  await setDoc(
    ref,
    {
      ...data,
      id: cycleId,
      updatedAt: serverTimestamp(),
      updatedBy: adminEmail,
    },
    { merge: true },
  );
}

/**
 * Excuses a worker's absence / grants leave (single day or range) or records
 * admin-approved overtime directly into `exceptionRequests`.
 */
export async function excuseWorkerAbsence(payload: {
  workerId: string;
  workerName: string;
  workerEmail?: string;
  date: string;
  endDate?: string;
  leaveType: "annual" | "sick" | "casual" | "official" | "unpaid" | "overtime";
  overtimeMinutes?: number;
  weekendDays?: number[];
  holidays?: HolidayItem[];
  reason: string;
  adminEmail?: string;
}): Promise<string> {
  const startYmd = payload.date;
  const endYmd = payload.endDate && payload.endDate >= startYmd ? payload.endDate : startYmd;
  const isOt = payload.leaveType === "overtime";
  const mappedType = isOt
    ? "overtime"
    : payload.leaveType === "annual"
      ? "annual_leave"
      : payload.leaveType === "unpaid"
        ? "unpaid_leave"
        : payload.leaveType === "sick"
          ? "sick_leave"
          : payload.leaveType === "casual"
            ? "emergency_leave"
            : "absent";

  const leaveDays = isOt
    ? 0
    : effectiveLeaveDaysForRequest(
        {
          exceptionDate: startYmd,
          endDate: endYmd,
        },
        payload.weekendDays || [5, 6],
        payload.holidays || [],
      );
  const otMins = isOt ? Math.max(15, Math.round(payload.overtimeMinutes || 60)) : null;

  const ref = collection(db, "exceptionRequests");
  const docRef = await addDoc(ref, {
    workerId: payload.workerId,
    workerName: payload.workerName,
    workerEmail: payload.workerEmail || "",
    type: mappedType,
    leaveType: payload.leaveType,
    ...(isOt
      ? { overtimeMinutes: otMins, lateMinutes: otMins }
      : {
          leaveDays,
          ...(endYmd !== startYmd ? { endDate: endYmd } : {}),
        }),
    exceptionDate: startYmd,
    reason: isOt
      ? `[Admin Overtime Credit: ${otMins}m] ${payload.reason}`
      : `[Approved Excuse: ${payload.leaveType.toUpperCase()}] ${payload.reason}`,
    status: "approved",
    approvedAt: serverTimestamp(),
    approvedBy: payload.adminEmail || "admin",
    createdAt: serverTimestamp(),
    submittedAt: serverTimestamp(),
  });

  // If crediting overtime and the worker already has a workSession that day, sync OT fields and unlock capped clocked-out work time
  if (isOt && otMins && payload.workerId && startYmd) {
    try {
      const sessRef = doc(db, "workSessions", `${payload.workerId}_${startYmd}`);
      const sessSnap = await getDoc(sessRef);
      if (sessSnap.exists()) {
        const sData = sessSnap.data();
        const std = typeof sData.standardHours === "number" && sData.standardHours > 0 ? sData.standardHours : 8;
        const prevOt = typeof sData.overtimeMinutes === "number" && sData.overtimeMinutes > 0 ? sData.overtimeMinutes : 0;
        const nextOt = prevOt + otMins;
        const nextAllowedMs = computeAllowedShiftMs(std, nextOt);
        const toMs = (v: unknown): number | null => {
          if (!v) return null;
          if (v instanceof Date) return v.getTime();
          if (typeof (v as { toDate?: () => Date }).toDate === "function") return (v as { toDate: () => Date }).toDate().getTime();
          if (typeof (v as { seconds?: number }).seconds === "number") return (v as { seconds: number }).seconds * 1000;
          return null;
        };
        const inMs = toMs(sData.startTime) ?? toMs(sData.loginTime);
        const outMs = toMs(sData.endTime) ?? toMs(sData.logoutTime);
        const patch: Record<string, unknown> = {
          overtimeMinutes: nextOt,
          allowedShiftMs: nextAllowedMs,
          lastUpdated: serverTimestamp(),
        };
        if (!sData.isActive && inMs != null && outMs != null && outMs > inMs) {
          const prevWork = typeof sData.totalWorkTime === "number" ? sData.totalWorkTime : 0;
          const unlockedWork = Math.min(nextAllowedMs, Math.max(prevWork, outMs - inMs));
          patch.totalWorkTime = unlockedWork;
          patch.bankedWorkTime = unlockedWork;
        }
        await updateDoc(sessRef, patch);
      }
    } catch {
      /* non-fatal */
    }
  }
  return docRef.id;
}

/* ═══════════════════════════ HR-POL-2026 data ═══════════════════════════ */

export type PermissionLedgerDoc = PermissionLedgerEntry & {
  id: string;
  workerName?: string;
  createdAt?: { toDate: () => Date } | null;
  reversedAt?: { toDate: () => Date } | null;
  reversedBy?: string;
};

/** Live `permissionLedger` entries (all workers). Filter by date range on the client. */
export function subscribePermissionLedger(callback: (rows: PermissionLedgerDoc[]) => void): () => void {
  return onSnapshot(
    collection(db, "permissionLedger"),
    (snap) => {
      const list: PermissionLedgerDoc[] = [];
      snap.forEach((d) => list.push({ id: d.id, ...d.data() } as PermissionLedgerDoc));
      list.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
      callback(list);
    },
    (err) => {
      console.warn("Error subscribing to permissionLedger:", err);
      callback([]);
    },
  );
}

/** Admin reversal of a permission (restores the worker's quota). */
export async function reversePermission(id: string, adminEmail = "admin"): Promise<void> {
  await setDoc(
    doc(db, "permissionLedger", id),
    {
      status: "reversed",
      reversedAt: serverTimestamp(),
      reversedBy: adminEmail,
    },
    { merge: true },
  );
}

/** Re-applies a previously reversed permission. */
export async function reapplyPermission(id: string, adminEmail = "admin"): Promise<void> {
  await setDoc(
    doc(db, "permissionLedger", id),
    {
      status: "applied",
      reappliedAt: serverTimestamp(),
      reappliedBy: adminEmail,
    },
    { merge: true },
  );
}

/**
 * Revokes an already-approved leave/exception request (`status: "rejected"`),
 * immediately restoring the deducted leave days back to the worker's balance.
 */
export async function revokeApprovedLeaveRequest(
  requestId: string,
  adminEmail = "admin",
  reason = "تم إلغاء الإجازة المعتمدة وإعادة الرصيد إلى حساب الموظف",
): Promise<void> {
  await updateDoc(doc(db, "exceptionRequests", requestId), {
    status: "rejected",
    adminResponse: reason,
    rejectedAt: serverTimestamp(),
    rejectedBy: adminEmail,
    revokedAt: serverTimestamp(),
    revokedBy: adminEmail,
  });
}

export interface ApprovedRequestRow {
  id: string;
  workerId: string;
  workerName?: string;
  type: string;
  leaveType?: string;
  exceptionDate: string;
  endDate?: string;
  lateMinutes?: number | null;
  overtimeMinutes?: number | null;
  leaveDays?: number | null;
  reason?: string;
  status: string;
  createdAt?: { toDate: () => Date };
}

/** Approved overtime + leave + lateness + early permission requests (used by payroll and leave/permission balances). */
export function subscribeApprovedPolicyRequests(callback: (rows: ApprovedRequestRow[]) => void): () => void {
  const q = query(collection(db, "exceptionRequests"), where("status", "==", "approved"));
  return onSnapshot(
    q,
    (snap) => {
      const list: ApprovedRequestRow[] = [];
      snap.forEach((d) => {
        const data = d.data();
        if (
          data.type === "overtime" ||
          data.type === "annual_leave" ||
          data.type === "unpaid_leave" ||
          data.type === "sick_leave" ||
          data.type === "emergency_leave" ||
          data.type === "absence" ||
          data.type === "absent" ||
          data.type === "late" ||
          data.type === "advance_late" ||
          data.type === "early_permission"
        ) {
          list.push({ id: d.id, ...data } as ApprovedRequestRow);
        }
      });
      callback(list);
    },
    (err) => {
      console.warn("Error subscribing to approved requests:", err);
      callback([]);
    },
  );
}

/**
 * Merges `permissionLedger` entries with approved `advance_late` and `early_permission`
 * requests from `exceptionRequests` so approved permissions always reflect in worker
 * permission balances and payroll even if the ledger doc was created before approval
 * (with `covered: false`) or without a clock-in/out session.
 */
export function mergeLedgerWithApprovedRequests(
  ledger: PermissionLedgerDoc[],
  approvedRequests: ApprovedRequestRow[],
  minMinutes = 30,
  maxSingleMinutes = 120,
): PermissionLedgerDoc[] {
  const byKey = new Map<string, PermissionLedgerDoc>();
  for (const row of ledger) {
    byKey.set(`${row.workerId}_${row.date}_${row.kind}`, row);
  }
  const minStep = Math.max(1, minMinutes);
  const maxStep = Math.max(minStep, maxSingleMinutes);

  for (const req of approvedRequests) {
    if (req.status !== "approved" || !req.workerId || !req.exceptionDate) continue;
    if (req.type !== "advance_late" && req.type !== "early_permission") continue;

    const isEarly = req.type === "early_permission";
    const kind: PermissionLedgerDoc["kind"] = isEarly ? "early_leave" : "late";
    const key = `${req.workerId}_${req.exceptionDate}_${kind}`;
    const docId = `${req.workerId}_${req.exceptionDate}_${isEarly ? "early" : "late"}`;
    const rawMins = Math.max(minStep, Number(req.lateMinutes) || minStep);
    const roundingBlock = 15; // HR-POL-2026: 30m minimum floor, rounded up in 15m blocks
    const chargedMins = Math.min(maxStep, Math.max(minStep, Math.ceil(rawMins / roundingBlock) * roundingBlock));
    const existing = byKey.get(key);

    if (!existing) {
      byKey.set(key, {
        id: docId,
        workerId: req.workerId,
        workerName: req.workerName,
        date: req.exceptionDate,
        kind,
        actualMinutes: rawMins,
        chargedMinutes: chargedMins,
        covered: true,
        fallbackPenaltyDays: 0,
        source: "admin",
        reason: req.reason || (isEarly ? "إذن انصراف مبكر معتمد" : "إذن تأخير معتمد"),
        status: "applied",
        createdAt: req.createdAt ?? null,
      });
    } else if (existing.status !== "reversed" && (!existing.covered || (existing.chargedMinutes || 0) === 0)) {
      byKey.set(key, {
        ...existing,
        covered: true,
        actualMinutes: existing.actualMinutes || rawMins,
        chargedMinutes: existing.chargedMinutes || chargedMins,
        fallbackPenaltyDays: 0,
        source: "admin",
      });
    }
  }

  return Array.from(byKey.values()).sort((a, b) => (b.date || "").localeCompare(a.date || ""));
}

export type ReimbursementPayoutMethod = "payroll" | "instant_transfer";

export type ReimbursementDoc = {
  id: string;
  workerId: string;
  workerName?: string;
  workerEmail?: string;
  staffRole?: "ops_admin" | "hr_admin";
  type: ReimbursementType;
  stage: ReimbursementStage;
  purpose: string;
  date: string;
  routeFrom?: string;
  routeTo?: string;
  /** Outdoor: final ride price. Purchase: estimated amount from the quote. */
  amount: number;
  quoteLink?: string | null;
  approvedAmount?: number | null;
  invoiceAmount?: number | null;
  paidAmount?: number | null;
  /**
   * How the approved claim is disbursed:
   * - "payroll": added as an allowance to the monthly salary at the start of the month
   * - "instant_transfer": transferred immediately by the admin and excluded from monthly payroll
   */
  payoutMethod?: ReimbursementPayoutMethod;
  attachmentIds?: string[];
  attachmentKinds?: string[];
  imageHashes?: string[];
  checklist?: Record<string, boolean>;
  flags?: ReimbursementFlag[];
  adminNote?: string;
  overrideReason?: string;
  payrollAdjustmentId?: string | null;
  createdAt?: { toDate: () => Date } | null;
  updatedAt?: { toDate: () => Date } | null;
  reviewedAt?: { toDate: () => Date } | null;
  reviewedBy?: string;
};

export type ReimbursementAttachmentDoc = {
  id: string;
  reimbursementId: string;
  workerId: string;
  kind: "ride_screenshot" | "quote" | "proforma" | "invoice";
  dataUrl: string;
  sha256: string;
  width?: number;
  height?: number;
  bytes?: number;
  fileName?: string;
};

export function subscribeReimbursements(callback: (rows: ReimbursementDoc[]) => void): () => void {
  return onSnapshot(
    collection(db, "reimbursements"),
    (snap) => {
      const list: ReimbursementDoc[] = [];
      snap.forEach((d) => list.push({ id: d.id, ...d.data() } as ReimbursementDoc));
      list.sort(
        (a, b) => (b.createdAt?.toDate?.()?.getTime() ?? 0) - (a.createdAt?.toDate?.()?.getTime() ?? 0),
      );
      callback(list);
    },
    (err) => {
      console.warn("Error subscribing to reimbursements:", err);
      callback([]);
    },
  );
}

/** Loads the (heavy) image attachments of one reimbursement on demand. */
export async function loadReimbursementAttachments(r: ReimbursementDoc): Promise<ReimbursementAttachmentDoc[]> {
  const ids = r.attachmentIds ?? [];
  const out: ReimbursementAttachmentDoc[] = [];
  for (const id of ids) {
    try {
      const snap = await getDoc(doc(db, "reimbursementAttachments", id));
      if (snap.exists()) out.push({ id: snap.id, ...snap.data() } as ReimbursementAttachmentDoc);
    } catch (e) {
      console.warn("attachment load failed", id, e);
    }
  }
  return out;
}

/** Purchase stage 1: approve the quote and lock the approved amount. */
export async function approveReimbursementQuote(
  r: ReimbursementDoc,
  approvedAmount: number,
  note: string,
  adminEmail = "admin",
): Promise<void> {
  await updateDoc(doc(db, "reimbursements", r.id), {
    stage: "pending_invoice",
    approvedAmount,
    adminNote: note || "",
    preApprovedAt: serverTimestamp(),
    preApprovedBy: adminEmail,
    updatedAt: serverTimestamp(),
  });
}

/**
 * Final approval:
 * - When `payoutMethod === "payroll"` (default): records a `payrollAdjustments` allowance
 *   (`source = "reimbursement"`) so it drops onto the worker's monthly salary at the start of the month.
 * - When `payoutMethod === "instant_transfer"`: marks the claim approved as paid immediately
 *   WITHOUT creating a `payrollAdjustments` record, so it is NOT added to the monthly salary.
 */
export async function approveReimbursementFinal(
  r: ReimbursementDoc,
  payload: {
    amount: number;
    note: string;
    checklist: Record<string, boolean>;
    overrideReason?: string;
    payoutMethod?: ReimbursementPayoutMethod;
  },
  adminEmail = "admin",
): Promise<string | null> {
  const payoutMethod: ReimbursementPayoutMethod = payload.payoutMethod ?? "payroll";
  let adjId: string | null = null;

  if (payoutMethod === "payroll") {
    const label = r.type === "outdoor" ? "مأمورية خارجية" : "مشتريات";
    const adjRef = await addDoc(collection(db, "payrollAdjustments"), {
      workerId: r.workerId,
      workerName: r.workerName || "",
      type: "allowance",
      amount: payload.amount,
      date: cairoYmd(),
      reason: `[${label}] ${r.purpose}${r.type === "outdoor" && r.routeFrom ? ` (${r.routeFrom} → ${r.routeTo})` : ""}`,
      status: "applied",
      source: "reimbursement",
      reimbursementId: r.id,
      createdAt: serverTimestamp(),
      createdBy: adminEmail,
    });
    adjId = adjRef.id;
  }

  await updateDoc(doc(db, "reimbursements", r.id), {
    stage: "approved",
    approvedAmount: r.type === "outdoor" ? payload.amount : r.approvedAmount ?? payload.amount,
    paidAmount: payload.amount,
    payoutMethod,
    checklist: payload.checklist,
    adminNote: payload.note || "",
    overrideReason: payload.overrideReason || "",
    payrollAdjustmentId: adjId,
    reviewedAt: serverTimestamp(),
    reviewedBy: adminEmail,
    updatedAt: serverTimestamp(),
  });
  return adjId;
}

export async function rejectReimbursement(r: ReimbursementDoc, note: string, adminEmail = "admin"): Promise<void> {
  await updateDoc(doc(db, "reimbursements", r.id), {
    stage: "rejected",
    adminNote: note || "",
    reviewedAt: serverTimestamp(),
    reviewedBy: adminEmail,
    updatedAt: serverTimestamp(),
  });
}

/** Updates HR-POL-2026 contract, joining date, compensation, and leave onboarding fields on a worker profile. */
export async function saveWorkerLeaveProfile(
  workerId: string,
  data: {
    hireDate?: string | null;
    attendanceStartDate?: string | null;
    leaveLawType?: "new_15" | "legacy_21";
    priorUsedLeaveDays?: number;
    carriedOverLeaveDays?: number;
    carryOverApprovedBy?: string;
    hourlyRate?: number;
    expectedSalary?: number | string | null;
    status?: "approved" | "pending" | "rejected";
  },
): Promise<void> {
  await updateDoc(doc(db, "workers", workerId), { ...data, leaveProfileUpdatedAt: serverTimestamp() });
}

/** Bulk-sets the MFT system attendance start date for existing workers migrating onto the new platform. */
export async function bulkSetSystemStartDate(workerIds: string[], attendanceStartDate: string): Promise<void> {
  await Promise.all(
    workerIds.map((id) =>
      updateDoc(doc(db, "workers", id), {
        attendanceStartDate,
        leaveProfileUpdatedAt: serverTimestamp(),
      }),
    ),
  );
}

/** Updates identity, role, department, contact, skills, or soft status (`approved` / `inactive`) on a worker profile. */
export async function saveWorkerProfileDetails(
  workerId: string,
  patch: {
    firstName?: string;
    lastName?: string;
    phone?: string;
    role?: string;
    department?: string;
    employmentType?: string;
    expectedHours?: number;
    government?: string;
    city?: string;
    portfolioLink?: string;
    emergencyContact?: string;
    skills?: string[];
    status?: "approved" | "pending" | "rejected" | "inactive";
  },
): Promise<void> {
  await updateDoc(doc(db, "workers", workerId), {
    ...patch,
    profileUpdatedAt: serverTimestamp(),
  });
}

/** Creates or updates a worker attendance session manually by HR / Super Admin (`workSessions/{workerId}_{date}`). */
export async function upsertManualWorkSession(
  input: ManualSessionInput & { sessionIdOverride?: string },
): Promise<string> {
  const built = buildManualWorkSessionPayload(input);
  const docId = input.sessionIdOverride || built.sessionId;
  const isActive = !built.logoutDate;

  await setDoc(
    doc(db, "workSessions", docId),
    {
      workerId: input.workerId,
      workerName: input.workerName,
      workerEmail: input.workerEmail || "",
      department: input.department || "general",
      role: input.role || "member",
      date: input.date,
      loginTime: built.loginDate,
      startTime: built.loginDate,
      logoutTime: built.logoutDate,
      endTime: built.logoutDate,
      segmentStartAt: isActive ? built.loginDate : null,
      totalWorkTime: built.totalWorkTimeMs,
      bankedWorkTime: built.totalWorkTimeMs,
      standardHours: built.standardHours,
      overtimeMinutes: built.overtimeMinutes,
      allowedShiftMs: built.allowedShiftMs,
      isActive,
      isLate: built.isLate,
      attendanceStatus: built.attendanceStatus,
      presenceStatus: isActive ? "active" : "offline",
      autoClockedOut: false,
      editedByAdmin: input.adminEmail || "admin",
      editedAt: serverTimestamp(),
      ...(input.note ? { shiftNote: input.note.trim() } : {}),
      lastUpdated: serverTimestamp(),
    },
    { merge: true },
  );

  // Sync manual shift overtime with `exceptionRequests` so Payroll, Work Sessions, and Reports credit it uniformly.
  const otDocId = `manual_ot_${input.workerId}_${input.date}`;
  const otRef = doc(db, "exceptionRequests", otDocId);
  try {
    if (built.overtimeMinutes > 0) {
      await setDoc(
        otRef,
        {
          workerId: input.workerId,
          workerName: input.workerName,
          workerEmail: input.workerEmail || "",
          type: "overtime",
          leaveType: "overtime",
          exceptionDate: input.date,
          overtimeMinutes: built.overtimeMinutes,
          lateMinutes: built.overtimeMinutes,
          reason: input.note?.trim()
            ? `[Manual Shift OT: ${built.overtimeMinutes}m] ${input.note.trim()}`
            : `[Manual Shift OT: ${built.overtimeMinutes}m]`,
          status: "approved",
          source: "manual_shift",
          approvedAt: serverTimestamp(),
          approvedBy: input.adminEmail || "admin",
          createdAt: serverTimestamp(),
          submittedAt: serverTimestamp(),
        },
        { merge: true },
      );
    } else {
      const existingOt = await getDoc(otRef);
      if (existingOt.exists()) {
        await deleteDoc(otRef);
      }
    }
  } catch {
    /* non-fatal if HR admin targets restricted doc */
  }
  return docId;
}

