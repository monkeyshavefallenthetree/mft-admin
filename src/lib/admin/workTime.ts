import type { Timestamp } from "firebase/firestore";
import { cairoYmd, cairoYmdAtMinutes } from "./cairoTime";
import {
  computeAllowedShiftMs,
  isMissionSession,
  resolveSessionAnchors,
} from "./shiftLifecycle";

type DateLike =
  | Timestamp
  | Date
  | { toDate: () => Date }
  | { seconds: number; nanoseconds?: number }
  | string
  | number
  | null
  | undefined;

/** Firestore Timestamp or plain client read shape with `toDate`. */
export type SessionLike = {
  totalWorkTime?: number;
  bankedWorkTime?: number;
  date?: string;
  loginTime?: DateLike;
  startTime?: DateLike;
  segmentStartAt?: DateLike;
  lastLoginTime?: DateLike;
  logoutTime?: DateLike;
  endTime?: DateLike;
  lastUpdated?: DateLike;
  workerId?: string;
  workerName?: string;
  isActive?: boolean;
  isExternalMission?: boolean;
  standardHours?: number;
  overtimeMinutes?: number;
  allowedShiftMs?: number;
  autoClockedOut?: boolean;
  autoClockOutReason?: string | null;
  presenceStatus?: string;
  lastActiveCheckAt?: DateLike;
  lastActiveCheckAtMs?: number | null;
};

export interface EffectiveWorkTimeOptions {
  standardHours?: number;
  /** Admin-approved overtime minutes for this worker+day. Strictly overrides any raw session field. */
  approvedOvertimeMinutes?: number;
  /** Legacy alias for `approvedOvertimeMinutes`. */
  overtimeMinutes?: number;
}

function resolveAllowedMs(session: SessionLike, opts?: EffectiveWorkTimeOptions): number {
  const std =
    typeof opts?.standardHours === "number" && Number.isFinite(opts.standardHours) && opts.standardHours > 0
      ? opts.standardHours
      : typeof session.standardHours === "number" && Number.isFinite(session.standardHours) && session.standardHours > 0
        ? session.standardHours
        : 8;
  const ot =
    typeof opts?.approvedOvertimeMinutes === "number" && Number.isFinite(opts.approvedOvertimeMinutes)
      ? Math.max(0, opts.approvedOvertimeMinutes)
      : typeof opts?.overtimeMinutes === "number" && Number.isFinite(opts.overtimeMinutes)
        ? Math.max(0, opts.overtimeMinutes)
        : 0;

  return computeAllowedShiftMs(std, ot);
}

/**
 * Returns the accurate work duration (ms) for a session, including live elapsed time
 * for today's currently active shifts (in `Africa/Cairo`). Both active AND closed regular
 * sessions are strictly capped at `standardHours + approvedOvertimeMinutes` so unapproved
 * overtime or unclosed shifts never inflate displayed or paid hours.
 */
export function effectiveSessionWorkMs(
  session: SessionLike,
  nowMs = Date.now(),
  opts?: EffectiveWorkTimeOptions,
): number {
  const storedMs =
    typeof session.totalWorkTime === "number" && Number.isFinite(session.totalWorkTime)
      ? Math.max(0, session.totalWorkTime)
      : 0;
  const allowedMs = resolveAllowedMs(session, opts);

  if (isMissionSession(session)) {
    return storedMs;
  }

  if (!session.isActive) {
    return Math.min(storedMs, allowedMs);
  }

  const anchors = resolveSessionAnchors(session);
  const todayYmd = cairoYmd(nowMs);

  // Ghost active session with no real clock-in timestamp — never fabricate elapsed time
  if (anchors.segmentStartMs == null) {
    return Math.min(storedMs, allowedMs);
  }

  // Never runaway-count an unclosed session from a past calendar day
  if (!anchors.sessionYmd || anchors.sessionYmd !== todayYmd) {
    return Math.min(storedMs, allowedMs);
  }

  const liveMs = anchors.priorBankedMs + Math.max(0, nowMs - anchors.segmentStartMs);
  return Math.min(Math.max(storedMs, liveMs), allowedMs);
}

