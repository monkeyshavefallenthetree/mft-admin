import {
  addDoc,
  arrayUnion,
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  updateDoc,
  where,
  type DocumentData,
  type Firestore,
  type Unsubscribe,
} from "firebase/firestore";
import { cairoYmd, formatCairoTime, parseYmdParts } from "./cairoTime";
import { formatAdminDisplayName } from "./nav";
import type { HrSettings } from "./hrReports";
import {
  CHECKIN_TRIGGER_MS,
  computeAllowedShiftMs,
  computeShiftLimitAtMs,
  computeStaffAttendanceStatus,
  deterministicStaffSessionId,
  evaluateShiftLifecycle,
  getStaffDefaultDepartment,
  getStaffDefaultFocusTitle,
  getStaffRoleBadgeLabel,
  getStaffRoleDisplayLabel,
  resolveTodayOvertimeMinutes,
  type AutoClockOutReason,
  type StaffShiftRole,
} from "./staffShiftLifecycle";
import { notifyAdmins } from "@/lib/adminNotifications";

export interface StaffWorkSessionState {
  id: string;
  date: string;
  workerId: string;
  workerEmail: string;
  workerName: string;
  staffRole: StaffShiftRole;
  role: string;
  department: string;
  startTime: Date;
  segmentStart: Date;
  logoutTime: Date | null;
  priorMs: number;
  totalWorkTime: number;
  isActive: boolean;
  presenceStatus: "active" | "idle" | "offline";
  standardHours: number;
  overtimeMinutes: number;
  allowedShiftMs: number;
  autoClockedOut: boolean;
  autoClockOutReason: AutoClockOutReason | null;
  shiftNote: string | null;
  currentTaskTitle: string | null;
  checkInsCount: number;
  lastActiveCheckAtMs: number;
  checkInNotifiedForAtMs: number | null;
  idleNotifiedForAtMs: number | null;
  shiftWarningNotifiedForMs: number | null;
  shiftCompleteNotifiedForMs: number | null;
  autoClockOutNotifiedAtMs: number | null;
}

export type InitStaffWorkSessionResult =
  | { status: "started" | "attached"; state: StaffWorkSessionState }
  | { status: "already_completed_today"; state: StaffWorkSessionState };

export interface EndStaffWorkSessionOptions {
  nowMs?: number;
  autoClockOut?: boolean;
  reason?: AutoClockOutReason | null;
  cappedLogoutTime?: Date;
  cappedTotalWorkTimeMs?: number;
  maxTotalWorkTimeMs?: number;
  markAutoClockOutNotified?: boolean;
}

export interface EndStaffWorkSessionResult {
  didTransition: boolean;
  state: StaffWorkSessionState;
}

export interface ConfirmStaffCheckInResult {
  confirmed: boolean;
  reason?: "inactive_or_invalid" | "not_due_or_already_confirmed";
  latestCheckInMs?: number;
}

export interface ReconciledPastStaffSession {
  id: string;
  date: string;
  cappedLogoutMs: number;
  cappedTotalWorkTimeMs: number;
  didTransition: boolean;
}

function calendarDaysBetweenYmd(olderYmd: string, newerYmd: string): number {
  const a = parseYmdParts(olderYmd);
  const b = parseYmdParts(newerYmd);
  if (!a || !b) return 0;
  const aUtc = Date.UTC(a.year, a.month - 1, a.day, 12, 0, 0);
  const bUtc = Date.UTC(b.year, b.month - 1, b.day, 12, 0, 0);
  return Math.round((bUtc - aUtc) / 86_400_000);
}

