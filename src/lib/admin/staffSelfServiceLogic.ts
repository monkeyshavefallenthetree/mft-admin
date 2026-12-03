/**
 * Pure, framework-free HR-POL-2026 validation & isolation helpers for
 * Account Manager (`ops_admin`) and HR Staff (`hr_admin`) self-service requests.
 *
 * Zero Firebase / React imports so this module can be unit-tested directly under Node.
 */

import {
  chargeableMinutes,
  computeLeaveAccrual,
  countWorkingLeaveDaysInRange,
  effectiveLeaveDaysForRequest,
  POLICY_2026_DEFAULTS,
  priorUsedRecordedOn,
  remainingQuota,
  usageFromLedger,
  validateLeaveRequest,
  validatePermissionRequest,
  validateReimbursement,
  type CycleUsage,
  type DailyPermissionContext,
  type LeaveAccrualResult,
  type LeaveLawType,
  type PermissionLedgerEntry,
  type Policy2026Config,
  type ReimbursementFlag,
  type ReimbursementStage,
  type ReimbursementType,
} from "./hrPolicy2026";
import type { AdminRole } from "./nav";
import type { StaffShiftRole } from "./staffShiftLifecycle";

export type StaffExceptionType =
  | "advance_late"
  | "early_permission"
  | "external_mission"
  | "annual_leave"
  | "unpaid_leave"
  | "sick_leave"
  | "emergency_leave"
  | "overtime"
  | "late"
  | "absent"
  | "advance_request";

export type StaffExceptionCategory =
  | "permission"
  | "leave"
  | "mission"
  | "overtime"
  | "excuse"
  | "advance";

export interface StaffExceptionMetaItem {
  type: StaffExceptionType;
  en: string;
  ar: string;
  category: StaffExceptionCategory;
}

export const STAFF_EXCEPTION_META: Record<StaffExceptionType, StaffExceptionMetaItem> = {
  advance_late: {
    type: "advance_late",
    en: "Late Permission",
    ar: "إذن تأخير شهري",
    category: "permission",
  },
  early_permission: {
    type: "early_permission",
    en: "Early Leave Permission",
    ar: "إذن انصراف مبكر",
    category: "permission",
  },
  external_mission: {
    type: "external_mission",
    en: "External Mission",
    ar: "مأمورية خارجية",
    category: "mission",
  },
  annual_leave: {
    type: "annual_leave",
    en: "Annual Leave",
    ar: "إجازة سنوية",
    category: "leave",
  },
  unpaid_leave: {
    type: "unpaid_leave",
    en: "Unpaid Leave",
    ar: "إجازة بدون مرتب",
    category: "leave",
  },
  sick_leave: {
    type: "sick_leave",
    en: "Sick Leave",
    ar: "إجازة مرضية",
    category: "leave",
  },
  emergency_leave: {
    type: "emergency_leave",
    en: "Emergency Leave",
    ar: "إجازة عارضة",
    category: "leave",
  },
  overtime: {
    type: "overtime",
    en: "Overtime",
    ar: "عمل إضافي",
    category: "overtime",
  },
  late: {
    type: "late",
    en: "Late Excuse",
    ar: "عذر تأخير",
    category: "excuse",
  },
  absent: {
    type: "absent",
    en: "Absence Excuse",
    ar: "عذر غياب",
    category: "excuse",
  },
  advance_request: {
    type: "advance_request",
    en: "Salary Advance",
    ar: "سلفة",
    category: "advance",
  },
};

export const STAFF_REQUEST_FORM_TYPES: readonly Exclude<StaffExceptionType, "external_mission">[] = [
  "advance_late",
  "early_permission",
  "annual_leave",
  "unpaid_leave",
  "sick_leave",
  "emergency_leave",
  "overtime",
  "late",
  "absent",
  "advance_request",
];

export function isLeaveExceptionType(type?: string | null): boolean {
  return (
    type === "annual_leave" ||
    type === "unpaid_leave" ||
    type === "sick_leave" ||
    type === "emergency_leave"
  );
}

