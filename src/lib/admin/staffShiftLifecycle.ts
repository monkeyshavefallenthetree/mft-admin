/**
 * Pure, timezone-safe (`Africa/Cairo`) shift lifecycle & identity helpers for
 * HR Admin (`hr_admin`) and Account Manager (`ops_admin`) staff shifts.
 *
 * Re-exports the canonical worker-parity shift lifecycle engine (`shiftLifecycle.ts`)
 * so HR & Account Managers obey the EXACT same shift invariants as workers:
 * - Strictly 1 regular shift per Cairo calendar day (`workSessions/{uid}_{YYYY-MM-DD}`)
 * - 8h base shift (`settings/hr.standardHours`, fallback `8`) + strictly admin-approved overtime
 * - 2-hour active-presence check-in cycle (`1h50m` trigger, `10m` grace window, suppressed
 *   during last 15m warning / shift complete / auto-clock-out)
 * - 2-minute auto-clock-out grace with exact capped logout timestamp & duration
 */

import { cairoMinutesOfDay, cairoYmd } from "./cairoTime";
import { ADMIN_ACCOUNTS } from "./nav";
import {
  CHECKIN_CYCLE_MS,
  CHECKIN_GRACE_MS,
  CHECKIN_TRIGGER_MS,
  DEFAULT_AUTO_CLOCK_OUT_GRACE_MS,
  SHIFT_WARNING_BEFORE_MS,
  computeAllowedShiftMs,
  computeShiftLimitAtMs,
  evaluateShiftLifecycle,
  isMissionSession,
  resolveSessionAnchors,
  resolveTodayOvertimeMinutes,
  toMillisSafe,
} from "./shiftLifecycle";
import type {
  AutoClockOutReason,
  EvaluateShiftOptions,
  OvertimeExceptionLike,
  ShiftLifecycleAction,
  ShiftLifecycleResult,
  ShiftSessionInput,
} from "./shiftLifecycle";
import type { HrSettings } from "./hrReports";
import { isLateTodayHtml } from "./hrReports";
import { sessionHours, type SessionLike } from "./workTime";

export {
  CHECKIN_CYCLE_MS,
  CHECKIN_GRACE_MS,
  CHECKIN_TRIGGER_MS,
  DEFAULT_AUTO_CLOCK_OUT_GRACE_MS,
  SHIFT_WARNING_BEFORE_MS,
  computeAllowedShiftMs,
  computeShiftLimitAtMs,
  evaluateShiftLifecycle,
  isMissionSession,
  resolveSessionAnchors,
  resolveTodayOvertimeMinutes,
  toMillisSafe,
};

export type {
  AutoClockOutReason,
  EvaluateShiftOptions,
  OvertimeExceptionLike,
  ShiftLifecycleAction,
  ShiftLifecycleResult,
  ShiftSessionInput,
};

export type StaffShiftRole = "hr_admin" | "ops_admin";

export function isStaffShiftRole(value: unknown): value is StaffShiftRole {
  return value === "hr_admin" || value === "ops_admin";
}

export function getStaffRoleDisplayLabel(staffRole: StaffShiftRole): string {
  return staffRole === "hr_admin" ? "HR Manager" : "Account Manager";
}

export function getStaffRoleBadgeLabel(staffRole: StaffShiftRole): string {
  return staffRole === "hr_admin" ? "HR" : "Account Manager";
}

export function getStaffDefaultDepartment(): string {
  return "management";
}

export function getStaffDefaultFocusTitle(staffRole: StaffShiftRole): string {
  return staffRole === "hr_admin"
    ? "HR Operations & People Management"
    : "Account Management & Client Operations";
}

export function staffShiftBrowseStorageKey(uid: string, todayCairoYmd: string): string {
  return `staffShiftMode:${uid}:${todayCairoYmd}`;
}