function toDateSafe(val: unknown): Date | null {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
  if (
    typeof val === "object" &&
    val !== null &&
    "toDate" in val &&
    typeof (val as { toDate: unknown }).toDate === "function"
  ) {
    const d = (val as { toDate: () => Date }).toDate();
    return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
  }
  if (typeof val === "object" && val !== null && "seconds" in val) {
    const secs = Number((val as { seconds: unknown }).seconds);
    if (Number.isFinite(secs)) return new Date(secs * 1000);
  }
  if (typeof val === "string" || typeof val === "number") {
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function toFiniteMs(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) return val;
  const d = toDateSafe(val);
  return d ? d.getTime() : null;
}

function isRegularClockInDoc(id: string, data: DocumentData): boolean {
  return !id.startsWith("mission_") && data?.isExternalMission !== true;
}

function extractClosedWorkMs(data: DocumentData): number {
  const banked =
    typeof data.bankedWorkTime === "number" && Number.isFinite(data.bankedWorkTime)
      ? Math.max(0, data.bankedWorkTime)
      : 0;
  const total =
    typeof data.totalWorkTime === "number" && Number.isFinite(data.totalWorkTime)
      ? Math.max(0, data.totalWorkTime)
      : 0;
  if (total > 0) return total;
  if (banked > 0) return banked;
  const s = toDateSafe(data.startTime) ?? toDateSafe(data.loginTime);
  const e = toDateSafe(data.logoutTime) ?? toDateSafe(data.endTime);
  if (s && e && e.getTime() > s.getTime()) return e.getTime() - s.getTime();
  return 0;
}

export function hydrateStaffSessionState(
  id: string,
  data: DocumentData,
  fallback: {
    uid: string;
    email: string;
    name: string;
    staffRole: StaffShiftRole;
    standardHours?: number;
    approvedOvertimeMinutes?: number;
  },
): StaffWorkSessionState {
  const startTime =
    toDateSafe(data.startTime) ??
    toDateSafe(data.loginTime) ??
    toDateSafe(data.clockInTime) ??
    toDateSafe(data.createdAt) ??
    new Date();
  const isActive = data.isActive === true;
  const logoutTime = isActive ? null : (toDateSafe(data.logoutTime) ?? toDateSafe(data.endTime) ?? null);
  const segmentStart = isActive
    ? (toDateSafe(data.segmentStartAt) ?? startTime)
    : (logoutTime ?? startTime);
  const effStd =
    typeof data.standardHours === "number" && Number.isFinite(data.standardHours) && data.standardHours > 0
      ? data.standardHours
      : (fallback.standardHours && fallback.standardHours > 0 ? fallback.standardHours : 8);
  const approvedOt = Math.max(0, Number(fallback.approvedOvertimeMinutes ?? 0) || 0);
  const allowedShiftMs = computeAllowedShiftMs(effStd, approvedOt);
  const priorMs = isActive
    ? (typeof data.bankedWorkTime === "number" && Number.isFinite(data.bankedWorkTime)
        ? Math.max(0, data.bankedWorkTime)
        : 0)
    : extractClosedWorkMs(data);
  const totalWorkTime =
    typeof data.totalWorkTime === "number" && Number.isFinite(data.totalWorkTime)
      ? Math.max(0, data.totalWorkTime)
      : priorMs;
  const staffRole: StaffShiftRole =
    data.staffRole === "hr_admin" || data.staffRole === "ops_admin"
      ? data.staffRole
      : fallback.staffRole;
  const presenceStatus: "active" | "idle" | "offline" = !isActive
    ? "offline"
    : data.presenceStatus === "idle"
      ? "idle"
      : "active";
  const lastActiveCheckAtMs =
    toFiniteMs(data.lastActiveCheckAtMs) ??
    toFiniteMs(data.lastActiveCheckAt) ??
    segmentStart.getTime();
  const checkInsCount = Array.isArray(data.checkIns) ? data.checkIns.length : 0;

  return {
    id,
    date: typeof data.date === "string" && data.date ? data.date : cairoYmd(startTime),
    workerId: typeof data.workerId === "string" && data.workerId ? data.workerId : fallback.uid,
    workerEmail:
      typeof data.workerEmail === "string" && data.workerEmail
        ? data.workerEmail.trim().toLowerCase()
        : fallback.email.trim().toLowerCase(),
    workerName:
      typeof data.workerName === "string" && data.workerName.trim()
        ? data.workerName.trim()
        : fallback.name,
    staffRole,
    role:
      typeof data.role === "string" && data.role.trim()
        ? data.role.trim()
        : getStaffRoleDisplayLabel(staffRole),
    department:
      typeof data.department === "string" && data.department.trim()
        ? data.department.trim()
        : getStaffDefaultDepartment(),
    startTime,
    segmentStart,
    logoutTime,
    priorMs,
    totalWorkTime,
    isActive,
    presenceStatus,
    standardHours: effStd,
    overtimeMinutes: approvedOt,
    allowedShiftMs,
    autoClockedOut: Boolean(data.autoClockedOut),
    autoClockOutReason:
      data.autoClockOutReason === "shift_limit_reached" ||
      data.autoClockOutReason === "past_day_unclosed"
        ? data.autoClockOutReason
        : null,
    shiftNote:
      typeof data.shiftNote === "string" && data.shiftNote.trim()
        ? data.shiftNote.trim()
        : typeof data.currentTaskNote === "string" && data.currentTaskNote.trim()
          ? data.currentTaskNote.trim()
          : null,
    currentTaskTitle:
      typeof data.currentTaskTitle === "string" && data.currentTaskTitle.trim()
        ? data.currentTaskTitle.trim()
        : null,
    checkInsCount,
    lastActiveCheckAtMs,
    checkInNotifiedForAtMs: toFiniteMs(data.checkInNotifiedForAtMs),
    idleNotifiedForAtMs: toFiniteMs(data.idleNotifiedForAtMs),
    shiftWarningNotifiedForMs: toFiniteMs(data.shiftWarningNotifiedForMs),
    shiftCompleteNotifiedForMs: toFiniteMs(data.shiftCompleteNotifiedForMs),
    autoClockOutNotifiedAtMs: toFiniteMs(data.autoClockOutNotifiedAt),
  };
}

/**
 * Fetches server clock offset (`serverNowMs - localNowMs`) from `/api/server-time`
 * with RTT midpoint compensation so shift timers stay skew-proof.
 */
export async function fetchServerTimeOffsetMs(): Promise<number> {
  try {
    const t0 = Date.now();
    const res = await fetch("/api/server-time", { cache: "no-store" });
    const t1 = Date.now();
    if (!res.ok) return 0;
    const json = (await res.json()) as { nowMs?: number };
    if (typeof json.nowMs !== "number" || !Number.isFinite(json.nowMs)) return 0;
    const midpoint = Math.round((t0 + t1) / 2);
    return json.nowMs - midpoint;
  } catch {
    return 0;
  }
}

/**
 * Reads today's deterministic staff shift document `workSessions/{uid}_{cairoToday}`.
 */
export async function fetchStaffTodaySession(
  db: Firestore,
  params: {
    uid: string;
    email: string;
    name: string;
    staffRole: StaffShiftRole;
    todayCairoYmd: string;
    standardHours?: number;
    approvedOvertimeMinutes?: number;
  },
): Promise<StaffWorkSessionState | null> {
  const id = deterministicStaffSessionId(params.uid, params.todayCairoYmd);
  const snap = await getDoc(doc(db, "workSessions", id));
  if (!snap.exists()) return null;
  const data = snap.data();
  if (!isRegularClockInDoc(id, data)) return null;
  return hydrateStaffSessionState(id, data, params);
}

/**
 * Real-time subscription strictly scoped to the current staff member's own
 * deterministic daily doc `workSessions/{uid}_{todayCairoYmd}`.
 */
export function subscribeStaffTodaySession(
  db: Firestore,
  params: {
    uid: string;
    email: string;
    name: string;
    staffRole: StaffShiftRole;
    todayCairoYmd: string;
    standardHours?: number;
    approvedOvertimeMinutes?: number;
  },
  onChange: (session: StaffWorkSessionState | null, loaded: boolean) => void,
): Unsubscribe {
  const id = deterministicStaffSessionId(params.uid, params.todayCairoYmd);
  return onSnapshot(
    doc(db, "workSessions", id),
    (snap) => {
      if (!snap.exists()) {
        onChange(null, true);
        return;
      }
      const data = snap.data();
      if (!isRegularClockInDoc(id, data)) {
        onChange(null, true);
        return;
      }
      onChange(hydrateStaffSessionState(id, data, params), true);
    },
    (err) => {
      console.warn("[StaffSession] Today session listener error:", err);
      onChange(null, true);
    },
  );
}

/**
 * Real-time subscription strictly scoped to the current staff member's own
 * overtime requests for `todayCairoYmd`, resolving strictly admin-approved minutes.
 */
export function subscribeStaffTodayApprovedOvertime(
  db: Firestore,
  uid: string,
  todayCairoYmd: string,
  onChange: (info: { approvedMinutes: number; pendingMinutes: number }) => void,
): Unsubscribe {
  const q = query(
    collection(db, "exceptionRequests"),
    where("workerId", "==", uid),
    where("type", "==", "overtime"),
  );
  return onSnapshot(
    q,
    (snap) => {
      const rows: Array<{
        type?: string;
        status?: string;
        exceptionDate?: string;
        date?: string;
        lateMinutes?: number;
        overtimeMinutes?: number;
      }> = [];
      let pendingMinutes = 0;
      snap.forEach((d) => {
        const data = d.data();
        rows.push(data);
        const dateKey =
          typeof data.exceptionDate === "string"
            ? data.exceptionDate.slice(0, 10)
            : typeof data.date === "string"
              ? data.date.slice(0, 10)
              : "";
        if (data.status === "pending" && dateKey === todayCairoYmd) {
          const mins = Number(data.lateMinutes ?? data.overtimeMinutes ?? 0);
          if (Number.isFinite(mins) && mins > 0) pendingMinutes += mins;
        }
      });
      const approvedMinutes = resolveTodayOvertimeMinutes(todayCairoYmd, rows);
      onChange({ approvedMinutes, pendingMinutes });
    },
    () => {
      onChange({ approvedMinutes: 0, pendingMinutes: 0 });
    },
  );
}

/**
 * Atomically starts (or seamlessly attaches to) today's single Cairo-day shift for an
 * HR Admin or Account Manager on `workSessions/{uid}_{YYYY-MM-DD}`.
 *
 * Guarantees:
 * - Strictly 1 shift per Cairo calendar day: if today's doc exists with `isActive: false`,
 *   NEVER reopens and returns `{ status: "already_completed_today", state }`.
 * - NEVER writes to `workers/{uid}`.
 * - Emits ONE deduped `adminNotifications` doc (`shift_clockin_${sessionId}`) targeted to
 *   `["super_admin", "hr_admin"]`.
 */
export async function initStaffWorkSession(
  db: Firestore,
  params: {
    uid: string;
    email: string;
    displayName?: string | null;
    staffRole: StaffShiftRole;
    shiftNote?: string | null;
    serverNowMs?: number;
    hrSettings?: Partial<HrSettings> | null;
    approvedOvertimeMinutes?: number;
    sendNotification?: boolean;
  },
): Promise<InitStaffWorkSessionResult | null> {
  const nowMs =
    typeof params.serverNowMs === "number" && Number.isFinite(params.serverNowMs)
      ? params.serverNowMs
      : Date.now();
  const clickNow = new Date(nowMs);
  const today = cairoYmd(nowMs);
  const cleanEmail = params.email.trim().toLowerCase();
  const fullName = formatAdminDisplayName(cleanEmail, params.displayName);
  const roleLabel = getStaffRoleDisplayLabel(params.staffRole);
  const department = getStaffDefaultDepartment();
  const cleanNote = params.shiftNote?.trim() || null;
  const focusTitle = cleanNote || getStaffDefaultFocusTitle(params.staffRole);

  const standardHours =
    typeof params.hrSettings?.standardHours === "number" &&
    Number.isFinite(params.hrSettings.standardHours) &&
    params.hrSettings.standardHours > 0
      ? params.hrSettings.standardHours
      : 8;
  const approvedOtHint = Math.max(0, Number(params.approvedOvertimeMinutes ?? 0) || 0);

  const sessionId = deterministicStaffSessionId(params.uid, today);
  const docRef = doc(db, "workSessions", sessionId);

  try {
    const txResult = await runTransaction(db, async (tx): Promise<InitStaffWorkSessionResult> => {
      const snap = await tx.get(docRef);

      if (snap.exists()) {
        const data = snap.data();
        const hydrated = hydrateStaffSessionState(sessionId, data, {
          uid: params.uid,
          email: cleanEmail,
          name: fullName,
          staffRole: params.staffRole,
          standardHours,
          approvedOvertimeMinutes: approvedOtHint,
        });

        // STRICT ONE-SHIFT-PER-DAY GUARD: never reopen an already closed shift for today.
        if (!hydrated.isActive) {
          return { status: "already_completed_today", state: hydrated };
        }

        // Attach to already-active shift (reload / 2nd device): preserve startTime,
        // segmentStartAt, bankedWorkTime, presenceStatus, and NEVER touch protected fields.
        const liveElapsed = Math.min(
          hydrated.priorMs + Math.max(0, nowMs - hydrated.segmentStart.getTime()),
          hydrated.allowedShiftMs,
        );
        const updatePayload: Record<string, unknown> = {
          workerName: fullName,
          presenceStatus: hydrated.presenceStatus,
          totalWorkTime: liveElapsed,
          lastUpdated: serverTimestamp(),
        };
        if (!toFiniteMs(data.lastActiveCheckAtMs)) {
          updatePayload.lastActiveCheckAtMs = hydrated.lastActiveCheckAtMs;
        }
        if (cleanNote) {
          updatePayload.shiftNote = cleanNote;
          updatePayload.currentTaskTitle = cleanNote;
          updatePayload.currentTaskNote = cleanNote;
        }

        tx.update(docRef, updatePayload);
        return {
          status: "attached",
          state: {
            ...hydrated,
            totalWorkTime: liveElapsed,
            shiftNote: cleanNote ?? hydrated.shiftNote,
            currentTaskTitle: cleanNote ?? hydrated.currentTaskTitle,
          },
        };
      }

      // Brand-new shift for today: ALWAYS create with overtimeMinutes: 0 & isExternalMission: false
      const baseAllowedShiftMs = computeAllowedShiftMs(standardHours, 0);
      const shiftLimitAtMs = computeShiftLimitAtMs({
        firstClockInMs: nowMs,
        segmentStartMs: nowMs,
        priorBankedMs: 0,
        allowedMs: baseAllowedShiftMs,
        overtimeMinutes: 0,
        policySettings: params.hrSettings ?? undefined,
      });
      const attendance = computeStaffAttendanceStatus(clickNow, params.hrSettings);

      tx.set(docRef, {
        workerId: params.uid,
        workerEmail: cleanEmail,
        workerName: fullName,
        staffRole: params.staffRole,
        role: roleLabel,
        department,
        date: today,
        loginTime: clickNow,
        startTime: clickNow,
        clockInTime: clickNow,
        clockInAtMs: nowMs,
        segmentStartAt: clickNow,
        bankedWorkTime: 0,
        totalWorkTime: 0,
        isActive: true,
        isExternalMission: false,
        presenceStatus: "active",
        lastActiveCheckAt: serverTimestamp(),
        lastActiveCheckAtMs: nowMs,
        checkIns: [],
        isLate: attendance.isLate,
        attendanceStatus: attendance.attendanceStatus,
        standardHours,
        overtimeMinutes: 0,
        allowedShiftMs: baseAllowedShiftMs,
        shiftLimitAtMs,
        autoClockedOut: false,
        autoClockOutReason: null,
        shiftNote: cleanNote,
        currentTaskTitle: focusTitle,
        currentTaskNote: cleanNote,
        createdAt: serverTimestamp(),
        lastUpdated: serverTimestamp(),
      });

      return {
        status: "started",
        state: {
          id: sessionId,
          date: today,
          workerId: params.uid,
          workerEmail: cleanEmail,
          workerName: fullName,
          staffRole: params.staffRole,
          role: roleLabel,
          department,
          startTime: clickNow,
          segmentStart: clickNow,
          logoutTime: null,
          priorMs: 0,
          totalWorkTime: 0,
          isActive: true,
          presenceStatus: "active",
          standardHours,
          overtimeMinutes: approvedOtHint,
          allowedShiftMs: computeAllowedShiftMs(standardHours, approvedOtHint),
          autoClockedOut: false,
          autoClockOutReason: null,
          shiftNote: cleanNote,
          currentTaskTitle: focusTitle,
          checkInsCount: 0,
          lastActiveCheckAtMs: nowMs,
          checkInNotifiedForAtMs: null,
          idleNotifiedForAtMs: null,
          shiftWarningNotifiedForMs: null,
          shiftCompleteNotifiedForMs: null,
          autoClockOutNotifiedAtMs: null,
        },
      };
    });

    if (txResult.status === "started" && params.sendNotification !== false) {
      const timeStr = formatCairoTime(txResult.state.startTime);
      const badge = getStaffRoleBadgeLabel(params.staffRole);
      void notifyAdmins(db, {
        targetRoles: ["super_admin", "hr_admin"],
        category: "hr",
        eventType: "worker_clock_in",
        title: `🟢 Shift Started (${badge}): ${fullName}`,
        body: `${fullName} (${roleLabel}) started shift at ${timeStr} Cairo${cleanNote ? ` — Focus: ${cleanNote}` : ""}.`,
        href: "/admin/work-sessions",
        actorUid: params.uid,
        actorName: fullName,
        entityId: txResult.state.id,
        dedupeDocId: `shift_clockin_${txResult.state.id}`,
        urgent: false,
      }).catch(() => {});
    }

    return txResult;
  } catch (err) {
    console.error("[StaffSession] initStaffWorkSession failed:", err);
    return null;
  }
}

/**
 * Periodically persists live elapsed work time (capped at `maxTotalWorkTimeMs`)
 * without mutating rule-protected keys.
 */
export async function syncStaffSessionElapsed(
  db: Firestore,
  session: StaffWorkSessionState,
  opts?: { nowMs?: number; maxTotalWorkTimeMs?: number },
): Promise<void> {
  if (!session.isActive) return;
  const nowMs = opts?.nowMs ?? Date.now();
  const capMs = opts?.maxTotalWorkTimeMs ?? session.allowedShiftMs;
  const rawElapsed = session.priorMs + Math.max(0, nowMs - session.segmentStart.getTime());
  const totalWorkTime = Math.min(Math.max(0, rawElapsed), capMs);
  await updateDoc(doc(db, "workSessions", session.id), {
    totalWorkTime,
    lastUpdated: serverTimestamp(),
  }).catch(() => {});
}

/**
 * Closes any unclosed past-day `workSessions` belonging strictly to `uid`.
 * Uses a self-scoped query (`where("workerId", "==", uid)`) so it complies with
 * tightened `workSessions` read rules for both `ops_admin` and `hr_admin`.
 */
export async function reconcileStaleStaffPastSessions(
  db: Firestore,
  uid: string,
  todayCairoYmd: string,
  serverNowMs: number,
  hrSettings?: Partial<HrSettings> | null,
): Promise<ReconciledPastStaffSession[]> {
  const results: ReconciledPastStaffSession[] = [];
  if (!uid) return results;

  try {
    const [activeSnap, otSnap] = await Promise.all([
      getDocs(
        query(
          collection(db, "workSessions"),
          where("workerId", "==", uid),
          where("isActive", "==", true),
        ),
      ),
      getDocs(
        query(
          collection(db, "exceptionRequests"),
          where("workerId", "==", uid),
          where("type", "==", "overtime"),
        ),
      ).catch(() => null),
    ]);

    const approvedOtByDate = new Map<string, number>();
    if (otSnap) {
      otSnap.forEach((d) => {
        const data = d.data();
        if (data.status !== "approved") return;
        const dk =
          typeof data.exceptionDate === "string"
            ? data.exceptionDate.slice(0, 10)
            : typeof data.date === "string"
              ? data.date.slice(0, 10)
              : "";
        const mins = Number(data.lateMinutes ?? data.overtimeMinutes ?? 0);
        if (dk && Number.isFinite(mins) && mins > 0) {
          approvedOtByDate.set(dk, (approvedOtByDate.get(dk) ?? 0) + mins);
        }
      });
    }

    const stdDefault =
      typeof hrSettings?.standardHours === "number" && hrSettings.standardHours > 0
        ? hrSettings.standardHours
        : 8;

    for (const d of activeSnap.docs) {
      const data = d.data();
      if (!isRegularClockInDoc(d.id, data)) continue;
      const startDate = toDateSafe(data.startTime) ?? toDateSafe(data.loginTime);
      const dateKey =
        typeof data.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(data.date)
          ? data.date
          : startDate
            ? cairoYmd(startDate)
            : "";
      if (!dateKey || dateKey >= todayCairoYmd) continue;

      const approvedOt = approvedOtByDate.get(dateKey) ?? 0;
      const lifecycle = evaluateShiftLifecycle(
        {
          id: d.id,
          ...data,
          overtimeMinutes: approvedOt,
          allowedShiftMs: undefined,
        },
        {
          nowMs: serverNowMs,
          todayCairoYmd,
          standardHours: stdDefault,
          overtimeMinutes: approvedOt,
          policySettings: hrSettings ?? undefined,
        },
      );

      if (lifecycle.action !== "auto_clock_out") continue;
      const cappedLogoutMs = lifecycle.cappedLogoutMs ?? lifecycle.shiftLimitAtMs;
      const cappedTotalWorkTimeMs = lifecycle.cappedTotalWorkTimeMs ?? lifecycle.allowedMs;
      const logoutDate = new Date(cappedLogoutMs);

      const sessionRef = doc(db, "workSessions", d.id);
      const didTransition = await runTransaction(db, async (tx) => {
        const fresh = await tx.get(sessionRef);
        if (!fresh.exists() || fresh.data().isActive !== true) return false;
        tx.update(sessionRef, {
          isActive: false,
          logoutTime: logoutDate,
          endTime: logoutDate,
          segmentStartAt: null,
          bankedWorkTime: cappedTotalWorkTimeMs,
          totalWorkTime: cappedTotalWorkTimeMs,
          presenceStatus: "offline",
          autoClockedOut: true,
          autoClockOutReason: lifecycle.autoClockOutReason ?? "past_day_unclosed",
          autoClockedOutAt: serverTimestamp(),
          autoClockOutNotifiedAt: serverTimestamp(),
          completedAt: serverTimestamp(),
          lastUpdated: serverTimestamp(),
        });
        return true;
      }).catch(() => false);

      if (didTransition) {
        const ageDays = calendarDaysBetweenYmd(dateKey, todayCairoYmd);
        if (ageDays <= 2) {
          const wName = typeof data.workerName === "string" && data.workerName ? data.workerName : "Staff";
          const cappedHours = Math.round((cappedTotalWorkTimeMs / 3_600_000) * 10) / 10;
          const outLabel = formatCairoTime(cappedLogoutMs);
          void notifyAdmins(db, {
            targetRoles: ["super_admin", "hr_admin"],
            category: "hr",
            eventType: "worker_auto_clock_out",
            title: `⏱️ Past Shift Auto-Closed (${dateKey}): ${wName}`,
            body: `${wName}'s unclosed shift from ${dateKey} was auto-closed at ${outLabel} Cairo · ${cappedHours}h.`,
            href: `/admin/work-sessions?worker=${encodeURIComponent(uid)}`,
            actorUid: uid,
            actorName: wName,
            entityId: d.id,
            dedupeDocId: `shift_autoclose_${d.id}`,
          }).catch(() => {});
        }
        results.push({
          id: d.id,
          date: dateKey,
          cappedLogoutMs,
          cappedTotalWorkTimeMs,
          didTransition: true,
        });
      }
    }
  } catch (err) {
    console.warn("[StaffSession] reconcileStaleStaffPastSessions warning:", err);
  }

  return results;
}

/**
 * Transactionally confirms the 2-hour active-presence check-in for HR / Account Manager staff.
 * NEVER writes to `workers/{uid}` and deduplicates `adminNotifications` per cycle anchor.
 */
export async function confirmStaffPresenceCheckIn(
  db: Firestore,
  sessionId: string,
  uid: string,
  data: {
    workerName: string;
    staffRole: StaffShiftRole;
    note?: string;
    confirmedAtMs?: number;
  },
): Promise<ConfirmStaffCheckInResult> {
  const confirmedMs = data.confirmedAtMs ?? Date.now();
  const now = new Date(confirmedMs);
  const cleanNote = data.note?.trim() || null;
  const focusLabel = cleanNote || getStaffDefaultFocusTitle(data.staffRole);
  const checkInRecord = {
    timestamp: now.toISOString(),
    taskId: null,
    taskTitle: focusLabel,
    note: cleanNote,
    workerName: data.workerName,
  };

  const sessionRef = doc(db, "workSessions", sessionId);
  const txRes = await runTransaction(
    db,
    async (
      tx,
    ): Promise<
      | { confirmed: true; dedupeDocId: string; latestCheckInMs: number }
      | {
          confirmed: false;
          reason: "inactive_or_invalid" | "not_due_or_already_confirmed";
          latestCheckInMs?: number;
        }
    > => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists()) {
        return { confirmed: false, reason: "inactive_or_invalid" };
      }
      const snapData = snap.data();
      const startDate = toDateSafe(snapData.startTime) ?? toDateSafe(snapData.loginTime);
      if (snapData.isActive !== true || !isRegularClockInDoc(sessionId, snapData) || !startDate) {
        return { confirmed: false, reason: "inactive_or_invalid" };
      }
      const segStart = toDateSafe(snapData.segmentStartAt) ?? startDate;
      const prevAnchorMs =
        toFiniteMs(snapData.lastActiveCheckAtMs) ??
        toFiniteMs(snapData.lastActiveCheckAt) ??
        segStart.getTime();

      if (snapData.presenceStatus !== "idle" && confirmedMs - prevAnchorMs < CHECKIN_TRIGGER_MS) {
        return {
          confirmed: false,
          reason: "not_due_or_already_confirmed",
          latestCheckInMs: prevAnchorMs,
        };
      }

      const updatePayload: Record<string, unknown> = {
        presenceStatus: "active",
        lastActiveCheckAt: serverTimestamp(),
        lastActiveCheckAtMs: confirmedMs,
        missedCheckInAt: null,
        checkIns: arrayUnion(checkInRecord),
        lastUpdated: serverTimestamp(),
      };
      if (cleanNote) {
        updatePayload.shiftNote = cleanNote;
        updatePayload.currentTaskTitle = cleanNote;
        updatePayload.currentTaskNote = cleanNote;
      }

      tx.update(sessionRef, updatePayload);
      return {
        confirmed: true,
        dedupeDocId: `shift_checkin_${sessionId}_${prevAnchorMs}`,
        latestCheckInMs: confirmedMs,
      };
    },
  );

  if (!txRes.confirmed) {
    return {
      confirmed: false,
      reason: txRes.reason,
      latestCheckInMs: txRes.latestCheckInMs,
    };
  }

  const badge = getStaffRoleBadgeLabel(data.staffRole);
  void notifyAdmins(db, {
    targetRoles: ["super_admin", "hr_admin"],
    category: "hr",
    eventType: "worker_presence_checkin",
    title: `✅ 2h Check-In Confirmed (${badge}): ${data.workerName}`,
    body: `${data.workerName} confirmed active presence${cleanNote ? ` — "${cleanNote}"` : ""}.`,
    href: "/admin/work-sessions",
    actorUid: uid,
    actorName: data.workerName,
    entityId: sessionId,
    dedupeDocId: txRes.dedupeDocId,
  }).catch(() => {});

  return { confirmed: true, latestCheckInMs: txRes.latestCheckInMs };
}

