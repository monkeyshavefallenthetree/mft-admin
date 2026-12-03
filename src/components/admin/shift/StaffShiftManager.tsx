"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { db } from "@/lib/firebase";
import { cairoYmd, formatCairoTime } from "@/lib/admin/cairoTime";
import { DEFAULT_HR_SETTINGS, type HrSettings } from "@/lib/admin/hrReports";
import { subscribeHrSettings } from "@/lib/admin/hrSettings";
import { formatAdminDisplayName } from "@/lib/admin/nav";
import { confirmDialog, toast } from "@/lib/admin/feedback";
import { playAdminSound } from "@/lib/admin/sound";
import {
  DEFAULT_AUTO_CLOCK_OUT_GRACE_MS,
  computeAllowedShiftMs,
  evaluateShiftLifecycle,
  formatCountdownMmSs,
  formatHoursMinutes,
  formatShiftClock,
  getStaffRoleBadgeLabel,
  staffShiftBrowseStorageKey,
  type StaffShiftRole,
} from "@/lib/admin/staffShiftLifecycle";
import {
  confirmStaffPresenceCheckIn,
  endStaffWorkSession,
  fetchServerTimeOffsetMs,
  initStaffWorkSession,
  markStaffSessionIdle,
  reconcileStaleStaffPastSessions,
  submitStaffOvertimeRequest,
  subscribeStaffTodayApprovedOvertime,
  subscribeStaffTodaySession,
  syncStaffSessionElapsed,
  type StaffWorkSessionState,
} from "@/lib/admin/staffSession";
import StaffShiftChoiceModal from "./StaffShiftChoiceModal";
import StaffCheckInModal from "./StaffCheckInModal";
import StaffShiftCompleteModal from "./StaffShiftCompleteModal";

interface StaffShiftManagerProps {
  uid: string;
  email: string;
  displayName: string | null;
  staffRole: StaffShiftRole;
}