export function isPermissionExceptionType(type?: string | null): boolean {
  return type === "advance_late" || type === "early_permission";
}

export interface StaffExceptionRecord {
  id: string;
  workerId: string;
  workerName?: string;
  workerEmail?: string;
  staffRole?: StaffShiftRole;
  type: string;
  exceptionDate?: string;
  endDate?: string | null;
  lateMinutes?: number | null;
  overtimeMinutes?: number | null;
  leaveDays?: number | null;
  missionHours?: number | null;
  requestedAmount?: number | null;
  supportingEvidence?: string | null;
  screenshotUrl?: string | null;
  missionProofDataUrl?: string | null;
  missionProofFileName?: string | null;
  missionProofSha256?: string | null;
  reason?: string;
  status?: string;
  adminResponse?: string;
  approvedBy?: string;
  rejectedBy?: string;
  createdAt?: { toDate: () => Date } | null;
  submittedAt?: { toDate: () => Date } | null;
}

export interface StaffReimbursementRecord {
  id: string;
  workerId: string;
  workerName?: string;
  workerEmail?: string;
  staffRole?: StaffShiftRole;
  type: ReimbursementType;
  stage: ReimbursementStage;
  purpose: string;
  date: string;
  routeFrom?: string;
  routeTo?: string;
  amount: number;
  quoteLink?: string | null;
  approvedAmount?: number | null;
  invoiceAmount?: number | null;
  paidAmount?: number | null;
  payoutMethod?: "payroll" | "instant_transfer";
  attachmentIds?: string[];
  attachmentKinds?: string[];
  imageHashes?: string[];
  adminNote?: string;
  overrideReason?: string;
  reviewedBy?: string;
  createdAt?: { toDate: () => Date } | null;
  updatedAt?: { toDate: () => Date } | null;
  reviewedAt?: { toDate: () => Date } | null;
}

export interface StaffWorkerProfile {
  id?: string;
  hireDate?: string | null;
  attendanceStartDate?: string | null;
  leaveLawType?: LeaveLawType;
  priorUsedLeaveDays?: number;
  carriedOverLeaveDays?: number;
  expectedSalary?: number | string | null;
}

export interface PayrollAdjustmentLike {
  id?: string;
  type?: string;
  status?: string;
  date?: string;
  amount?: number;
}

export interface PayrollCycleYmdRange {
  startYmd: string;
  endYmd: string;
}

export type StaffSelfDecisionEventType =
  | "staff_exception_approved"
  | "staff_exception_rejected"
  | "staff_exception_note"
  | "staff_reimbursement_quote_approved"
  | "staff_reimbursement_approved"
  | "staff_reimbursement_rejected";

export const STAFF_SELF_DECISION_EVENTS: ReadonlySet<string> = new Set<StaffSelfDecisionEventType>([
  "staff_exception_approved",
  "staff_exception_rejected",
  "staff_exception_note",
  "staff_reimbursement_quote_approved",
  "staff_reimbursement_approved",
  "staff_reimbursement_rejected",
]);

interface MergedPermissionRow extends PermissionLedgerEntry {
  _fromReq?: boolean;
  _reqStatus?: "pending" | "approved";
}