function parseExtraEmails(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Returns the authorized staff email allowlist for a specific `StaffShiftRole`,
 * combining static `ADMIN_ACCOUNTS` with optional server env overrides
 * (`ADMIN_HR_EMAILS`, `ADMIN_OPS_EMAILS`) — matching `adminAiAuth.ts` and `firestore.rules`.
 */
export function getAuthorizedStaffEmailsForRole(
  role: StaffShiftRole,
  env?: Record<string, string | undefined>,
): Set<string> {
  const sourceEnv = env ?? (typeof process !== "undefined" ? process.env : undefined);
  const set = new Set<string>();
  for (const [email, mappedRole] of Object.entries(ADMIN_ACCOUNTS)) {
    if (mappedRole === role) set.add(email.trim().toLowerCase());
  }
  const envKey = role === "hr_admin" ? "ADMIN_HR_EMAILS" : "ADMIN_OPS_EMAILS";
  for (const email of parseExtraEmails(sourceEnv?.[envKey])) {
    set.add(email);
  }
  return set;
}

/**
 * Verifies that a `workSessions` document belongs to a genuine authorized
 * HR Admin or Account Manager (`staffRole` AND `workerEmail` both match the
 * role's strict allowlist). Prevents regular/unapproved/removed accounts
 * (e.g. `mayamahmoud@mft.com`) from bypassing ghost-session cleanup by forging `staffRole`.
 */
export function isVerifiedAdminStaffSession(
  session: { staffRole?: unknown; workerEmail?: unknown } | null | undefined,
  env?: Record<string, string | undefined>,
): boolean {
  if (!session || !isStaffShiftRole(session.staffRole)) return false;
  const email = typeof session.workerEmail === "string" ? session.workerEmail.trim().toLowerCase() : "";
  if (!email) return false;
  return getAuthorizedStaffEmailsForRole(session.staffRole, env).has(email);
}

function parseHmMinutes(hm: string | undefined, fallback: number): number {
  if (!hm) return fallback;
  const [hStr, mStr] = String(hm).split(":");
  const h = parseInt(hStr || "", 10);
  const m = parseInt(mStr || "0", 10);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return fallback;
  return h * 60 + m;
}

/**
 * Computes attendance lateness status in `Africa/Cairo` using the exact same
 * threshold logic as `mft-monkeys-main/src/lib/worker/session.ts`.
 */
export function computeStaffAttendanceStatus(
  clockInDate: Date,
  hrSettings?: Partial<HrSettings> | null,
): { isLate: boolean; attendanceStatus: "on-time" | "late" | "very-late" } {
  const shiftStartMin = parseHmMinutes(hrSettings?.shiftStartTime, 10 * 60);
  const grace =
    typeof hrSettings?.gracePeriodMinutes === "number" && Number.isFinite(hrSettings.gracePeriodMinutes)
      ? hrSettings.gracePeriodMinutes
      : 60;
  const second =
    typeof hrSettings?.secondThresholdMinutes === "number" &&
    Number.isFinite(hrSettings.secondThresholdMinutes)
      ? hrSettings.secondThresholdMinutes
      : 120;
  const clockMin = cairoMinutesOfDay(clockInDate);
  const lateCutoff = shiftStartMin + grace;
  const veryLateCutoff = shiftStartMin + Math.max(second, grace);
  if (clockMin <= lateCutoff) {
    return { isLate: false, attendanceStatus: "on-time" };
  }
  if (clockMin <= veryLateCutoff) {
    return { isLate: true, attendanceStatus: "late" };
  }
  return { isLate: true, attendanceStatus: "very-late" };
}

/**
 * Partitions today's `workSessions` into:
 * - `workerSessions`: strictly sessions belonging to approved `workers/{uid}` docs
 *   (excluding staff-tagged sessions so HR/AM shifts NEVER inflate worker attendance > 100%
 *   or distort worker payroll hours)
 * - `staffSessions`: sessions with `staffRole === "hr_admin" | "ops_admin"`
 */
export function partitionTodaySessionsForHr<
  T extends { workerId?: string; staffRole?: unknown },
>(
  todaysSessions: T[],
  approvedWorkerIds: ReadonlySet<string>,
): { workerSessions: T[]; staffSessions: T[] } {
  const workerSessions: T[] = [];
  const staffSessions: T[] = [];
  for (const s of todaysSessions) {
    if (isStaffShiftRole(s.staffRole)) {
      staffSessions.push(s);
    } else if (s.workerId && approvedWorkerIds.has(s.workerId)) {
      workerSessions.push(s);
    }
  }
  return { workerSessions, staffSessions };
}

export interface ScopedTodayHrKpis {
  presentWorkerIds: Set<string>;
  activeShiftWorkerIds: Set<string>;
  lateWorkerIds: Set<string>;
  overtimeWorkerIds: Set<string>;
  presentToday: number;
  absentToday: number;
  lateToday: number;
  overtimeToday: number;
  attendanceRate: number;
  payrollHoursToday: number;
}

/**
 * Pure computation of Today's HR Worker KPIs strictly scoped to `approvedWorkerIds`.
 * Guarantees `presentToday <= approvedWorkerIds.size` and `attendanceRate <= 100`
 * even when HR Admin and Account Managers are actively clocked in alongside workers.
 */
export function computeScopedTodayHrKpis<
  T extends SessionLike & { workerId?: string; staffRole?: unknown },
>(params: {
  todaysSessions: T[];
  approvedWorkerIds: ReadonlySet<string>;
  settings: HrSettings;
  liveNowMs: number;
  approvedTodayOtByWorker: ReadonlyMap<string, number>;
}): ScopedTodayHrKpis {
  const { workerSessions } = partitionTodaySessionsForHr(
    params.todaysSessions,
    params.approvedWorkerIds,
  );
  const std = params.settings.standardHours || 8;

  const presentWorkerIds = new Set<string>();
  const activeShiftWorkerIds = new Set<string>();
  const earliestByWorker = new Map<string, { ms: number; session: T }>();
  const hoursByWorker = new Map<string, number>();

  for (const s of workerSessions) {
    if (!s.workerId) continue;
    presentWorkerIds.add(s.workerId);

    const startMs = toMillisSafe(s.startTime) ?? toMillisSafe(s.loginTime);
    if (s.isActive && !s.isExternalMission && startMs != null) {
      activeShiftWorkerIds.add(s.workerId);
    }

    if (!s.isExternalMission && startMs != null) {
      const cur = earliestByWorker.get(s.workerId);
      if (!cur || startMs < cur.ms) {
        earliestByWorker.set(s.workerId, { ms: startMs, session: s });
      }
    }

    if (!s.isExternalMission) {
      const approvedOtMins = params.approvedTodayOtByWorker.get(s.workerId) ?? 0;
      hoursByWorker.set(
        s.workerId,
        (hoursByWorker.get(s.workerId) ?? 0) +
          sessionHours(s, params.liveNowMs, {
            standardHours: std,
            approvedOvertimeMinutes: approvedOtMins,
          }),
      );
    }
  }

  const lateWorkerIds = new Set<string>();
  for (const [wId, entry] of earliestByWorker.entries()) {
    if (isLateTodayHtml(entry.session, params.settings)) {
      lateWorkerIds.add(wId);
    }
  }

  const overtimeWorkerIds = new Set<string>();
  for (const [wId, hrs] of hoursByWorker.entries()) {
    if ((params.approvedTodayOtByWorker.get(wId) ?? 0) > 0 && hrs > std) {
      overtimeWorkerIds.add(wId);
    }
  }

  const expectedWorkers = params.approvedWorkerIds.size;
  const presentToday = presentWorkerIds.size;
  const absentToday = Math.max(0, expectedWorkers - presentToday);
  const attendanceRate =
    expectedWorkers > 0 ? Math.min(100, Math.round((presentToday / expectedWorkers) * 100)) : 0;

  const payrollHoursToday = workerSessions.reduce(
    (sum, s) =>
      sum +
      sessionHours(s, params.liveNowMs, {
        standardHours: std,
        approvedOvertimeMinutes: s.workerId
          ? (params.approvedTodayOtByWorker.get(s.workerId) ?? 0)
          : 0,
      }),
    0,
  );

  return {
    presentWorkerIds,
    activeShiftWorkerIds,
    lateWorkerIds,
    overtimeWorkerIds,
    presentToday,
    absentToday,
    lateToday: lateWorkerIds.size,
    overtimeToday: overtimeWorkerIds.size,
    attendanceRate,
    payrollHoursToday: Math.round(payrollHoursToday * 10) / 10,
  };
}

/** Formats elapsed milliseconds as `HH:MM:SS` (`tabular-nums` ready). */
export function formatShiftClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** Formats remaining/completed milliseconds as `Xh Ym`. */
export function formatHoursMinutes(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${h}h ${m}m`;
}

/** Formats a countdown in `MM:SS`. */
export function formatCountdownMmSs(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** Deterministic daily session ID for `workSessions/{uid}_{YYYY-MM-DD}`. */
export function deterministicStaffSessionId(uid: string, dateOrMs: Date | number | string = Date.now()): string {
  const ymd = typeof dateOrMs === "string" ? dateOrMs.slice(0, 10) : cairoYmd(dateOrMs);
  return `${uid}_${ymd}`;
}