/**
 * Transactionally marks an active staff session as `idle` if the 10-minute check-in window expired.
 * NEVER writes to `workers/{uid}`.
 */
export async function markStaffSessionIdle(
  db: Firestore,
  sessionId: string,
  uid: string,
  workerName: string,
  staffRole: StaffShiftRole,
  lastCheckInMs?: number,
): Promise<boolean> {
  const sessionRef = doc(db, "workSessions", sessionId);
  const didTransition = await runTransaction(db, async (tx) => {
    const snap = await tx.get(sessionRef);
    if (!snap.exists()) return false;
    const data = snap.data();
    if (
      data.isActive !== true ||
      !isRegularClockInDoc(sessionId, data) ||
      !(toDateSafe(data.startTime) ?? toDateSafe(data.loginTime))
    ) {
      return false;
    }
    if (data.presenceStatus === "idle") return false;
    if (
      typeof lastCheckInMs === "number" &&
      toFiniteMs(data.idleNotifiedForAtMs) === lastCheckInMs
    ) {
      return false;
    }
    tx.update(sessionRef, {
      presenceStatus: "idle",
      missedCheckInAt: serverTimestamp(),
      ...(typeof lastCheckInMs === "number" ? { idleNotifiedForAtMs: lastCheckInMs } : {}),
      lastUpdated: serverTimestamp(),
    });
    return true;
  }).catch(() => false);

  if (!didTransition) return false;

  const markerMs = typeof lastCheckInMs === "number" ? lastCheckInMs : Date.now();
  const badge = getStaffRoleBadgeLabel(staffRole);
  void notifyAdmins(db, {
    targetRoles: ["super_admin", "hr_admin"],
    category: "hr",
    eventType: "missed_checkin",
    title: `⚠️ Missed 2h Check-In (${badge}): ${workerName}`,
    body: `${workerName} did not confirm the 2-hour check-in within the 10-minute window and is marked Idle.`,
    href: "/admin/work-sessions?status=idle",
    actorUid: uid,
    actorName: workerName,
    entityId: sessionId,
    dedupeDocId: `shift_missed_checkin_${sessionId}_${markerMs}`,
    urgent: true,
  }).catch(() => {});

  return true;
}