function buildEffectiveCycleLedger(
  ledger: PermissionLedgerEntry[],
  exceptions: StaffExceptionRecord[],
  cycleRange: PayrollCycleYmdRange,
  cfg: Policy2026Config,
  todayCairoYmd: string,
): MergedPermissionRow[] {
  const curYm = todayCairoYmd.slice(0, 7);
  const inCycle = (d: string): boolean =>
    Boolean(d) && ((d >= cycleRange.startYmd && d <= cycleRange.endYmd) || d.slice(0, 7) === curYm);

  const out: MergedPermissionRow[] = ledger
    .filter((e) => inCycle(e.date))
    .map((e) => ({ ...e, _fromReq: false }));

  for (const x of exceptions) {
    const t = String(x.type || "");
    if (t !== "advance_late" && t !== "early_permission" && !(t === "late" && x.status === "approved")) {
      continue;
    }
    const status = String(x.status || "pending");
    if (status === "rejected") continue;

    const d = String(x.exceptionDate || todayCairoYmd);
    if (!inCycle(d)) continue;

    const kind: "late" | "early_leave" = t === "early_permission" ? "early_leave" : "late";
    const actualMins = Math.max(1, Number(x.lateMinutes) || 30);
    const chargedMins = t === "late" ? 0 : chargeableMinutes(actualMins, cfg);
    const reqState: "pending" | "approved" = status === "approved" ? "approved" : "pending";

    const existingIdx = out.findIndex(
      (row) =>
        !row._fromReq &&
        row.date === d &&
        row.kind === kind &&
        row.status === "applied" &&
        (!row.covered || status === "approved"),
    );

    if (existingIdx >= 0) {
      out[existingIdx] = {
        ...out[existingIdx]!,
        actualMinutes: actualMins,
        chargedMinutes: chargedMins,
        covered: true,
        _reqStatus: reqState,
      };
    } else {
      out.push({
        id: `req_${x.id}`,
        workerId: String(x.workerId || ""),
        date: d,
        kind,
        actualMinutes: actualMins,
        chargedMinutes: chargedMins,
        covered: true,
        status: "applied",
        source: status === "approved" ? "admin" : "worker",
        _fromReq: true,
        _reqStatus: reqState,
      });
    }
  }

  return out;
}

/**
 * Computes current payroll-cycle monthly permission usage for a staff member
 * (applied + covered ledger entries PLUS pending/approved permission requests so
 * pending requests reserve quota immediately and rejected requests refund).
 */
export function computeStaffPermissionUsage(
  ledger: PermissionLedgerEntry[],
  exceptions: StaffExceptionRecord[],
  cycleRange: PayrollCycleYmdRange,
  cfg: Policy2026Config = POLICY_2026_DEFAULTS,
  todayCairoYmd = cycleRange.endYmd,
): CycleUsage {
  const effective = buildEffectiveCycleLedger(ledger, exceptions, cycleRange, cfg, todayCairoYmd);
  return usageFromLedger(effective);
}

/**
 * Computes same-day permission context (`dailyUsedMinutes`, `dailyUsedCount`,
 * `sameKindAlreadyBooked`) for a target date and permission kind.
 */
export function computeStaffDailyPermissionCtx(
  targetDate: string,
  reqType: "advance_late" | "early_permission" | string,
  ledger: PermissionLedgerEntry[],
  exceptions: StaffExceptionRecord[],
  cycleRange: PayrollCycleYmdRange,
  cfg: Policy2026Config = POLICY_2026_DEFAULTS,
  todayCairoYmd = targetDate,
): DailyPermissionContext {
  const effective = buildEffectiveCycleLedger(ledger, exceptions, cycleRange, cfg, todayCairoYmd);
  const dateStr = targetDate || todayCairoYmd;
  const entriesOnDate = effective.filter(
    (e) => e.date === dateStr && e.status === "applied" && e.covered && (e.chargedMinutes || 0) > 0,
  );
  const dailyUsedMinutes = entriesOnDate.reduce((sum, e) => sum + (e.chargedMinutes || 0), 0);
  const targetKind = reqType === "early_permission" ? "early_leave" : "late";
  const sameKindAlreadyBooked = entriesOnDate.some((e) => e.kind === targetKind);
  return {
    dailyUsedMinutes,
    dailyUsedCount: entriesOnDate.length,
    sameKindAlreadyBooked,
  };
}