export default function StaffShiftManager({
  uid,
  email,
  displayName,
  staffRole,
}: StaffShiftManagerProps) {
  const cleanEmail = email.trim().toLowerCase();
  const staffName = formatAdminDisplayName(cleanEmail, displayName);
  const roleBadge = getStaffRoleBadgeLabel(staffRole);

  // Server-aligned wall clock (1s tick)
  const serverOffsetRef = useRef(0);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [serverTimeSynced, setServerTimeSynced] = useState(false);
  const todayCairoYmd = cairoYmd(nowMs);

  // Live HR settings & today's staff shift + approved overtime
  const [hrSettings, setHrSettings] = useState<HrSettings>(DEFAULT_HR_SETTINGS);
  const [hrSettingsLoaded, setHrSettingsLoaded] = useState(false);
  const [session, setSession] = useState<StaffWorkSessionState | null>(null);
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const [otState, setOtState] = useState<{ approvedMinutes: number; pendingMinutes: number }>({
    approvedMinutes: 0,
    pendingMinutes: 0,
  });

  // UI state (modals & summary popover)
  const [browseDismissedKey, setBrowseDismissedKey] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    try {
      const k = staffShiftBrowseStorageKey(uid, cairoYmd(Date.now()));
      return window.sessionStorage.getItem(k) === "view-only" ? k : null;
    } catch {
      return null;
    }
  });
  const [manualChoiceOpen, setManualChoiceOpen] = useState(false);
  const [manualCheckInOpen, setManualCheckInOpen] = useState(false);
  const [minimizedCheckInAnchorMs, setMinimizedCheckInAnchorMs] = useState<number | null>(null);
  const [manualOtModalOpen, setManualOtModalOpen] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);

  // Action busy flags
  const [startingShift, setStartingShift] = useState(false);
  const [checkingIn, setCheckingIn] = useState(false);
  const [endingShift, setEndingShift] = useState(false);
  const [submittingOt, setSubmittingOt] = useState(false);

  // Dedup refs for one-shot side effects (chimes, toasts, idle transition, auto-clock-out, past-day cleanup)
  const popoverRef = useRef<HTMLDivElement>(null);
  const reconciledDayRef = useRef<string | null>(null);
  const warnedShiftAllowedRef = useRef<number | null>(null);
  const chimedCheckInAnchorRef = useRef<number | null>(null);
  const chimedCompleteAllowedRef = useRef<number | null>(null);
  const idleSubmittedAnchorRef = useRef<number | null>(null);
  const autoClockOutTriggeredIdRef = useRef<string | null>(null);

  // Close summary popover on outside click / Escape
  useEffect(() => {
    if (!popoverOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPopoverOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [popoverOpen]);

  // Sync authoritative server clock offset on mount and every 10 minutes
  useEffect(() => {
    let cancelled = false;
    const syncOffset = async () => {
      try {
        const offset = await fetchServerTimeOffsetMs();
        if (!cancelled) {
          serverOffsetRef.current = offset;
          setNowMs(Date.now() + offset);
        }
      } finally {
        if (!cancelled) setServerTimeSynced(true);
      }
    };
    void syncOffset();
    const resyncId = window.setInterval(() => void syncOffset(), 10 * 60_000);
    const tickId = window.setInterval(() => {
      setNowMs(Date.now() + serverOffsetRef.current);
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(resyncId);
      window.clearInterval(tickId);
    };
  }, []);

  // Subscribe HR settings
  useEffect(() => {
    return subscribeHrSettings((next) => {
      setHrSettings(next);
      setHrSettingsLoaded(true);
    });
  }, []);

  const standardHours =
    typeof hrSettings.standardHours === "number" && hrSettings.standardHours > 0
      ? hrSettings.standardHours
      : 8;

  // Subscribe strictly to current staff user's own deterministic daily session
  useEffect(() => {
    return subscribeStaffTodaySession(
      db,
      {
        uid,
        email: cleanEmail,
        name: staffName,
        staffRole,
        todayCairoYmd,
        standardHours,
        approvedOvertimeMinutes: otState.approvedMinutes,
      },
      (nextSession, loaded) => {
        setSession(nextSession);
        setSessionLoaded(loaded);
      },
    );
  }, [uid, cleanEmail, staffName, staffRole, todayCairoYmd, standardHours, otState.approvedMinutes]);

  // Subscribe strictly to current staff user's own overtime requests for today
  useEffect(() => {
    return subscribeStaffTodayApprovedOvertime(db, uid, todayCairoYmd, setOtState);
  }, [uid, todayCairoYmd]);

  // Reconcile any unclosed past-day shifts belonging to this staff member once per Cairo day,
  // waiting until both HR settings and server clock offset have settled.
  useEffect(() => {
    if (!hrSettingsLoaded || !serverTimeSynced) return;
    const key = `${uid}:${todayCairoYmd}`;
    if (reconciledDayRef.current === key) return;
    reconciledDayRef.current = key;
    void reconcileStaleStaffPastSessions(
      db,
      uid,
      todayCairoYmd,
      Date.now() + serverOffsetRef.current,
      hrSettings,
    );
  }, [uid, todayCairoYmd, hrSettings, hrSettingsLoaded, serverTimeSynced]);

  // Evaluate worker-parity shift lifecycle for active session
  const lifecycle = useMemo(() => {
    if (!session || !session.isActive) return null;
    const graceMin =
      typeof hrSettings.autoClockOutGraceMinutes === "number" &&
      hrSettings.autoClockOutGraceMinutes >= 0
        ? hrSettings.autoClockOutGraceMinutes
        : DEFAULT_AUTO_CLOCK_OUT_GRACE_MS / 60_000;
    return evaluateShiftLifecycle(
      {
        id: session.id,
        date: session.date,
        isActive: session.isActive,
        isExternalMission: false,
        startTime: session.startTime,
        loginTime: session.startTime,
        segmentStartAt: session.segmentStart,
        bankedWorkTime: session.priorMs,
        totalWorkTime: session.totalWorkTime,
        standardHours: session.standardHours,
        overtimeMinutes: otState.approvedMinutes,
        presenceStatus: session.presenceStatus,
        lastActiveCheckAtMs: session.lastActiveCheckAtMs,
        checkInNotifiedForAtMs: session.checkInNotifiedForAtMs,
        idleNotifiedForAtMs: session.idleNotifiedForAtMs,
        shiftWarningNotifiedForMs: session.shiftWarningNotifiedForMs,
        shiftCompleteNotifiedForMs: session.shiftCompleteNotifiedForMs,
        autoClockOutNotifiedAt: session.autoClockOutNotifiedAtMs,
      },
      {
        nowMs,
        todayCairoYmd,
        standardHours,
        overtimeMinutes: otState.approvedMinutes,
        autoClockOutGraceMs: Math.round(graceMin * 60_000),
        policySettings: hrSettings,
      },
    );
  }, [session, nowMs, todayCairoYmd, standardHours, otState.approvedMinutes, hrSettings]);

  const effectiveAllowedMs =
    lifecycle?.allowedMs ?? computeAllowedShiftMs(standardHours, otState.approvedMinutes);

  const liveElapsedMs = useMemo(() => {
    if (!session) return 0;
    if (!session.isActive) {
      return Math.min(Math.max(session.priorMs, session.totalWorkTime), effectiveAllowedMs);
    }
    return lifecycle?.effectiveElapsedMs ?? 0;
  }, [session, lifecycle, effectiveAllowedMs]);

  const remainingMs = Math.max(0, effectiveAllowedMs - liveElapsedMs);
  const shiftPct =
    effectiveAllowedMs > 0 ? Math.min(100, Math.round((liveElapsedMs / effectiveAllowedMs) * 100)) : 0;

  // Periodic Firestore elapsed-time sync every 5 min while active & visible
  useEffect(() => {
    if (!session || !session.isActive) return;
    const id = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void syncStaffSessionElapsed(db, session, {
        nowMs: Date.now() + serverOffsetRef.current,
        maxTotalWorkTimeMs: effectiveAllowedMs,
      });
    }, 300_000);
    return () => window.clearInterval(id);
  }, [session, effectiveAllowedMs]);

  // Lifecycle side effects: 15m warning toast, 2h check-in chime & idle transition, shift-complete chime, auto-clock-out
  useEffect(() => {
    if (!session || !session.isActive || !lifecycle) return;

    if (lifecycle.action === "shift_warning_15m" && warnedShiftAllowedRef.current !== lifecycle.allowedMs) {
      warnedShiftAllowedRef.current = lifecycle.allowedMs;
      toast.warning("15 minutes left in your shift", {
        description: `Shift ends at ${formatCairoTime(lifecycle.shiftLimitAtMs)} Cairo.`,
      });
      playAdminSound();
    }

    if (lifecycle.action === "checkin_due") {
      if (chimedCheckInAnchorRef.current !== lifecycle.lastCheckInMs) {
        chimedCheckInAnchorRef.current = lifecycle.lastCheckInMs;
        playAdminSound();
      }
      if (
        lifecycle.shouldMarkIdle &&
        session.presenceStatus !== "idle" &&
        idleSubmittedAnchorRef.current !== lifecycle.lastCheckInMs
      ) {
        idleSubmittedAnchorRef.current = lifecycle.lastCheckInMs;
        void markStaffSessionIdle(
          db,
          session.id,
          uid,
          staffName,
          staffRole,
          lifecycle.lastCheckInMs,
        );
      }
    }

    if (lifecycle.action === "shift_complete" && chimedCompleteAllowedRef.current !== lifecycle.allowedMs) {
      chimedCompleteAllowedRef.current = lifecycle.allowedMs;
      playAdminSound({ force: true });
    }

    if (lifecycle.action === "auto_clock_out" && autoClockOutTriggeredIdRef.current !== session.id) {
      autoClockOutTriggeredIdRef.current = session.id;
      const cappedOut = new Date(lifecycle.cappedLogoutMs ?? lifecycle.shiftLimitAtMs);
      const cappedTotal = lifecycle.cappedTotalWorkTimeMs ?? lifecycle.allowedMs;
      void endStaffWorkSession(db, session, {
        nowMs: Date.now() + serverOffsetRef.current,
        autoClockOut: true,
        reason: lifecycle.autoClockOutReason ?? "shift_limit_reached",
        cappedLogoutTime: cappedOut,
        cappedTotalWorkTimeMs: cappedTotal,
        maxTotalWorkTimeMs: lifecycle.allowedMs,
        markAutoClockOutNotified: true,
      })
        .then((res) => {
          if (res.didTransition) {
            toast.info("Shift auto-clocked out", {
              description: `Logged ${formatHoursMinutes(res.state.priorMs)} (capped at ${formatCairoTime(cappedOut)} Cairo).`,
            });
            playAdminSound({ force: true });
          }
        })
        .catch(() => {
          autoClockOutTriggeredIdRef.current = null;
        });
    }
  }, [session, lifecycle, uid, staffName, staffRole]);

  // Actions
  const currentBrowseKey = staffShiftBrowseStorageKey(uid, todayCairoYmd);
  const isBrowseDismissed = browseDismissedKey === currentBrowseKey;

  const handleStartShift = useCallback(
    async (shiftNote: string) => {
      if (startingShift) return;
      setStartingShift(true);
      try {
        const currentNowMs = Date.now() + serverOffsetRef.current;
        const result = await initStaffWorkSession(db, {
          uid,
          email: cleanEmail,
          displayName: staffName,
          staffRole,
          shiftNote,
          serverNowMs: currentNowMs,
          hrSettings,
          approvedOvertimeMinutes: otState.approvedMinutes,
          sendNotification: true,
        });
        if (!result) {
          toast.error("Could not start shift", {
            description: "Please check your connection and try again.",
          });
          return;
        }
        setSession(result.state);
        setManualChoiceOpen(false);
        try {
          window.sessionStorage.removeItem(currentBrowseKey);
        } catch {
          /* ignore */
        }
        if (result.status === "already_completed_today") {
          toast.info("Today\u2019s shift is already completed", {
            description: `Logged ${formatHoursMinutes(result.state.priorMs)}. Strictly 1 shift per Cairo day.`,
          });
        } else if (result.status === "started") {
          toast.success("Shift started", {
            description: `Clocked in at ${formatCairoTime(result.state.startTime)} Cairo.`,
          });
        } else {
          toast.info("Reconnected to your active shift");
        }
      } finally {
        setStartingShift(false);
      }
    },
    [startingShift, uid, cleanEmail, staffName, staffRole, hrSettings, otState.approvedMinutes, currentBrowseKey],
  );

  const handleChooseBrowse = useCallback(() => {
    try {
      window.sessionStorage.setItem(currentBrowseKey, "view-only");
    } catch {
      /* ignore */
    }
    setBrowseDismissedKey(currentBrowseKey);
    setManualChoiceOpen(false);
  }, [currentBrowseKey]);

  const handleConfirmCheckIn = useCallback(
    async (note: string) => {
      if (!session || checkingIn) return;
      setCheckingIn(true);
      try {
        const res = await confirmStaffPresenceCheckIn(db, session.id, uid, {
          workerName: staffName,
          staffRole,
          note,
          confirmedAtMs: Date.now() + serverOffsetRef.current,
        });
        if (res.confirmed) {
          setManualCheckInOpen(false);
          setMinimizedCheckInAnchorMs(null);
          toast.success("Presence confirmed", {
            description: "You\u2019re marked Active for the next 2 hours.",
          });
        } else if (res.reason === "not_due_or_already_confirmed") {
          setManualCheckInOpen(false);
          toast.info("Check-in already confirmed");
        } else {
          setManualCheckInOpen(false);
        }
      } catch (err) {
        toast.error("Check-in failed", {
          description: err instanceof Error ? err.message : undefined,
        });
      } finally {
        setCheckingIn(false);
      }
    },
    [session, checkingIn, uid, staffName, staffRole],
  );

  const handleEndShift = useCallback(
    async (skipConfirm = false) => {
      if (!session || !session.isActive || endingShift) return;
      if (!skipConfirm) {
        const ok = await confirmDialog({
          title: "End today\u2019s shift?",
          message: `You have worked ${formatHoursMinutes(liveElapsedMs)} today. Only one shift is allowed per Cairo day — once ended, today\u2019s shift cannot be reopened.`,
          confirmLabel: "End Shift Now",
          tone: "danger",
        });
        if (!ok) return;
      }
      setEndingShift(true);
      try {
        const res = await endStaffWorkSession(db, session, {
          nowMs: Date.now() + serverOffsetRef.current,
          maxTotalWorkTimeMs: effectiveAllowedMs,
        });
        setSession(res.state);
        setPopoverOpen(false);
        setManualCheckInOpen(false);
        if (res.didTransition) {
          toast.success("Shift ended", {
            description: `Total logged today: ${formatHoursMinutes(res.state.priorMs)}.`,
          });
        }
      } catch (err) {
        toast.error("Could not end shift", {
          description: err instanceof Error ? err.message : undefined,
        });
      } finally {
        setEndingShift(false);
      }
    },
    [session, endingShift, liveElapsedMs, effectiveAllowedMs],
  );

  const handleSubmitOvertime = useCallback(
    async (minutes: number, reason: string) => {
      setSubmittingOt(true);
      try {
        await submitStaffOvertimeRequest(db, {
          uid,
          email: cleanEmail,
          name: staffName,
          staffRole,
          date: todayCairoYmd,
          minutes,
          reason,
        });
        toast.success("Overtime request submitted", {
          description:
            staffRole === "hr_admin"
              ? `+${minutes}m sent to Super Admin for approval.`
              : `+${minutes}m sent for approval.`,
        });
      } finally {
        setSubmittingOt(false);
      }
    },
    [uid, cleanEmail, staffName, staffRole, todayCairoYmd],
  );

  // Derived modal flags (zero cascading setState in effects)
  const isCheckInDueOrIdle = Boolean(
    session?.isActive && (lifecycle?.action === "checkin_due" || session.presenceStatus === "idle"),
  );
  const activeCheckInAnchor = lifecycle?.lastCheckInMs ?? session?.lastActiveCheckAtMs ?? 0;
  const checkInModalOpen = Boolean(
    session?.isActive &&
      (manualCheckInOpen ||
        (lifecycle?.action === "checkin_due" && minimizedCheckInAnchorMs !== activeCheckInAnchor)),
  );
  const isShiftCompleteCountdown = Boolean(session?.isActive && lifecycle?.action === "shift_complete");
  const completeModalOpen = isShiftCompleteCountdown || manualOtModalOpen;
  const choiceModalOpen = manualChoiceOpen || (sessionLoaded && !session && !isBrowseDismissed);

  const checkInRemainingMs = (lifecycle?.checkInSecondsRemaining ?? 0) * 1000;
  const autoClockOutRemainingMs = lifecycle?.autoClockOutDeadlineMs
    ? Math.max(0, lifecycle.autoClockOutDeadlineMs - nowMs)
    : 0;

  return (
    <>
      <div className="relative flex shrink-0 items-center" ref={popoverRef}>
        {!sessionLoaded ? (
          <div className="hidden h-8 w-32 animate-pulse rounded-xl bg-zinc-100 sm:block" />
        ) : !session ? (
          /* ── State 1: Not clocked in (Browsing mode) ── */
          <div className="flex items-center gap-1.5 rounded-xl border border-zinc-200/90 bg-zinc-50 px-2 py-1 text-xs">
            <button
              type="button"
              id="header-staff-browsing-menu"
              onClick={() => setPopoverOpen((o) => !o)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-[11px] font-medium text-zinc-600 transition-colors hover:bg-zinc-200/70"
              title="Open personal HR requests & shift shortcuts"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-zinc-400" />
              <span className="hidden md:inline">Browsing</span>
              <span className="md:hidden">Requests</span>
              <svg className="h-3 w-3 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            <button
              type="button"
              id="header-staff-start-shift"
              onClick={() => {
                setPopoverOpen(false);
                setManualChoiceOpen(true);
              }}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white shadow-2xs transition-colors hover:bg-emerald-700"
            >
              <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
              </svg>
              <span>Start Shift</span>
            </button>
          </div>
        ) : session.isActive ? (
          /* ── State 2: Active Shift ── */
          <div className="flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50/70 px-2 py-1">
            <button
              type="button"
              id="header-staff-shift-pill"
              onClick={() => setPopoverOpen((o) => !o)}
              className="flex cursor-pointer items-center gap-2 rounded-lg px-1 py-0.5 text-left transition-colors hover:bg-emerald-100/60"
              title="View shift details"
            >
              <span className="relative flex h-2 w-2 shrink-0">
                <span
                  className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${
                    session.presenceStatus === "idle" ? "bg-red-500" : "bg-emerald-400"
                  }`}
                />
                <span
                  className={`relative inline-flex h-2 w-2 rounded-full ${
                    session.presenceStatus === "idle" ? "bg-red-600" : "bg-emerald-500"
                  }`}
                />
              </span>
              <div className="flex flex-col">
                <div className="flex items-center gap-1.5">
                  <span className="font-code text-xs font-bold tabular-nums text-zinc-900">
                    {formatShiftClock(liveElapsedMs)}
                  </span>
                  <span className="hidden font-code text-[10px] font-medium tabular-nums text-zinc-500 xl:inline">
                    · {formatHoursMinutes(remainingMs)} left
                  </span>
                </div>
                <div className="hidden h-1 w-24 overflow-hidden rounded-full bg-emerald-200/80 sm:block">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${
                      session.presenceStatus === "idle" ? "bg-red-500" : "bg-emerald-600"
                    }`}
                    style={{ width: `${shiftPct}%` }}
                  />
                </div>
              </div>
            </button>

            {isCheckInDueOrIdle && (
              <button
                type="button"
                id="header-staff-checkin-btn"
                onClick={() => setManualCheckInOpen(true)}
                className="inline-flex animate-pulse cursor-pointer items-center gap-1 rounded-lg bg-red-600 px-2 py-1 text-[11px] font-bold text-white shadow-2xs transition-colors hover:bg-red-700"
                title="Confirm 2-hour presence check-in"
              >
                <span>Check-in</span>
                {session.presenceStatus !== "idle" && checkInRemainingMs > 0 && (
                  <span className="hidden font-code text-[10px] tabular-nums sm:inline">
                    {formatCountdownMmSs(checkInRemainingMs)}
                  </span>
                )}
              </button>
            )}

            <button
              type="button"
              id="header-staff-end-shift"
              disabled={endingShift}
              onClick={() => void handleEndShift(false)}
              className="hidden cursor-pointer items-center gap-1 rounded-lg border border-red-200 bg-white px-2 py-1 text-[11px] font-semibold text-red-600 transition-colors hover:bg-red-600 hover:text-white disabled:opacity-50 sm:inline-flex"
            >
              <span>End Shift</span>
            </button>
          </div>
        ) : (
          /* ── State 3: Shift Completed Today ── */
          <button
            type="button"
            id="header-staff-shift-done"
            onClick={() => setPopoverOpen((o) => !o)}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs font-semibold text-emerald-800 transition-colors hover:bg-emerald-100"
            title="View today's shift summary"
          >
            <svg className="h-3.5 w-3.5 text-emerald-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
            </svg>
            <span className="hidden sm:inline">Shift Done ·</span>
            <span className="font-code font-bold tabular-nums">{formatHoursMinutes(liveElapsedMs)}</span>
          </button>
        )}

        {/* Shift Details / Summary & Self-Service Popover (Browsing, Active & Completed) */}
        {popoverOpen && (
          <div
            className="absolute right-0 top-full mt-2 w-72 overflow-hidden rounded-2xl border border-zinc-200 bg-white animate-scale-in z-40"
            style={{ boxShadow: "var(--mft-shadow-lg)" }}
          >
            <div className="border-b border-zinc-100 px-4 py-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-zinc-900">
                  {!session
                    ? "Browsing Mode · وضع التصفح"
                    : session.isActive
                      ? "Active Shift"
                      : "Today\u2019s Shift Completed"}
                </span>
                <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10px] font-semibold text-zinc-600">
                  {roleBadge}
                </span>
              </div>
              <p className="mt-0.5 font-code text-[11px] text-zinc-500">
                {session?.date || todayCairoYmd} · {staffName}
              </p>
            </div>

            <div className="space-y-3 p-4 text-xs">
              {session && (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="rounded-xl border border-zinc-100 bg-zinc-50 p-2.5">
                      <p className="text-[10px] font-medium text-zinc-500">Clock In</p>
                      <p className="mt-0.5 font-code font-bold tabular-nums text-zinc-900">
                        {formatCairoTime(session.startTime)}
                      </p>
                    </div>
                    <div className="rounded-xl border border-zinc-100 bg-zinc-50 p-2.5">
                      <p className="text-[10px] font-medium text-zinc-500">
                        {session.isActive ? "Remaining" : "Clock Out"}
                      </p>
                      <p className="mt-0.5 font-code font-bold tabular-nums text-zinc-900">
                        {session.isActive
                          ? formatHoursMinutes(remainingMs)
                          : session.logoutTime
                            ? formatCairoTime(session.logoutTime)
                            : "—"}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center justify-between rounded-xl border border-zinc-100 bg-zinc-50 px-3 py-2">
                    <span className="text-zinc-500">Worked / Check-ins</span>
                    <span className="font-code font-bold tabular-nums text-zinc-900">
                      {formatHoursMinutes(liveElapsedMs)} · {session.checkInsCount} check-in
                      {session.checkInsCount === 1 ? "" : "s"}
                    </span>
                  </div>

                  {session.shiftNote && (
                    <div className="rounded-xl border border-zinc-100 bg-zinc-50 px-3 py-2">
                      <p className="text-[10px] font-medium text-zinc-500">Focus</p>
                      <p className="mt-0.5 text-zinc-800">{session.shiftNote}</p>
                    </div>
                  )}

                  {(otState.approvedMinutes > 0 || otState.pendingMinutes > 0) && (
                    <div className="rounded-xl border border-violet-200 bg-violet-50 px-3 py-2 text-[11px] text-violet-900">
                      {otState.approvedMinutes > 0 && (
                        <p>
                          <strong>Approved OT:</strong> +{otState.approvedMinutes} min
                        </p>
                      )}
                      {otState.pendingMinutes > 0 && (
                        <p>
                          <strong>Pending OT:</strong> +{otState.pendingMinutes} min
                        </p>
                      )}
                    </div>
                  )}

                  {session.autoClockedOut && (
                    <p className="rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] font-medium text-amber-800">
                      Auto-clocked-out at shift cap.
                    </p>
                  )}
                </>
              )}

              {/* Quick Self-Service Shortcuts (always available) */}
              <div className="space-y-1.5 border-t border-zinc-100 pt-2.5">
                <p className="text-[10px] font-bold uppercase tracking-wide text-zinc-500">
                  My Requests &amp; Expenses · طلباتي
                </p>
                <div className="grid grid-cols-1 gap-1.5">
                  <Link
                    href="/admin/my-requests?tab=requests&type=advance_late"
                    onClick={() => setPopoverOpen(false)}
                    className="flex items-center justify-between rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-[11px] font-bold text-indigo-900 transition-colors hover:bg-indigo-100"
                  >
                    <span>⏱️ Permissions &amp; Leave</span>
                    <span className="text-[10px] text-indigo-700" dir="rtl">أذونات وإجازات</span>
                  </Link>
                  <Link
                    href="/admin/my-requests?tab=mission"
                    onClick={() => setPopoverOpen(false)}
                    className="flex items-center justify-between rounded-xl border border-purple-200 bg-purple-50/70 px-3 py-2 text-[11px] font-bold text-purple-900 transition-colors hover:bg-purple-100"
                  >
                    <span>🚗 External Mission</span>
                    <span className="text-[10px] text-purple-700" dir="rtl">مأمورية خارجية</span>
                  </Link>
                  <Link
                    href="/admin/my-requests?tab=expenses"
                    onClick={() => setPopoverOpen(false)}
                    className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-[11px] font-bold text-emerald-900 transition-colors hover:bg-emerald-100"
                  >
                    <span>🧾 Expenses &amp; Rides</span>
                    <span className="text-[10px] text-emerald-700" dir="rtl">مصروفات وانتقالات</span>
                  </Link>
                </div>
              </div>

              <div className="flex flex-col gap-2 pt-1">
                {session?.isActive && isCheckInDueOrIdle && (
                  <button
                    type="button"
                    onClick={() => {
                      setPopoverOpen(false);
                      setManualCheckInOpen(true);
                    }}
                    className="w-full cursor-pointer rounded-xl bg-red-600 px-3 py-2 text-xs font-bold text-white hover:bg-red-700"
                  >
                    Confirm 2h Check-In Now
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setPopoverOpen(false);
                    setManualOtModalOpen(true);
                  }}
                  className="w-full cursor-pointer rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50"
                >
                  Request Overtime
                </button>

                {session?.isActive && (
                  <button
                    type="button"
                    disabled={endingShift}
                    onClick={() => void handleEndShift(false)}
                    className="w-full cursor-pointer rounded-xl bg-red-50 px-3 py-2 text-xs font-bold text-red-700 transition-colors hover:bg-red-600 hover:text-white disabled:opacity-50"
                  >
                    {endingShift ? "Ending Shift…" : "End Shift"}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Entry Choice Modal (Start Shift vs Just Browsing) */}
      <StaffShiftChoiceModal
        open={choiceModalOpen}
        staffName={staffName}
        staffRole={staffRole}
        todayCairoYmd={todayCairoYmd}
        nowMs={nowMs}
        standardHours={standardHours}
        busy={startingShift}
        onStartShift={(note) => void handleStartShift(note)}
        onChooseBrowse={handleChooseBrowse}
      />

      {/* 2-Hour Active-Presence Check-In Modal */}
      <StaffCheckInModal
        key={activeCheckInAnchor}
        open={checkInModalOpen}
        isIdle={session?.presenceStatus === "idle"}
        remainingMs={checkInRemainingMs}
        currentNote={session?.shiftNote ?? null}
        busy={checkingIn}
        onConfirm={(note) => void handleConfirmCheckIn(note)}
        onMinimize={() => {
          setMinimizedCheckInAnchorMs(activeCheckInAnchor);
          setManualCheckInOpen(false);
        }}
      />

      {/* Shift Complete (2m Auto-Clock-Out Countdown) & Overtime Request Modal */}
      <StaffShiftCompleteModal
        key={isShiftCompleteCountdown ? "countdown" : manualOtModalOpen ? "ot" : "closed"}
        open={completeModalOpen}
        mode={isShiftCompleteCountdown ? "auto_countdown" : "overtime_only"}
        staffRole={staffRole}
        allowedShiftMs={effectiveAllowedMs}
        autoClockOutRemainingMs={autoClockOutRemainingMs}
        pendingOvertimeMinutes={otState.pendingMinutes}
        busy={endingShift}
        otSubmitting={submittingOt}
        onEndShiftNow={() => void handleEndShift(true)}
        onSubmitOvertime={handleSubmitOvertime}
        onClose={() => setManualOtModalOpen(false)}
      />
    </>
  );
}