/**
 * Transactionally ends today's active staff shift (`isActive: true -> false`).
 * Enforces capped duration and emits ONE deduped notification to `["super_admin", "hr_admin"]`.
 * NEVER writes to `workers/{uid}` and NEVER touches rule-protected keys.
 */
export async function endStaffWorkSession(
  db: Firestore,
  session: StaffWorkSessionState,
  opts?: EndStaffWorkSessionOptions,
): Promise<EndStaffWorkSessionResult> {
  const nowMs = opts?.nowMs ?? Date.now();
  const logoutTime = opts?.cappedLogoutTime ?? new Date(nowMs);
  const sessionRef = doc(db, "workSessions", session.id);

  const txOutcome = await Promise.race([
    runTransaction(db, async (tx): Promise<EndStaffWorkSessionResult> => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists()) {
        return {
          didTransition: false,
          state: { ...session, isActive: false, presenceStatus: "offline", logoutTime },
        };
      }
      const data = snap.data();
      if (data.isActive !== true) {
        return {
          didTransition: false,
          state: hydrateStaffSessionState(session.id, data, {
            uid: session.workerId,
            email: session.workerEmail,
            name: session.workerName,
            staffRole: session.staffRole,
            standardHours: session.standardHours,
            approvedOvertimeMinutes: session.overtimeMinutes,
          }),
        };
      }

      const freshSegStart = toDateSafe(data.segmentStartAt) ?? session.segmentStart;
      const freshPriorMs =
        typeof data.bankedWorkTime === "number" && Number.isFinite(data.bankedWorkTime)
          ? Math.max(0, data.bankedWorkTime)
          : session.priorMs;
      const rawTotal = freshPriorMs + Math.max(0, logoutTime.getTime() - freshSegStart.getTime());
      const capMs = opts?.maxTotalWorkTimeMs ?? session.allowedShiftMs;
      const totalWorkTime =
        typeof opts?.cappedTotalWorkTimeMs === "number" && Number.isFinite(opts.cappedTotalWorkTimeMs)
          ? Math.max(0, opts.cappedTotalWorkTimeMs)
          : Math.min(rawTotal, capMs);

      const updatePayload: Record<string, unknown> = {
        logoutTime,
        endTime: logoutTime,
        isActive: false,
        presenceStatus: "offline",
        bankedWorkTime: totalWorkTime,
        totalWorkTime,
        segmentStartAt: null,
        completedAt: serverTimestamp(),
        lastUpdated: serverTimestamp(),
      };

      if (opts?.autoClockOut) {
        updatePayload.autoClockedOut = true;
        updatePayload.autoClockOutReason = opts.reason ?? "shift_limit_reached";
        updatePayload.autoClockedOutAt = serverTimestamp();
        if (opts.markAutoClockOutNotified) {
          updatePayload.autoClockOutNotifiedAt = serverTimestamp();
        }
      }

      tx.update(sessionRef, updatePayload);

      return {
        didTransition: true,
        state: {
          ...session,
          priorMs: totalWorkTime,
          totalWorkTime,
          segmentStart: logoutTime,
          logoutTime,
          isActive: false,
          presenceStatus: "offline",
          autoClockedOut: Boolean(opts?.autoClockOut),
          autoClockOutReason: opts?.autoClockOut
            ? (opts.reason ?? "shift_limit_reached")
            : session.autoClockOutReason,
          autoClockOutNotifiedAtMs: opts?.markAutoClockOutNotified
            ? nowMs
            : session.autoClockOutNotifiedAtMs,
        },
      };
    }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Shift clock-out timed out")), 15_000),
    ),
  ]);

  if (txOutcome.didTransition) {
    const badge = getStaffRoleBadgeLabel(session.staffRole);
    const totalMins = Math.round(txOutcome.state.priorMs / 60_000);
    const hrs = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    const outTimeStr = formatCairoTime(logoutTime);

    if (opts?.autoClockOut) {
      void notifyAdmins(db, {
        targetRoles: ["super_admin", "hr_admin"],
        category: "hr",
        eventType: "worker_auto_clock_out",
        title: `⏱️ Auto Clock-Out (${badge}): ${session.workerName}`,
        body: `${session.workerName} reached shift limit and was auto-clocked-out at ${outTimeStr} Cairo — ${hrs}h ${mins}m logged.`,
        href: "/admin/work-sessions",
        actorUid: session.workerId,
        actorName: session.workerName,
        entityId: session.id,
        dedupeDocId: `shift_autoclose_${session.id}`,
      }).catch(() => {});
    } else {
      void notifyAdmins(db, {
        targetRoles: ["super_admin", "hr_admin"],
        category: "hr",
        eventType: "worker_clock_out",
        title: `🔴 Shift Ended (${badge}): ${session.workerName}`,
        body: `${session.workerName} ended shift at ${outTimeStr} Cairo — Total today: ${hrs}h ${mins}m.`,
        href: "/admin/work-sessions",
        actorUid: session.workerId,
        actorName: session.workerName,
        entityId: session.id,
        dedupeDocId: `shift_clockout_${session.id}`,
      }).catch(() => {});
    }
  }

  return txOutcome;
}