/** Computes annual leave accrual when `workerProfile.hireDate` is configured. Returns `null` if no hireDate is set. */
export function computeStaffLeaveBalance(
  workerProfile: StaffWorkerProfile | null | undefined,
  exceptions: StaffExceptionRecord[],
  weekendDays: number[] = [5, 6],
  holidays: Array<string | { date: string; endDate?: string }> = [],
  cfg: Policy2026Config = POLICY_2026_DEFAULTS,
  policyEffectiveFrom?: string,
  asOfDate: Date = new Date(),
): LeaveAccrualResult | null {
  const hire = workerProfile?.hireDate?.trim();
  if (!hire) return null;

  const booked = exceptions
    .filter(
      (x) =>
        (x.type === "annual_leave" || x.type === "emergency_leave") &&
        (!x.status || x.status === "pending" || x.status === "approved"),
    )
    .map((x) => ({
      date: String(x.exceptionDate ?? ""),
      days: effectiveLeaveDaysForRequest(
        {
          exceptionDate: x.exceptionDate,
          endDate: x.endDate,
          leaveDays: x.leaveDays,
        },
        weekendDays,
        holidays,
      ),
    }))
    .filter((b) => b.days > 0);

  return computeLeaveAccrual(
    hire,
    asOfDate,
    {
      leaveLawType: workerProfile?.leaveLawType,
      usedLeave: booked,
      carriedOverApproved: Number(workerProfile?.carriedOverLeaveDays) || 0,
      priorUsedLeaveDays: Number(workerProfile?.priorUsedLeaveDays) || 0,
      priorUsedAsOf: priorUsedRecordedOn(workerProfile, {
        policy2026EffectiveFrom: policyEffectiveFrom,
      }),
    },
    cfg,
  );
}

export interface BuildStaffExceptionInput {
  workerId: string;
  workerName: string;
  workerEmail: string;
  staffRole: StaffShiftRole;
  type: StaffExceptionType;
  exceptionDate: string;
  endDate?: string | null;
  lateMinutes?: number | null;
  leaveDays?: number | null;
  requestedAmount?: number | null;
  supportingEvidence?: string | null;
  reason: string;
  todayCairoYmd: string;
  cycleRange: PayrollCycleYmdRange;
  ledger: PermissionLedgerEntry[];
  existingExceptions: StaffExceptionRecord[];
  adjustments?: PayrollAdjustmentLike[];
  workerProfile?: StaffWorkerProfile | null;
  weekendDays?: number[];
  holidays?: Array<string | { date: string; endDate?: string }>;
  cfg?: Policy2026Config;
  policyEffectiveFrom?: string;
}

export interface StaffExceptionWritePayload {
  workerId: string;
  workerName: string;
  workerEmail: string;
  staffRole: StaffShiftRole;
  type: Exclude<StaffExceptionType, "external_mission">;
  exceptionDate: string;
  endDate: string | null;
  lateMinutes: number | null;
  leaveDays: number | null;
  requestedAmount: number | null;
  supportingEvidence: string | null;
  reason: string;
  status: "pending";
}

export type BuildStaffExceptionResult =
  | { ok: true; payload: StaffExceptionWritePayload }
  | { ok: false; errorAr: string; errorEn: string };

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