/** Sum effective work duration (ms) for sessions whose `date` is today (`YYYY-MM-DD` in `Africa/Cairo`). */
export function sumTodayWorkMs(
  sessions: SessionLike[],
  todayYmd: string,
  nowMs = Date.now(),
  opts?: EffectiveWorkTimeOptions,
): number {
  let total = 0;
  for (const s of sessions) {
    if (s.date === todayYmd) {
      total += effectiveSessionWorkMs(s, nowMs, opts);
    }
  }
  return total;
}

export function msToHoursLabel(ms: number): string {
  const h = Math.round((ms / (1000 * 60 * 60)) * 10) / 10;
  return `${h}h`;
}

export function sessionHours(
  session: SessionLike,
  nowMs = Date.now(),
  opts?: EffectiveWorkTimeOptions,
): number {
  return effectiveSessionWorkMs(session, nowMs, opts) / (1000 * 60 * 60);
}

function parseHmMinutes(hm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hm.trim());
  if (!m) return 10 * 60;
  const h = Math.min(23, Math.max(0, Number(m[1])));
  const min = Math.min(59, Math.max(0, Number(m[2])));
  return h * 60 + min;
}

export interface ManualSessionInput {
  workerId: string;
  workerName: string;
  workerEmail?: string;
  department?: string;
  role?: string;
  date: string; // YYYY-MM-DD
  clockInHm: string; // HH:mm (Cairo)
  clockOutHm?: string | null; // HH:mm (Cairo), null keeps active
  standardHours?: number;
  overtimeMinutes?: number;
  shiftStartTime?: string; // policy start HH:mm e.g. "10:00"
  gracePeriodMinutes?: number; // policy grace e.g. 60
  note?: string;
  adminEmail?: string;
}

/** Pure builder for admin-created / edited `workSessions` payloads (Cairo timezone accurate). */
export function buildManualWorkSessionPayload(input: ManualSessionInput): {
  sessionId: string;
  loginDate: Date;
  logoutDate: Date | null;
  totalWorkTimeMs: number;
  isLate: boolean;
  attendanceStatus: "on-time" | "late" | "very-late";
  allowedShiftMs: number;
  standardHours: number;
  overtimeMinutes: number;
} {
  const inMins = parseHmMinutes(input.clockInHm);
  const loginDate = cairoYmdAtMinutes(input.date, inMins) ?? new Date();
  let logoutDate: Date | null = null;
  let totalWorkTimeMs = 0;

  const std = input.standardHours && input.standardHours > 0 ? input.standardHours : 8;
  const ot = Math.max(0, Math.round(input.overtimeMinutes || 0));
  const allowedShiftMs = computeAllowedShiftMs(std, ot);

  if (input.clockOutHm && /^\d{1,2}:\d{2}$/.test(input.clockOutHm.trim())) {
    let outMins = parseHmMinutes(input.clockOutHm);
    if (outMins <= inMins) {
      // Crossed midnight (night shift)
      outMins += 24 * 60;
    }
    logoutDate = cairoYmdAtMinutes(input.date, outMins) ?? null;
    if (logoutDate) {
      totalWorkTimeMs = Math.min(allowedShiftMs, Math.max(0, logoutDate.getTime() - loginDate.getTime()));
    }
  }

  const startBaseMins = parseHmMinutes(input.shiftStartTime || "10:00");
  const cutoffMins = startBaseMins + (input.gracePeriodMinutes ?? 60);
  const lateBy = inMins - cutoffMins;
  const isLate = lateBy > 0;
  const attendanceStatus: "on-time" | "late" | "very-late" =
    lateBy >= 120 ? "very-late" : lateBy > 0 ? "late" : "on-time";

  return {
    sessionId: `${input.workerId}_${input.date}`,
    loginDate,
    logoutDate,
    totalWorkTimeMs,
    isLate,
    attendanceStatus,
    allowedShiftMs,
    standardHours: std,
    overtimeMinutes: ot,
  };
}