/**
 * Submits a pending overtime exception request to `exceptionRequests` for
 * Super Admin (or HR Admin for Account Managers) approval.
 */
export async function submitStaffOvertimeRequest(
  db: Firestore,
  params: {
    uid: string;
    email: string;
    name: string;
    staffRole: StaffShiftRole;
    date: string;
    minutes: number;
    reason: string;
  },
): Promise<string> {
  const cleanMinutes = Math.max(15, Math.min(480, Math.round(params.minutes)));
  const cleanReason = params.reason.trim();
  const ref = await addDoc(collection(db, "exceptionRequests"), {
    workerId: params.uid,
    workerEmail: params.email.trim().toLowerCase(),
    workerName: params.name,
    staffRole: params.staffRole,
    type: "overtime",
    exceptionDate: params.date,
    date: params.date,
    lateMinutes: cleanMinutes,
    overtimeMinutes: cleanMinutes,
    reason: cleanReason,
    status: "pending",
    createdAt: serverTimestamp(),
    submittedAt: serverTimestamp(),
  });

  const badge = getStaffRoleBadgeLabel(params.staffRole);
  // HR Admin cannot self-approve their own overtime request — route strictly to Super Admin!
  const targetRoles: Array<"super_admin" | "hr_admin"> =
    params.staffRole === "hr_admin" ? ["super_admin"] : ["super_admin", "hr_admin"];

  void notifyAdmins(db, {
    targetRoles,
    category: "hr",
    eventType: "exception_submitted",
    title: `⏱️ Overtime Request (${badge}): ${params.name}`,
    body: `${params.name} requested +${cleanMinutes} min overtime for ${params.date}: ${cleanReason}`,
    href: "/admin/exceptions?status=pending&type=overtime",
    actorUid: params.uid,
    actorName: params.name,
    entityId: ref.id,
    urgent: true,
  }).catch(() => {});

  return ref.id;
}