export function buildStaffExceptionPayload(input: BuildStaffExceptionInput): BuildStaffExceptionResult {
  const cfg = input.cfg ?? POLICY_2026_DEFAULTS;
  const cleanEmail = input.workerEmail.trim().toLowerCase();
  const cleanName = input.workerName.trim() || cleanEmail || "Staff";
  const reason = input.reason.trim();
  const exceptionDate = String(input.exceptionDate || "").trim();

  if (!input.workerId || !cleanEmail) {
    return {
      ok: false,
      errorAr: "بيانات الحساب غير مكتملة.",
      errorEn: "Authenticated staff account details are missing.",
    };
  }
  if (input.type === "external_mission") {
    return {
      ok: false,
      errorAr: "استخدم نموذج المأمورية الخارجية لإرفاق إثبات الصورة.",
      errorEn: "Use the external mission builder with required proof.",
    };
  }
  if (!YMD_RE.test(exceptionDate)) {
    return {
      ok: false,
      errorAr: "يرجى اختيار تاريخ صحيح للطلب.",
      errorEn: "Please select a valid date.",
    };
  }
  if (!reason) {
    return {
      ok: false,
      errorAr: "يرجى كتابة سبب الطلب بوضوح لمراجعته من الـ HR.",
      errorEn: "Please add a short reason so HR can review it.",
    };
  }

  const supportingEvidence = input.supportingEvidence?.trim() || null;
  const isLeave = isLeaveExceptionType(input.type);
  const isPerm = isPermissionExceptionType(input.type);
  let effectiveMinutes: number | null =
    typeof input.lateMinutes === "number" && Number.isFinite(input.lateMinutes)
      ? Math.round(input.lateMinutes)
      : null;

  if (isPerm) {
    const usage = computeStaffPermissionUsage(
      input.ledger,
      input.existingExceptions,
      input.cycleRange,
      cfg,
      input.todayCairoYmd,
    );
    const dailyCtx = computeStaffDailyPermissionCtx(
      exceptionDate,
      input.type,
      input.ledger,
      input.existingExceptions,
      input.cycleRange,
      cfg,
      input.todayCairoYmd,
    );
    const verdict = validatePermissionRequest(effectiveMinutes ?? 0, usage, cfg, dailyCtx);
    if (!verdict.ok) {
      return {
        ok: false,
        errorAr: verdict.reasonAr || "لا يمكن تقديم طلب الإذن الشهري.",
        errorEn: "Cannot submit monthly permission request under HR-POL-2026 quota.",
      };
    }
    effectiveMinutes = verdict.chargedMinutes;
  } else if (input.type === "late") {
    if (!effectiveMinutes || effectiveMinutes < 1 || effectiveMinutes > 180) {
      return {
        ok: false,
        errorAr: "يرجى إدخال دقائق التأخير بين 1 و 180 دقيقة.",
        errorEn: "For late excuse, enter minutes between 1 and 180.",
      };
    }
  } else if (input.type === "overtime") {
    if (!effectiveMinutes || effectiveMinutes < 15 || effectiveMinutes > 360) {
      return {
        ok: false,
        errorAr: "يرجى إدخال دقائق العمل الإضافي بين 15 و 360 دقيقة.",
        errorEn: "For overtime request, enter minutes between 15 and 360.",
      };
    }
  } else {
    effectiveMinutes = null;
  }

  let requestedAmount: number | null = null;
  if (input.type === "advance_request") {
    const amt = typeof input.requestedAmount === "number" ? input.requestedAmount : Number(input.requestedAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      return {
        ok: false,
        errorAr: "يرجى إدخال قيمة صحيحة للسلفة المطلوبة.",
        errorEn: "Please enter a valid advance amount.",
      };
    }
    requestedAmount = Math.round(amt * 100) / 100;

    const monthlySalary = Number(input.workerProfile?.expectedSalary) || 0;
    if (monthlySalary > 0) {
      const curYm = input.todayCairoYmd.slice(0, 7);
      const approvedAdv = (input.adjustments ?? [])
        .filter(
          (a) =>
            a.type === "advance" &&
            a.status !== "cancelled" &&
            String(a.date || "") >= input.cycleRange.startYmd &&
            String(a.date || "") <= input.cycleRange.endYmd,
        )
        .reduce((sum, a) => sum + (Number(a.amount) || 0), 0);
      const pendingAdv = input.existingExceptions
        .filter((x) => {
          const d = String(x.exceptionDate || input.todayCairoYmd);
          return (
            x.type === "advance_request" &&
            (!x.status || x.status === "pending") &&
            ((d >= input.cycleRange.startYmd && d <= input.cycleRange.endYmd) || d.slice(0, 7) === curYm)
          );
        })
        .reduce((sum, x) => sum + (Number(x.requestedAmount) || 0), 0);

      if (approvedAdv + pendingAdv + requestedAmount > monthlySalary) {
        const rem = Math.max(0, monthlySalary - approvedAdv - pendingAdv);
        return {
          ok: false,
          errorAr: `لا يمكن إرسال طلب السلفة — يتجاوز المتبقي من الراتب (المتاح: ${rem} ج.م).`,
          errorEn: `Advance exceeds remaining salary headroom (available: ${rem} EGP).`,
        };
      }
    }
  }

  let endDate: string | null = null;
  let leaveDaysVal: number | null = null;

  if (isLeave) {
    endDate = String(input.endDate || exceptionDate).trim() || exceptionDate;
    if (!YMD_RE.test(endDate) || endDate < exceptionDate) {
      return {
        ok: false,
        errorAr: "تاريخ نهاية الإجازة لا يمكن أن يكون قبل تاريخ البداية.",
        errorEn: "End date must be on or after start date.",
      };
    }

    const wkndDays = input.weekendDays ?? [5, 6];
    const holidays = input.holidays ?? [];
    const rangeSummary = countWorkingLeaveDaysInRange(exceptionDate, endDate, wkndDays, holidays);
    if (rangeSummary.workingDays === 0) {
      return {
        ok: false,
        errorAr: "الأيام المختارة تقع بالكامل في عطلة نهاية الأسبوع الرسمية أو إجازة رسمية ولا تُحتسب من الإجازات.",
        errorEn: "Selected dates fall entirely on weekends or official holidays.",
      };
    }

    const rawLeaveDays = Number(input.leaveDays);
    leaveDaysVal =
      exceptionDate === endDate && rawLeaveDays === 0.5
        ? 0.5
        : Math.min(
            Number.isFinite(rawLeaveDays) && rawLeaveDays > 0 ? rawLeaveDays : rangeSummary.workingDays,
            rangeSummary.workingDays,
          );

    if (!Number.isFinite(leaveDaysVal) || leaveDaysVal < 0.5 || leaveDaysVal > 30) {
      return {
        ok: false,
        errorAr: "يرجى تحديد عدد أيام الإجازة بشكل صحيح (من نصف يوم إلى 30 يومًا).",
        errorEn: "Leave duration must be between 0.5 and 30 working days.",
      };
    }

    if (input.type === "annual_leave" || input.type === "emergency_leave") {
      const acc = computeStaffLeaveBalance(
        input.workerProfile,
        input.existingExceptions,
        wkndDays,
        holidays,
        cfg,
        input.policyEffectiveFrom,
      );
      if (acc) {
        const verdict = validateLeaveRequest(acc, leaveDaysVal);
        if (acc.requestableDays <= 0 || !verdict.ok) {
          return {
            ok: false,
            errorAr: `${!verdict.ok ? verdict.reasonAr : "رصيدك المتاح حالياً هو (٠ يوم)."} — يمكنك اختيار «إجازة بدون مرتب».`,
            errorEn: "Insufficient annual/emergency leave balance under HR-POL-2026.",
          };
        }
      }
    }
  }

  const dateRangeLabel =
    isLeave && endDate && endDate !== exceptionDate
      ? `من ${exceptionDate} إلى ${endDate}`
      : `ليوم ${exceptionDate}`;

  const formattedReason =
    input.type === "advance_request"
      ? `[Salary Advance ${requestedAmount} EGP]: ${reason}`
      : input.type === "advance_late"
        ? `[طلب إذن تأخير شهري ليوم ${exceptionDate} (${effectiveMinutes} دقيقة من الرصيد - بانتظار موافقة الأدمن)]: ${reason}`
        : input.type === "early_permission"
          ? `[طلب إذن انصراف مبكر شهري ليوم ${exceptionDate} (${effectiveMinutes} دقيقة من الرصيد - بانتظار موافقة الأدمن)]: ${reason}`
          : input.type === "unpaid_leave"
            ? `[إجازة بدون مرتب ${dateRangeLabel} (${leaveDaysVal || 1} يوم)]: ${reason}`
            : isLeave
              ? `[إجازة ${dateRangeLabel} (${leaveDaysVal || 1} يوم)]: ${reason}`
              : reason;

  return {
    ok: true,
    payload: {
      workerId: input.workerId,
      workerName: cleanName,
      workerEmail: cleanEmail,
      staffRole: input.staffRole,
      type: input.type,
      exceptionDate,
      endDate,
      lateMinutes: effectiveMinutes,
      leaveDays: leaveDaysVal,
      requestedAmount,
      supportingEvidence,
      reason: formattedReason,
      status: "pending",
    },
  };
}

export interface BuildStaffMissionInput {
  workerId: string;
  workerName: string;
  workerEmail: string;
  staffRole: StaffShiftRole;
  exceptionDate: string;
  missionHours: number;
  reason: string;
  proofDataUrl: string;
  proofFileName?: string;
  proofSha256?: string;
}

export interface StaffMissionWritePayload {
  workerId: string;
  workerName: string;
  workerEmail: string;
  staffRole: StaffShiftRole;
  type: "external_mission";
  exceptionDate: string;
  missionHours: number;
  lateMinutes: number;
  screenshotUrl: string;
  supportingEvidence: string;
  missionProofDataUrl: string;
  missionProofFileName: string | null;
  missionProofSha256: string | null;
  reason: string;
  status: "pending";
}

export type BuildStaffMissionResult =
  | { ok: true; payload: StaffMissionWritePayload }
  | { ok: false; errorAr: string; errorEn: string };

export function buildStaffMissionPayload(input: BuildStaffMissionInput): BuildStaffMissionResult {
  const cleanEmail = input.workerEmail.trim().toLowerCase();
  const cleanName = input.workerName.trim() || cleanEmail || "Staff";
  const reason = input.reason.trim();
  const exceptionDate = String(input.exceptionDate || "").trim();
  const hrs = Number(input.missionHours);

  if (!input.workerId || !cleanEmail) {
    return {
      ok: false,
      errorAr: "بيانات الحساب غير مكتملة.",
      errorEn: "Authenticated staff account details are missing.",
    };
  }
  if (!YMD_RE.test(exceptionDate)) {
    return {
      ok: false,
      errorAr: "يرجى اختيار تاريخ صحيح للمأمورية.",
      errorEn: "Please select a valid mission date.",
    };
  }
  if (!Number.isFinite(hrs) || hrs < 0.5 || hrs > 16) {
    return {
      ok: false,
      errorAr: "يرجى تحديد مدة المأمورية بين 0.5 ساعة و 16 ساعة.",
      errorEn: "Mission duration must be between 0.5 and 16 hours.",
    };
  }
  if (!reason) {
    return {
      ok: false,
      errorAr: "يرجى كتابة سبب ومكان المأمورية.",
      errorEn: "Please write the mission location and details.",
    };
  }
  const proof = String(input.proofDataUrl || "").trim();
  if (!proof.startsWith("data:image/") || proof.length >= 450_000) {
    return {
      ok: false,
      errorAr: "يرجى إرفاق صورة إثبات المأمورية مضغوطة (أقل من 450 كيلوبايت).",
      errorEn: "A compressed image screenshot proof (<450 KB) is required.",
    };
  }

  const roundedHours = Math.round(hrs * 10) / 10;
  return {
    ok: true,
    payload: {
      workerId: input.workerId,
      workerName: cleanName,
      workerEmail: cleanEmail,
      staffRole: input.staffRole,
      type: "external_mission",
      exceptionDate,
      missionHours: roundedHours,
      lateMinutes: Math.round(roundedHours * 60),
      screenshotUrl: proof,
      supportingEvidence: proof,
      missionProofDataUrl: proof,
      missionProofFileName: input.proofFileName?.trim() || null,
      missionProofSha256: input.proofSha256?.trim() || null,
      reason: `[مأمورية خارجية — ${roundedHours} ساعة]: ${reason}`,
      status: "pending",
    },
  };
}

export interface StaffReimbursementSubmitInput {
  type: ReimbursementType;
  purpose: string;
  date: string;
  amount: number;
  routeFrom?: string;
  routeTo?: string;
  quoteLink?: string | null;
  imageSha256?: string | null;
}

export type StaffReimbursementValidationResult =
  | { ok: true; flags: ReimbursementFlag[] }
  | { ok: false; errorAr: string; errorEn: string; flags: ReimbursementFlag[] };

export function validateStaffReimbursementSubmission(
  input: StaffReimbursementSubmitInput,
  existingOwnClaims: Pick<StaffReimbursementRecord, "id" | "imageHashes">[],
  cfg: Policy2026Config = POLICY_2026_DEFAULTS,
): StaffReimbursementValidationResult {
  if (!input.purpose?.trim()) {
    return {
      ok: false,
      errorAr: "اكتب الغرض من المصروف أو المأمورية.",
      errorEn: "Please enter the expense purpose.",
      flags: [],
    };
  }
  if (!YMD_RE.test(String(input.date || "").trim())) {
    return {
      ok: false,
      errorAr: "يرجى تحديد تاريخ صحيح.",
      errorEn: "Please select a valid date.",
      flags: [],
    };
  }

  const kind = input.type === "outdoor" ? "ride_screenshot" : "quote";
  const hasImage = Boolean(input.imageSha256?.trim());
  const knownHashes = new Set<string>();
  for (const c of existingOwnClaims) {
    for (const h of c.imageHashes ?? []) {
      if (h) knownHashes.add(h);
    }
  }

  const flags = validateReimbursement(
    {
      type: input.type,
      stage: input.type === "outdoor" ? "review" : "pre_approval",
      amount: input.amount,
      routeFrom: input.routeFrom,
      routeTo: input.routeTo,
      quoteLink: input.quoteLink,
      attachmentKinds: hasImage ? [kind] : [],
      imageHashes: hasImage && input.imageSha256 ? [input.imageSha256] : [],
    },
    { knownHashes, cfg },
  );

  const blocking = flags.filter((f) => f.severity === "error");
  if (blocking.length > 0) {
    return {
      ok: false,
      errorAr: blocking.map((f) => f.messageAr).join(" "),
      errorEn: blocking.map((f) => f.code).join(", "),
      flags,
    };
  }

  return { ok: true, flags };
}

export function isDuplicateReceiptHash(
  sha256: string,
  existingOwnClaims: Pick<StaffReimbursementRecord, "id" | "imageHashes">[],
  excludeClaimId?: string,
): boolean {
  if (!sha256) return false;
  return existingOwnClaims.some(
    (c) => c.id !== excludeClaimId && Array.isArray(c.imageHashes) && c.imageHashes.includes(sha256),
  );
}

/**
 * Returns `true` ONLY when an adminNotification represents a personal HR decision
 * targeting this exact Account Manager by email (`targetEmails` non-empty and includes
 * `currentEmail`). Ensures zero cross-AM notification leaks and blocks general HR alerts.
 */
export function isStaffSelfDecisionNotification(
  ev: {
    eventType?: string | null;
    targetEmails?: string[] | null;
  },
  currentEmail?: string | null,
): boolean {
  const clean = (currentEmail ?? "").trim().toLowerCase();
  if (!clean) return false;
  const eventType = String(ev.eventType || "");
  if (!STAFF_SELF_DECISION_EVENTS.has(eventType)) return false;
  if (!Array.isArray(ev.targetEmails) || ev.targetEmails.length === 0) return false;
  return ev.targetEmails.some((e) => typeof e === "string" && e.trim().toLowerCase() === clean);
}

/**
 * Blocks HR Admins (and Account Managers) from approving, rejecting, or modifying their own
 * HR requests or reimbursement claims. Super Admin can always review any request.
 */
export function isSelfOwnedHrRecord(
  record: { workerId?: string | null; workerEmail?: string | null } | null | undefined,
  currentUid?: string | null,
  currentEmail?: string | null,
  currentRole?: AdminRole | null,
): boolean {
  if (!record || !currentRole || currentRole === "super_admin") return false;
  if (currentUid && record.workerId && record.workerId === currentUid) return true;
  const cleanUserEmail = (currentEmail ?? "").trim().toLowerCase();
  const cleanRecEmail = (record.workerEmail ?? "").trim().toLowerCase();
  return Boolean(cleanUserEmail && cleanRecEmail && cleanUserEmail === cleanRecEmail);
}

/** Helper to format remaining monthly quota summary consistently in Arabic/English. */
export function formatRemainingQuotaSummary(
  usage: CycleUsage,
  cfg: Policy2026Config = POLICY_2026_DEFAULTS,
): { remainingCount: number; remainingMinutes: number; usedCount: number; usedMinutes: number } {
  const rem = remainingQuota(usage, cfg);
  return {
    remainingCount: rem.count,
    remainingMinutes: rem.minutes,
    usedCount: usage.count,
    usedMinutes: usage.minutes,
  };
}
