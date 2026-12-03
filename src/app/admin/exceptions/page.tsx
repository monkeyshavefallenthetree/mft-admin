"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  collection,
  onSnapshot,
  doc,
  getDoc,
  getDocs,
  query,
  where,
  updateDoc,
  serverTimestamp,
  writeBatch,
  addDoc,
} from "firebase/firestore";
import { onAuthStateChanged } from "firebase/auth";
import { auth, db } from "@/lib/firebase";
import { downloadCsv } from "@/lib/admin/csv";
import { useUrlState } from "@/lib/admin/useUrlState";
import { toast, confirmDialog } from "@/lib/admin/feedback";
import { logActivity } from "@/lib/admin/activity";
import { sendExpoPushToWorkers } from "@/lib/chatNotifications";
import { notifyAdmins } from "@/lib/adminNotifications";
import { BulkBar, BulkButton, EmptyState, PageHeader, SkeletonRows, STATE_ICONS } from "@/components/admin/ui/States";
import { ICONS, resolveAdminRole, type AdminRole } from "@/lib/admin/nav";
import {
  getStaffRoleBadgeLabel,
  isStaffShiftRole,
  type StaffShiftRole,
} from "@/lib/admin/staffShiftLifecycle";
import { isSelfOwnedHrRecord } from "@/lib/admin/staffSelfServiceLogic";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import ExceptionPolicyInsight, { checkAnnualLeave, checkMonthlyPermission, type InsightWorker } from "@/components/admin/hr/ExceptionPolicyInsight";
import { chargeableMinutes, policyConfigFromSettings } from "@/lib/admin/hrPolicy2026";
import { CAIRO_TZ, cairoYmd, cairoYmdAtMinutes, formatCairoTime } from "@/lib/admin/cairoTime";
import { computeAllowedShiftMs } from "@/lib/admin/shiftLifecycle";
import { DEFAULT_HR_SETTINGS, type HrSettings } from "@/lib/admin/hrReports";
import { subscribeHrSettings, subscribePermissionLedger, type PermissionLedgerDoc } from "@/lib/admin/hrSettings";

interface ExceptionRequest {
  id: string;
  workerId?: string;
  workerName?: string;
  workerEmail?: string;
  staffRole?: StaffShiftRole;
  type?: string;
  lateMinutes?: number;
  leaveDays?: number;
  missionHours?: number;
  screenshotUrl?: string;
  workerLat?: number;
  workerLng?: number;
  nearestLocationName?: string;
  distanceMeters?: number;
  requestedAmount?: number;
  exceptionDate?: string;
  endDate?: string;
  reason?: string;
  supportingEvidence?: string;
  status?: string;
  adminResponse?: string;
  approvedAt?: { toDate: () => Date };
  approvedBy?: string;
  rejectedAt?: { toDate: () => Date };
  rejectedBy?: string;
  responseAt?: { toDate: () => Date };
  responseBy?: string;
  createdAt?: { toDate: () => Date };
  submittedAt?: { toDate: () => Date };
}

function formatExceptionType(type: string | undefined) {
  if (type === "external_mission") return "🚗 External Mission (مأمورية خارجية)";
  if (type === "late") return "Late Excuse (استثناء تأخير)";
  if (type === "advance_late") return "Late Permission (إذن تأخير شهري)";
  if (type === "early_permission") return "Early Leave Permission (إذن انصراف مبكر)";
  if (type === "absent") return "Absent for day (غياب)";
  if (type === "overtime") return "Overtime request (وقت إضافي)";
  if (type === "annual_leave") return "Annual Leave (إجازة سنوية)";
  if (type === "unpaid_leave") return "Unpaid Leave (إجازة بدون مرتب)";
  if (type === "sick_leave") return "Sick Leave (إجازة مرضية)";
  if (type === "emergency_leave") return "Emergency Leave (إجازة عارضة)";
  if (type === "advance_request") return "Salary Advance (سلفة)";
  return type || "Other";
}

function formatTs(t: { toDate: () => Date } | undefined) {
  if (!t?.toDate) return "—";
  return t.toDate().toLocaleString("en-US", {
    timeZone: CAIRO_TZ,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatSubmittedYmd(t: { toDate: () => Date } | undefined) {
  if (!t?.toDate) return "—";
  const d = t.toDate();
  return `${cairoYmd(d)} (${formatCairoTime(d)})`;
}

/**
 * Re-computes admin-approved overtime minutes for `(workerId, exceptionDate)` from
 * `exceptionRequests` (`type === "overtime" && status === "approved"`) and syncs
 * `overtimeMinutes` + `allowedShiftMs` onto the existing `workSessions/{workerId}_{date}` doc.
 * Never creates a session doc if the worker hasn't clocked in.
 */
async function syncApprovedOvertimeToWorkSession(
  workerId: string,
  exceptionDate: string,
  defaultStandardHours: number,
): Promise<void> {
  if (!workerId || !exceptionDate) return;
  try {
    const sessionRef = doc(db, "workSessions", `${workerId}_${exceptionDate}`);
    const sessionSnap = await getDoc(sessionRef);
    if (!sessionSnap.exists()) return;
    const sessionData = sessionSnap.data();
    if (sessionData.isExternalMission === true) return;

    const reqSnap = await getDocs(
      query(collection(db, "exceptionRequests"), where("workerId", "==", workerId)),
    );
    let approvedMins = 0;
    reqSnap.forEach((d) => {
      const data = d.data();
      if (
        data.type === "overtime" &&
        data.status === "approved" &&
        data.exceptionDate === exceptionDate
      ) {
        const mins = Number(data.lateMinutes ?? data.overtimeMinutes ?? 0);
        if (Number.isFinite(mins) && mins > 0) approvedMins += mins;
      }
    });

    const std =
      typeof sessionData.standardHours === "number" &&
      Number.isFinite(sessionData.standardHours) &&
      sessionData.standardHours > 0
        ? sessionData.standardHours
        : defaultStandardHours > 0
          ? defaultStandardHours
          : 8;
    const allowedShiftMs = computeAllowedShiftMs(std, approvedMins);

    const patch: Record<string, unknown> = {
      overtimeMinutes: approvedMins,
      allowedShiftMs,
      standardHours: std,
      lastUpdated: serverTimestamp(),
    };
    if (!sessionData.isActive) {
      if (typeof sessionData.totalWorkTime === "number" && sessionData.totalWorkTime > allowedShiftMs) {
        patch.totalWorkTime = allowedShiftMs;
      }
      if (typeof sessionData.bankedWorkTime === "number" && sessionData.bankedWorkTime > allowedShiftMs) {
        patch.bankedWorkTime = allowedShiftMs;
      }
    }
    await updateDoc(sessionRef, patch);
  } catch (err) {
    console.warn("[Exceptions] Failed syncing approved overtime to workSession:", workerId, exceptionDate, err);
  }
}

function timeAgo(t: { toDate: () => Date } | undefined) {
  if (!t?.toDate) return "";
  const s = Math.floor((Date.now() - t.toDate().getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

const adminId = () => auth.currentUser?.email ?? "admin";
const statusOf = (e: ExceptionRequest) => e.status || "pending";

const STATUS_STYLE: Record<string, string> = {
  pending: "bg-amber-50 text-amber-700 border-amber-200",
  approved: "bg-emerald-50 text-emerald-700 border-emerald-200",
  rejected: "bg-red-50 text-red-700 border-red-200",
};

function Svg({ d, className = "h-4 w-4" }: { d: string; className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
      <path strokeLinecap="round" strokeLinejoin="round" d={d} />
    </svg>
  );
}

export default function AdminExceptionsPage() {
  const [items, setItems] = useState<ExceptionRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useUrlState("status", "pending");
  const [typeFilter, setTypeFilter] = useUrlState("type");
  const [dateFilter, setDateFilter] = useUrlState("date", "all");
  const [workerFilter, setWorkerFilter] = useUrlState("worker");
  const [search, setSearch] = useUrlState("q");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const [responseModal, setResponseModal] = useState<{ ids: string[]; workerName: string; mode: "reject" | "response" } | null>(null);
  const [modalText, setModalText] = useState("");
  const [previewScreenshot, setPreviewScreenshot] = useState<string | null>(null);
  const [workersById, setWorkersById] = useState<Map<string, InsightWorker>>(new Map());
  const [hrSettings, setHrSettings] = useState<HrSettings>(DEFAULT_HR_SETTINGS);
  const [ledger, setLedger] = useState<PermissionLedgerDoc[]>([]);
  const [currentUser, setCurrentUser] = useState<{ uid: string; email: string; role: AdminRole } | null>(null);
  const policyCfg = useMemo(() => policyConfigFromSettings(hrSettings), [hrSettings]);

  useEffect(() => {
    let active = true;
    const unsub = onAuthStateChanged(auth, (u) => {
      if (!u) {
        if (active) setCurrentUser(null);
        return;
      }
      void u
        .getIdTokenResult()
        .then((res) => {
          if (!active) return;
          const resolved = resolveAdminRole(u.email, res.claims);
          setCurrentUser(
            resolved
              ? { uid: u.uid, email: (u.email || "").trim().toLowerCase(), role: resolved }
              : null,
          );
        })
        .catch(() => {
          if (active) setCurrentUser(null);
        });
    });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  useEffect(() => subscribePermissionLedger(setLedger), []);

  const isSelfLockedRequest = (req: ExceptionRequest | undefined | null): boolean =>
    isSelfOwnedHrRecord(req, currentUser?.uid, currentUser?.email, currentUser?.role);

  const resolveRequesterStaffRole = (req: ExceptionRequest | undefined | null): StaffShiftRole | null => {
    if (!req) return null;
    if (isStaffShiftRole(req.staffRole)) return req.staffRole;
    const r = resolveAdminRole(req.workerEmail);
    return isStaffShiftRole(r) ? r : null;
  };

  const notifyRequesterIfOpsAdmin = (
    req: ExceptionRequest | undefined,
    opts: {
      eventType: "staff_exception_approved" | "staff_exception_rejected" | "staff_exception_note";
      title: string;
      body: string;
      urgent?: boolean;
    },
  ) => {
    if (!req?.workerEmail) return;
    if (resolveRequesterStaffRole(req) !== "ops_admin") return;
    void notifyAdmins(db, {
      targetRoles: ["ops_admin"],
      targetEmails: [req.workerEmail.trim().toLowerCase()],
      includeSuperAdmin: false,
      category: "hr",
      eventType: opts.eventType,
      title: opts.title,
      body: opts.body,
      href: "/admin/my-requests?tab=requests",
      actorUid: auth.currentUser?.uid,
      actorName: adminId(),
      entityId: req.id,
      urgent: opts.urgent,
    }).catch(() => {});
  };

  useEffect(() => subscribeHrSettings(setHrSettings), []);
  useEffect(() => {
    return onSnapshot(
      collection(db, "workers"),
      (snap) => {
        const m = new Map<string, InsightWorker>();
        snap.forEach((d) => m.set(d.id, { id: d.id, ...d.data() } as InsightWorker));
        setWorkersById(m);
      },
      () => setWorkersById(new Map()),
    );
  }, []);

  useEffect(() => {
    return onSnapshot(
      collection(db, "exceptionRequests"),
      (snap) => {
        const list: ExceptionRequest[] = [];
        snap.forEach((d) => list.push({ id: d.id, ...d.data() } as ExceptionRequest));
        list.sort((a, b) => {
          const ta = a.createdAt?.toDate?.()?.getTime() ?? a.submittedAt?.toDate?.()?.getTime() ?? 0;
          const tb = b.createdAt?.toDate?.()?.getTime() ?? b.submittedAt?.toDate?.()?.getTime() ?? 0;
          return tb - ta;
        });
        setItems(list);
        setLoading(false);
      },
      (err) => {
        setLoading(false);
        toast.error("Couldn't load exception requests", { description: err.message });
      },
    );
  }, []);

  const workerOptions = useMemo(() => {
    const m = new Map<string, string>();
    items.forEach((e) => {
      if (e.workerId && e.workerName) m.set(e.workerId, e.workerName);
    });
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [items]);

  /** Everything except the status tab — used for tab counts. */
  const baseFiltered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((e) => {
      if (typeFilter && e.type !== typeFilter) return false;
      if (workerFilter && e.workerId !== workerFilter) return false;
      if (q && !`${e.workerName ?? ""} ${e.workerEmail ?? ""} ${e.reason ?? ""}`.toLowerCase().includes(q)) return false;
      if (dateFilter !== "all") {
        const ex = e.createdAt?.toDate?.() ?? e.submittedAt?.toDate?.() ?? new Date(0);
        const now = new Date();
        if (dateFilter === "today" && cairoYmd(ex) !== cairoYmd(now)) return false;
        if (dateFilter === "week" && ex < new Date(now.getTime() - 7 * 86400000)) return false;
        if (dateFilter === "month" && ex < new Date(now.getTime() - 30 * 86400000)) return false;
      }
      return true;
    });
  }, [items, typeFilter, workerFilter, dateFilter, search]);

  const filtered = useMemo(() => (statusFilter ? baseFiltered.filter((e) => statusOf(e) === statusFilter) : baseFiltered), [baseFiltered, statusFilter]);

  const counts = useMemo(() => {
    const c = { pending: 0, approved: 0, rejected: 0, all: baseFiltered.length };
    baseFiltered.forEach((e) => {
      const s = statusOf(e) as "pending" | "approved" | "rejected";
      if (s in c) c[s]++;
    });
    return c;
  }, [baseFiltered]);

  const todayN = useMemo(() => {
    const today = cairoYmd();
    return items.filter((e) => {
      const dt = e.createdAt?.toDate?.() ?? e.submittedAt?.toDate?.();
      return dt ? cairoYmd(dt) === today : false;
    }).length;
  }, [items]);

  // Drop selections that are no longer visible.
  useEffect(() => {
    setSelected((prev) => {
      const visible = new Set(filtered.map((f) => f.id));
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [filtered]);

  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const selectableFiltered = useMemo(
    () =>
      filtered.filter(
        (f) => !isSelfOwnedHrRecord(f, currentUser?.uid, currentUser?.email, currentUser?.role),
      ),
    [filtered, currentUser],
  );
  const allSelected = selectableFiltered.length > 0 && selectableFiltered.every((f) => selected.has(f.id));
  const toggleAll = () =>
    setSelected(allSelected ? new Set() : new Set(selectableFiltered.map((f) => f.id)));

  const byId = (id: string) => items.find((i) => i.id === id);

  const syncOvertimeSessionsForIds = async (affectedIds: string[]) => {
    const pairs = new Map<string, { workerId: string; exceptionDate: string }>();
    for (const id of affectedIds) {
      const req = byId(id);
      if (req?.type === "overtime" && req.workerId && req.exceptionDate) {
        pairs.set(`${req.workerId}|${req.exceptionDate}`, {
          workerId: req.workerId,
          exceptionDate: req.exceptionDate,
        });
      }
    }
    await Promise.all(
      Array.from(pairs.values()).map(({ workerId, exceptionDate }) =>
        syncApprovedOvertimeToWorkSession(workerId, exceptionDate, hrSettings.standardHours || 8),
      ),
    );
  };

  const approve = async (requestedIds: string[]) => {
    // Self-approval guard: HR Admin CANNOT approve their own exception/overtime requests.
    const selfBlockedCount = requestedIds.filter((id) => isSelfLockedRequest(byId(id))).length;
    const allowedByRoleIds = requestedIds.filter((id) => !isSelfLockedRequest(byId(id)));
    if (selfBlockedCount > 0) {
      toast.warning("Self-approval blocked", {
        description: "Your own exception/overtime requests require Super Admin approval.",
      });
    }
    if (!allowedByRoleIds.length) return;

    // HR-POL-2026: validate annual/emergency leave and monthly permission quotas before approving (cumulative across bulk batch).
    const blocked: string[] = [];
    const simulatedItems = items.map((x) => ({ ...x }));
    const ids = allowedByRoleIds.filter((id) => {
      const e = simulatedItems.find((x) => x.id === id);
      if (!e || !e.workerId) return true;
      if (e.type === "annual_leave" || e.type === "emergency_leave") {
        const res = checkAnnualLeave(e, workersById.get(e.workerId), simulatedItems, policyCfg, hrSettings.policy2026EffectiveFrom);
        if (res && !res.verdict.ok) {
          blocked.push(`${e.workerName ?? "Worker"}: ${res.verdict.reasonAr}`);
          return false;
        }
      }
      if (e.type === "advance_late" || e.type === "early_permission") {
        const res = checkMonthlyPermission(e, simulatedItems, policyCfg, {
          ledger,
          monthStartDay: hrSettings.monthStartDay,
        });
        if (!res.verdict.ok) {
          blocked.push(`${e.workerName ?? "Worker"}: ${res.verdict.reasonAr}`);
          return false;
        }
      }
      e.status = "approved";
      return true;
    });
    if (blocked.length) {
      toast.warning(`${blocked.length} request(s) blocked by HR-POL-2026`, { description: blocked.join("\n") });
    }
    if (!ids.length) return;
    setBusy(true);
    try {
      const batch = writeBatch(db);
      ids.forEach((id) => {
        batch.update(doc(db, "exceptionRequests", id), {
          status: "approved",
          approvedAt: serverTimestamp(),
          approvedBy: adminId(),
        });
        const e = byId(id);
        // Atomically record a covered permission ledger entry when an advance late permission, early leave permission, or late excuse is approved
        if ((e?.type === "advance_late" || e?.type === "early_permission" || e?.type === "late") && e.workerId && e.exceptionDate) {
          const actualMins = Number(e.lateMinutes) || 30;
          const isEarly = e.type === "early_permission";
          const suffix = isEarly ? "early" : "late";
          batch.set(
            doc(db, "permissionLedger", `${e.workerId}_${e.exceptionDate}_${suffix}`),
            {
              workerId: e.workerId,
              workerName: e.workerName || "Worker",
              date: e.exceptionDate,
              kind: isEarly ? "early_leave" : "late",
              actualMinutes: actualMins,
              chargedMinutes: e.type === "late" ? 0 : chargeableMinutes(actualMins, policyCfg),
              covered: true,
              status: "applied",
              source: "admin",
              reason: `[Approved ${e.type}] ${e.reason || ""}`.trim(),
              note: `[Approved ${e.type}] ${e.reason || ""}`.trim(),
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            },
            { merge: true },
          );
        }
        // When an external mission is approved, credit its hours in workSessions for that date & unlock shift
        if (e?.type === "external_mission" && e.workerId) {
          const missionDate = e.exceptionDate || cairoYmd();
          const hrs = Math.max(0.5, Number(e.missionHours) || Math.round(((Number(e.lateMinutes) || 60) / 60) * 10) / 10);
          const missionMs = Math.round(hrs * 3600 * 1000);
          const startAt = cairoYmdAtMinutes(missionDate, 10 * 60) ?? new Date(`${missionDate}T10:00:00`);
          const endAt = new Date(startAt.getTime() + missionMs);
          const reqStaffRole = resolveRequesterStaffRole(e);
          const missionPayload: Record<string, unknown> = {
            workerId: e.workerId,
            workerName: e.workerName || "Worker",
            workerEmail: e.workerEmail || "",
            date: missionDate,
            loginTime: startAt,
            startTime: startAt,
            logoutTime: endAt,
            endTime: endAt,
            isActive: false,
            presenceStatus: "offline",
            totalWorkTime: missionMs,
            isExternalMission: true,
            missionRequestId: e.id,
            missionHoursApproved: hrs,
            currentTaskTitle: `[مأمورية خارجية معتمدة — ${hrs} ساعة] ${e.reason || ""}`.trim(),
            createdAt: serverTimestamp(),
            lastUpdated: serverTimestamp(),
          };
          if (reqStaffRole) {
            missionPayload.staffRole = reqStaffRole;
          }
          batch.set(
            doc(db, "workSessions", `mission_${e.id}`),
            missionPayload,
            { merge: true },
          );
        }
      });
      await batch.commit();
      await syncOvertimeSessionsForIds(ids);
      ids.forEach((id) => {
        const e = byId(id);
        void logActivity({ action: "approved", entity: "exception", entityId: id, label: `${formatExceptionType(e?.type)} · ${e?.workerName ?? "worker"}`, detail: e?.exceptionDate });
        if (e?.workerId) {
          void sendExpoPushToWorkers(db, {
            recipientUids: [e.workerId],
            title: `${formatExceptionType(e.type)} Approved ✓`,
            body: e.adminResponse || `Your request for ${e.exceptionDate ?? "today"} has been approved.`,
            tab: "exceptions",
          });
        }
        notifyRequesterIfOpsAdmin(e, {
          eventType: "staff_exception_approved",
          title: `✅ تم اعتماد طلبك: ${formatExceptionType(e?.type)}`,
          body: `تم اعتماد طلبك ليوم ${e?.exceptionDate ?? "today"} بواسطة ${adminId()}.`,
        });
        void notifyAdmins(db, {
          targetRoles: ["super_admin", "hr_admin"],
          category: "hr",
          eventType: "exception_approved",
          title: `✅ ${formatExceptionType(e?.type)} Approved: ${e?.workerName ?? "Worker"}`,
          body: `Approved by ${adminId()} for ${e?.exceptionDate ?? "today"}.`,
          href: "/admin/exceptions?status=approved",
          actorUid: auth.currentUser?.uid,
          actorName: adminId(),
        });
        // Automatically sync salary advances to payroll adjustments
        if (e?.type === "advance_request" && e.workerId && Number(e.requestedAmount) > 0) {
          void addDoc(collection(db, "payrollAdjustments"), {
            workerId: e.workerId,
            workerName: e.workerName || "Worker",
            type: "advance",
            amount: Number(e.requestedAmount),
            date: e.exceptionDate || cairoYmd(),
            reason: `[Approved Advance Request] ${e.reason || ""}`.trim(),
            status: "applied",
            createdAt: serverTimestamp(),
            createdBy: adminId(),
          });
        }
      });
      toast.success(ids.length === 1 ? "Request approved" : `${ids.length} requests approved`);
      setSelected(new Set());
    } catch (err) {
      toast.error("Approval failed", { description: err instanceof Error ? err.message : undefined });
    } finally {
      setBusy(false);
    }
  };

  const openRejectModal = (ids: string[], workerName: string) => {
    const allowedIds = ids.filter((id) => !isSelfLockedRequest(byId(id)));
    if (allowedIds.length === 0) {
      toast.warning("Self-action blocked", {
        description: "Your own exception/overtime requests require Super Admin review.",
      });
      return;
    }
    setModalText("");
    setResponseModal({ ids: allowedIds, workerName, mode: "reject" });
  };

  const openResponseModal = (id: string, workerName: string) => {
    setModalText(byId(id)?.adminResponse ?? "");
    setResponseModal({ ids: [id], workerName, mode: "response" });
  };

  const submitModalAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!responseModal) return;
    const safeIds = responseModal.ids.filter((id) => !isSelfLockedRequest(byId(id)));
    if (safeIds.length === 0) {
      toast.warning("Self-action blocked", {
        description: "Your own requests require Super Admin review.",
      });
      setResponseModal(null);
      return;
    }
    setBusy(true);
    try {
      if (responseModal.mode === "reject") {
        const batch = writeBatch(db);
        safeIds.forEach((id) => {
          const u: Record<string, unknown> = { status: "rejected", rejectedAt: serverTimestamp(), rejectedBy: adminId() };
          if (modalText.trim()) u.adminResponse = modalText.trim();
          batch.update(doc(db, "exceptionRequests", id), u);
          const x = byId(id);
          if ((x?.type === "advance_late" || x?.type === "early_permission" || x?.type === "late") && x.workerId && x.exceptionDate) {
            const isEarly = x.type === "early_permission";
            const suffix = isEarly ? "early" : "late";
            batch.set(
              doc(db, "permissionLedger", `${x.workerId}_${x.exceptionDate}_${suffix}`),
              {
                workerId: x.workerId,
                date: x.exceptionDate,
                kind: isEarly ? "early_leave" : "late",
                covered: false,
                chargedMinutes: 0,
                updatedAt: serverTimestamp(),
              },
              { merge: true },
            );
          }
        });
        await batch.commit();
        await syncOvertimeSessionsForIds(safeIds);
        safeIds.forEach((id) => {
          const x = byId(id);
          void logActivity({ action: "rejected", entity: "exception", entityId: id, label: `${formatExceptionType(x?.type)} · ${x?.workerName ?? "worker"}`, detail: modalText.trim() || undefined });
          if (x?.workerId) {
            void sendExpoPushToWorkers(db, {
              recipientUids: [x.workerId],
              title: `${formatExceptionType(x.type)} Rejected`,
              body: modalText.trim() || `Your request for ${x.exceptionDate ?? "today"} was not approved.`,
              tab: "exceptions",
              urgent: true,
            });
          }
          notifyRequesterIfOpsAdmin(x, {
            eventType: "staff_exception_rejected",
            title: `❌ تم رفض طلبك: ${formatExceptionType(x?.type)}`,
            body: modalText.trim() || `لم يتم اعتماد طلبك ليوم ${x?.exceptionDate ?? "today"}.`,
            urgent: true,
          });
          void notifyAdmins(db, {
            targetRoles: ["super_admin", "hr_admin"],
            category: "hr",
            eventType: "exception_rejected",
            title: `❌ ${formatExceptionType(x?.type)} Rejected: ${x?.workerName ?? "Worker"}`,
            body: modalText.trim() || `Rejected by ${adminId()} for ${x?.exceptionDate ?? "today"}.`,
            href: "/admin/exceptions?status=rejected",
            actorUid: auth.currentUser?.uid,
            actorName: adminId(),
            urgent: true,
          });
        });
        toast.success(safeIds.length === 1 ? "Request rejected" : `${safeIds.length} requests rejected`);
        setSelected(new Set());
      } else {
        if (!modalText.trim()) return;
        const id = safeIds[0];
        const x = byId(id);
        await updateDoc(doc(db, "exceptionRequests", id), { adminResponse: modalText.trim(), responseAt: serverTimestamp(), responseBy: adminId() });
        void logActivity({ action: "updated", entity: "exception", entityId: id, label: `Response to ${responseModal.workerName}`, detail: modalText.trim().slice(0, 120) });
        if (x?.workerId) {
          void sendExpoPushToWorkers(db, {
            recipientUids: [x.workerId],
            title: `HR Note on ${formatExceptionType(x.type)}`,
            body: modalText.trim(),
            tab: "exceptions",
          });
        }
        notifyRequesterIfOpsAdmin(x, {
          eventType: "staff_exception_note",
          title: `💬 ملاحظة HR على طلبك: ${formatExceptionType(x?.type)}`,
          body: modalText.trim(),
        });
        void notifyAdmins(db, {
          targetRoles: ["super_admin", "hr_admin"],
          category: "hr",
          eventType: "exception_note",
          title: `💬 HR Note on ${formatExceptionType(x?.type)}: ${responseModal.workerName}`,
          body: modalText.trim(),
          href: "/admin/exceptions",
          actorUid: auth.currentUser?.uid,
          actorName: adminId(),
        });
        toast.success("Response saved", { description: "The worker can now see your note." });
      }
      setResponseModal(null);
    } catch (err) {
      toast.error("Action failed", { description: err instanceof Error ? err.message : undefined });
    } finally {
      setBusy(false);
    }
  };

  const revokeApproved = async (requestedIds: string[]) => {
    const ids = requestedIds.filter((id) => !isSelfLockedRequest(byId(id)));
    if (ids.length === 0) {
      toast.warning("Self-action blocked", {
        description: "Only Super Admin can modify your own requests.",
      });
      return;
    }
    const ok = await confirmDialog({
      title:
        ids.length === 1
          ? "إلغاء اعتماد الطلب وإرجاع الرصيد؟ / Revoke approval & restore balance?"
          : `Revoke ${ids.length} approved requests & restore balances?`,
      message:
        "سيتم إلغاء الموافقة على هذه الإجازة/الإذن وإرجاع الأيام أو الدقائق المخصومة إلى رصيد الموظف فوراً.",
      confirmLabel: "إلغاء الإجازة وإرجاع الرصيد · Revoke & Restore",
      tone: "danger",
    });
    if (!ok) return;
    setBusy(true);
    try {
      const batch = writeBatch(db);
      ids.forEach((id) => {
        batch.update(doc(db, "exceptionRequests", id), {
          status: "rejected",
          adminResponse: "تم إلغاء الإجازة المعتمدة وإعادة الرصيد إلى حساب الموظف",
          rejectedAt: serverTimestamp(),
          rejectedBy: adminId(),
          revokedAt: serverTimestamp(),
          revokedBy: adminId(),
        });
        const x = byId(id);
        if ((x?.type === "advance_late" || x?.type === "early_permission" || x?.type === "late") && x.workerId && x.exceptionDate) {
          const isEarly = x.type === "early_permission";
          const suffix = isEarly ? "early" : "late";
          batch.set(
            doc(db, "permissionLedger", `${x.workerId}_${x.exceptionDate}_${suffix}`),
            {
              workerId: x.workerId,
              date: x.exceptionDate,
              kind: isEarly ? "early_leave" : "late",
              status: "reversed",
              covered: false,
              chargedMinutes: 0,
              updatedAt: serverTimestamp(),
            },
            { merge: true },
          );
        }
        if (x?.type === "external_mission") {
          batch.delete(doc(db, "workSessions", `mission_${id}`));
        }
      });
      await batch.commit();
      await syncOvertimeSessionsForIds(ids);
      ids.forEach((id) => {
        const x = byId(id);
        void logActivity({
          action: "rejected",
          entity: "exception",
          entityId: id,
          label: `Revoked approved ${formatExceptionType(x?.type)} · ${x?.workerName ?? "worker"}`,
          detail: "Balance restored to worker",
        });
        if (x?.workerId) {
          void sendExpoPushToWorkers(db, {
            recipientUids: [x.workerId],
            title: "تم إلغاء الإجازة وإعادة الرصيد ↩",
            body: `تم إلغاء "${formatExceptionType(x.type)}" بتاريخ ${x.exceptionDate ?? ""} وإرجاع الرصيد إلى حسابك.`,
            tab: "exceptions",
          });
        }
        notifyRequesterIfOpsAdmin(x, {
          eventType: "staff_exception_rejected",
          title: `↩ تم إلغاء اعتماد طلبك: ${formatExceptionType(x?.type)}`,
          body: `تم إلغاء اعتماد الطلب بتاريخ ${x?.exceptionDate ?? ""} وإرجاع الرصيد إلى حسابك.`,
          urgent: true,
        });
      });
      toast.success("تم إلغاء الإجازة وإرجاع الرصيد للموظف بنجاح");
      setSelected(new Set());
    } catch (err) {
      toast.error("Revoke failed", { description: err instanceof Error ? err.message : undefined });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (requestedIds: string[]) => {
    const ids = requestedIds.filter((id) => !isSelfLockedRequest(byId(id)));
    if (ids.length === 0) {
      toast.warning("Self-action blocked", {
        description: "Only Super Admin can delete your own requests.",
      });
      return;
    }
    const ok = await confirmDialog({
      title: ids.length === 1 ? "Delete this request?" : `Delete ${ids.length} requests?`,
      message: "This permanently removes the request and restores any deducted leave or permission balance.",
      tone: "danger",
    });
    if (!ok) return;
    setBusy(true);
    try {
      const batch = writeBatch(db);
      ids.forEach((id) => {
        batch.delete(doc(db, "exceptionRequests", id));
        const x = byId(id);
        if ((x?.type === "advance_late" || x?.type === "early_permission" || x?.type === "late") && x.workerId && x.exceptionDate) {
          const isEarly = x.type === "early_permission";
          const suffix = isEarly ? "early" : "late";
          batch.set(
            doc(db, "permissionLedger", `${x.workerId}_${x.exceptionDate}_${suffix}`),
            {
              workerId: x.workerId,
              date: x.exceptionDate,
              kind: isEarly ? "early_leave" : "late",
              status: "reversed",
              covered: false,
              chargedMinutes: 0,
              updatedAt: serverTimestamp(),
            },
            { merge: true },
          );
        }
        if (x?.type === "external_mission") {
          batch.delete(doc(db, "workSessions", `mission_${id}`));
        }
      });
      await batch.commit();
      await syncOvertimeSessionsForIds(ids);
      ids.forEach((id) => {
        const x = byId(id);
        void logActivity({ action: "deleted", entity: "exception", entityId: id, label: `${formatExceptionType(x?.type)} · ${x?.workerName ?? "worker"}` });
      });
      toast.success(ids.length === 1 ? "Request deleted & balance restored" : `${ids.length} requests deleted`);
      setSelected(new Set());
    } catch (err) {
      toast.error("Delete failed", { description: err instanceof Error ? err.message : undefined });
    } finally {
      setBusy(false);
    }
  };


  const exportCsv = () => {
    const rows: (string | number)[][] = [["Worker", "Email", "Type", "Late Minutes", "Leave Days", "Start Date", "End Date", "Reason", "Evidence", "Status", "Submitted At", "Admin Response"]];
    for (const e of filtered) {
      rows.push([
        e.workerName || "",
        e.workerEmail || "",
        formatExceptionType(e.type),
        e.lateMinutes ?? "",
        e.leaveDays ?? "",
        e.exceptionDate || "",
        e.endDate || e.exceptionDate || "",
        e.reason || "",
        e.supportingEvidence || "",
        statusOf(e).toUpperCase(),
        formatSubmittedYmd(e.createdAt || e.submittedAt),
        e.adminResponse || "",
      ]);
    }
    downloadCsv(rows, `exception_requests_${cairoYmd()}.csv`);
    toast.success(`Exported ${filtered.length} requests`);
  };

  const tabs: { key: string; label: string; count: number }[] = [
    { key: "pending", label: "Pending", count: counts.pending },
    { key: "approved", label: "Approved", count: counts.approved },
    { key: "rejected", label: "Rejected", count: counts.rejected },
    { key: "", label: "All", count: counts.all },
  ];

  const hasFilters = !!(typeFilter || workerFilter || search || dateFilter !== "all");
  const secondaryFilterCount =
    (typeFilter ? 1 : 0) + (workerFilter ? 1 : 0) + (dateFilter !== "all" ? 1 : 0);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtersRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!filtersOpen) return;
    const onDown = (e: MouseEvent) => {
      if (filtersRef.current && !filtersRef.current.contains(e.target as Node)) {
        setFiltersOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [filtersOpen]);

  const selectedIds = [...selected];
  const selectedPending = selectedIds.filter((id) => statusOf(byId(id) ?? ({} as ExceptionRequest)) === "pending");

  return (
    <div className="space-y-4 pb-24">
      <PageHeader
        title="Exception requests"
        description="Late arrival and absence justifications submitted by workers."
        actions={
          <button type="button" onClick={exportCsv} disabled={!filtered.length} className="brutal-btn-outline normal-case tracking-normal disabled:opacity-50">
            <Svg d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /> Export CSV
          </button>
        }
      />

      {/* Stat strip */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {[
          { label: "Awaiting decision", value: counts.pending, tone: "text-amber-600", ring: "bg-amber-500" },
          { label: "Approved", value: counts.approved, tone: "text-emerald-600", ring: "bg-emerald-500" },
          { label: "Rejected", value: counts.rejected, tone: "text-red-600", ring: "bg-red-500" },
          { label: "Submitted today", value: todayN, tone: "text-zinc-900", ring: "bg-zinc-400" },
        ].map((s) => (
          <div key={s.label} className="ui-card relative overflow-hidden px-4 py-3">
            <span className={`absolute left-0 top-0 h-full w-1 ${s.ring}`} />
            <p className="text-[11px] font-medium text-zinc-500">{s.label}</p>
            <p className={`mt-1 text-2xl font-bold tracking-tight ${s.tone}`}>{loading ? "–" : s.value}</p>
          </div>
        ))}
      </div>

      {/* Tabs + filters */}
      <div className="ui-card">
        <div role="tablist" aria-label="Exception request status" className="flex flex-wrap items-center gap-1 border-b border-zinc-100 px-3 pt-2">
          {tabs.map((t) => (
            <button
              key={t.key || "all"}
              type="button"
              role="tab"
              aria-selected={statusFilter === t.key}
              id={`exceptions-tab-${t.key || "all"}`}
              onClick={() => setStatusFilter(t.key)}
              className={`mft-tab-btn relative flex items-center gap-2 px-3 pb-2.5 pt-1.5 text-[13px] font-medium transition-colors cursor-pointer ${
                statusFilter === t.key ? "text-zinc-900" : "text-zinc-500 hover:text-zinc-800"
              }`}
            >
              {t.label}
              <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${statusFilter === t.key ? "bg-zinc-900 text-white" : "bg-zinc-100 text-zinc-600"}`}>{t.count}</span>
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2 p-3">
          <div className="relative flex-1 min-w-[200px]">
            <Svg d={STATE_ICONS.search} className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
            <input id="exceptions-search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search worker, email or reason…" className="brutal-input pl-9" />
          </div>
          <div className="relative" ref={filtersRef}>
            <button
              type="button"
              aria-expanded={filtersOpen}
              onClick={() => setFiltersOpen((v) => !v)}
              className={`brutal-btn-outline ${secondaryFilterCount > 0 ? "!border-zinc-900 !text-zinc-900" : ""}`}
            >
              <span>Filters</span>
              {secondaryFilterCount > 0 && (
                <span className="rounded-full bg-zinc-900 px-1.5 py-0.5 text-[10px] font-bold text-white">
                  {secondaryFilterCount}
                </span>
              )}
              <span className="text-[10px] opacity-60">▾</span>
            </button>
            {filtersOpen && (
              <div className="absolute right-0 top-full z-40 mt-1.5 w-72 space-y-3 rounded-xl border border-zinc-200 bg-white p-3.5 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
                <div>
                  <label className="mb-1 block text-[11px] font-semibold text-zinc-500">Request Type</label>
                  <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} className="brutal-input w-full text-xs">
                    <option value="">All request types</option>
                    <option value="external_mission">🚗 External Mission (مأمورية خارجية)</option>
                    <option value="late">Late Excuse (استثناء تأخير)</option>
                    <option value="advance_late">Late Permission (إذن تأخير شهري)</option>
                    <option value="early_permission">Early Permission (إذن انصراف مبكر)</option>
                    <option value="absent">Absence</option>
                    <option value="overtime">Overtime</option>
                    <option value="unpaid_leave">Unpaid Leave (إجازة بدون مرتب)</option>
                    <option value="annual_leave">Annual Leave (سنوية)</option>
                    <option value="sick_leave">Sick Leave (مرضية)</option>
                    <option value="emergency_leave">Emergency Leave (عارضة)</option>
                    <option value="advance_request">Salary Advance (سلفة)</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-semibold text-zinc-500">Time Range</label>
                  <select value={dateFilter} onChange={(e) => setDateFilter(e.target.value)} className="brutal-input w-full text-xs">
                    <option value="all">All time</option>
                    <option value="today">Today</option>
                    <option value="week">Last 7 days</option>
                    <option value="month">Last 30 days</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-semibold text-zinc-500">Worker</label>
                  <select value={workerFilter} onChange={(e) => setWorkerFilter(e.target.value)} className="brutal-input w-full text-xs">
                    <option value="">All workers</option>
                    {workerOptions.map(([id, name]) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                </div>
                {secondaryFilterCount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setTypeFilter("");
                      setWorkerFilter("");
                      setDateFilter("all");
                    }}
                    className="w-full rounded-lg border border-zinc-200 py-1.5 text-xs font-semibold text-red-600 hover:bg-red-50 cursor-pointer"
                  >
                    Clear filters
                  </button>
                )}
              </div>
            )}
          </div>
          {hasFilters && (
            <button
              type="button"
              onClick={() => {
                setTypeFilter("");
                setWorkerFilter("");
                setSearch("");
                setDateFilter("all");
              }}
              className="px-2 text-xs font-semibold text-red-600 hover:underline cursor-pointer"
            >
              Reset
            </button>
          )}
        </div>
        {filtered.length > 0 && (
          <label className="flex cursor-pointer items-center gap-3 rounded-b-2xl border-t border-zinc-100 bg-zinc-50 px-4 py-2 text-xs text-zinc-600">
            <input type="checkbox" className="mft-check" checked={allSelected} onChange={toggleAll} />
            Select all {filtered.length} shown
          </label>
        )}
      </div>

      {/* List */}
      {loading ? (
        <div className="ui-card">
          <SkeletonRows rows={5} cols={3} />
        </div>
      ) : filtered.length === 0 ? (
        <div className="ui-card">
          {statusFilter === "pending" && !hasFilters ? (
            <EmptyState icon={STATE_ICONS.check} title="All caught up" description="There are no exception requests waiting for a decision." />
          ) : (
            <EmptyState icon={ICONS.exceptions} title="No requests match" description="Try another tab or clear your filters." />
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {filtered.map((e) => {
            const st = statusOf(e);
            const isSel = selected.has(e.id);
            const selfLocked = isSelfLockedRequest(e);
            const isLeaveReq = ["annual_leave", "unpaid_leave", "sick_leave", "emergency_leave"].includes(e.type || "");
            const startStr = e.exceptionDate || "unspecified date";
            const endStr = e.endDate || startStr;
            return (
              <article key={e.id} className={`ui-card overflow-hidden transition-all ${isSel ? "ring-2 ring-red-500/40" : ""}`}>
                <div className="flex items-start gap-4 p-5">
                  <input
                    type="checkbox"
                    className="mft-check mt-1 disabled:opacity-40"
                    checked={isSel}
                    disabled={selfLocked}
                    onChange={() => !selfLocked && toggle(e.id)}
                    aria-label={`Select request from ${e.workerName}`}
                  />
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-zinc-100 text-xs font-bold text-zinc-600">
                    {(e.workerName || "?")
                      .split(" ")
                      .map((p) => p[0])
                      .join("")
                      .slice(0, 2)
                      .toUpperCase()}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-zinc-900">{e.workerName || "Unknown worker"}</h3>
                      {(() => {
                        const reqStaffRole = resolveRequesterStaffRole(e);
                        if (!reqStaffRole) return null;
                        return (
                          <span
                            className={`rounded-md border px-2 py-0.5 text-[10px] font-bold ${
                              reqStaffRole === "hr_admin"
                                ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                                : "border-sky-200 bg-sky-50 text-sky-700"
                            }`}
                          >
                            {getStaffRoleBadgeLabel(reqStaffRole)}
                          </span>
                        );
                      })()}
                      <span className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                        e.type === "external_mission"
                          ? "border-purple-300 bg-purple-50 text-purple-900 font-bold"
                          : e.type === "absent"
                            ? "border-violet-200 bg-violet-50 text-violet-700"
                            : e.type === "overtime"
                              ? "border-blue-200 bg-blue-50 text-blue-700"
                              : e.type === "advance_request"
                                ? "border-amber-300 bg-amber-50 text-amber-900 font-bold"
                                : e.type === "advance_late" || e.type === "early_permission"
                                  ? "border-sky-300 bg-sky-50 text-sky-900 font-semibold"
                                  : isLeaveReq
                                    ? "border-emerald-200 bg-emerald-50 text-emerald-800 font-semibold"
                                    : "border-orange-200 bg-orange-50 text-orange-700"
                      }`}>
                        {formatExceptionType(e.type)}
                        {e.type === "external_mission"
                          ? ` · ${e.missionHours || Math.round(((e.lateMinutes || 60) / 60) * 10) / 10} ساعة (Hours)`
                          : ""}
                        {(e.type === "late" || e.type === "advance_late" || e.type === "early_permission") && e.lateMinutes != null ? ` · ${e.lateMinutes} min` : ""}
                        {e.type === "overtime" && e.lateMinutes != null ? ` · +${e.lateMinutes} min` : ""}
                        {isLeaveReq ? ` · ${Number(e.leaveDays) > 0 ? e.leaveDays : 1}d` : ""}
                        {e.type === "advance_request" && e.requestedAmount != null ? ` · $${e.requestedAmount}` : ""}
                      </span>
                      <span className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold capitalize ${STATUS_STYLE[st] ?? STATUS_STYLE.pending}`}>{st}</span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-zinc-600">
                      {e.workerEmail && <span>{e.workerEmail}</span>}
                      <span className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-semibold text-zinc-800" dir="rtl">
                        {isLeaveReq
                          ? `📅 فترة الإجازة: من ${startStr} إلى ${endStr} (${Number(e.leaveDays) > 0 ? e.leaveDays : 1} يوم)`
                          : e.type === "external_mission"
                            ? `🚗 مأمورية ليوم: ${startStr} — المدة المطلوبة: ${e.missionHours || Math.round(((e.lateMinutes || 60) / 60) * 10) / 10} ساعة`
                            : `📅 تاريخ الطلب: ${startStr}`}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-md border border-sky-200 bg-sky-50 px-2 py-0.5 font-semibold text-sky-800" dir="rtl">
                        📩 تاريخ تقديم الطلب: <span dir="ltr">{formatSubmittedYmd(e.createdAt || e.submittedAt)}</span>
                        {timeAgo(e.createdAt || e.submittedAt) ? ` (${timeAgo(e.createdAt || e.submittedAt)})` : ""}
                      </span>
                      {e.workerLat != null && e.workerLng != null && (
                        <a
                          href={`https://www.google.com/maps?q=${e.workerLat},${e.workerLng}`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 rounded-md border border-purple-200 bg-purple-50 px-2 py-0.5 font-bold text-purple-800 hover:bg-purple-100"
                          dir="rtl"
                        >
                          📍 موقع الموظف وقت الطلب
                          {e.distanceMeters != null && e.nearestLocationName
                            ? ` (يبعد ${e.distanceMeters}م عن ${e.nearestLocationName})`
                            : " (فتح على الخريطة)"}
                        </a>
                      )}
                    </div>

                    <p className="mt-3 whitespace-pre-wrap rounded-lg bg-zinc-50 px-3 py-2.5 text-[13px] leading-relaxed text-zinc-800">{e.reason || <span className="italic text-zinc-400">No written reason provided</span>}</p>

                    <ExceptionPolicyInsight
                      req={e}
                      worker={e.workerId ? workersById.get(e.workerId) : undefined}
                      all={items}
                      cfg={policyCfg}
                      defaultHourlyRate={hrSettings.defaultHourlyRate || 31.25}
                      policyEffectiveFrom={hrSettings.policy2026EffectiveFrom}
                      ledger={ledger}
                      monthStartDay={hrSettings.monthStartDay}
                    />

                    {(e.screenshotUrl || e.supportingEvidence) && (() => {
                      const imgSrc =
                        e.screenshotUrl ||
                        (e.supportingEvidence?.startsWith("data:image/") ? e.supportingEvidence : null);
                      if (imgSrc) {
                        return (
                          <div className="mt-3 rounded-xl border-2 border-purple-200 bg-purple-50/40 p-3" dir="rtl">
                            <div className="flex items-center justify-between gap-2 mb-2">
                              <span className="text-xs font-bold text-purple-900">
                                📸 سكرين شوت المأمورية المرفق (اضغط للتكبير):
                              </span>
                              <button
                                type="button"
                                onClick={() => setPreviewScreenshot(imgSrc)}
                                className="rounded bg-purple-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-purple-700 cursor-pointer"
                              >
                                🔍 عرض بالحجم الكامل
                              </button>
                            </div>
                            <button
                              type="button"
                              onClick={() => setPreviewScreenshot(imgSrc)}
                              className="block overflow-hidden rounded-lg border border-purple-300 bg-white shadow-xs hover:opacity-95 cursor-pointer"
                            >
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                src={imgSrc}
                                alt="Mission screenshot"
                                className="max-h-56 w-auto object-contain"
                              />
                            </button>
                          </div>
                        );
                      }
                      return (
                        <div className="mt-2 text-xs">
                          {e.supportingEvidence!.startsWith("http") ? (
                            <a href={e.supportingEvidence} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 font-medium text-red-600 hover:underline">
                              <Svg d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13" className="h-3.5 w-3.5" />
                              View attached evidence
                            </a>
                          ) : (
                            <p className="break-all text-zinc-600">
                              <span className="font-medium">Evidence:</span> {e.supportingEvidence}
                            </p>
                          )}
                        </div>
                      );
                    })()}

                    {e.adminResponse && (
                      <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5">
                        <p className="text-[11px] font-semibold text-amber-700">Admin response</p>
                        <p className="mt-0.5 whitespace-pre-wrap text-[13px] text-zinc-800">{e.adminResponse}</p>
                        {e.responseBy && (
                          <p className="mt-1 text-[10px] text-zinc-500">
                            {e.responseBy} · {formatTs(e.responseAt)}
                          </p>
                        )}
                      </div>
                    )}

                    {(e.approvedAt || e.rejectedAt) && (
                      <p className="mt-2 text-[11px] text-zinc-400">
                        {e.approvedAt && `Approved ${formatTs(e.approvedAt)} by ${e.approvedBy || "admin"}`}
                        {e.rejectedAt && `Rejected ${formatTs(e.rejectedAt)} by ${e.rejectedBy || "admin"}`}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t border-zinc-100 bg-zinc-50 px-5 py-2.5">
                  {selfLocked ? (
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800">
                      <Svg d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" className="h-3.5 w-3.5" />
                      Requires Super Admin approval
                    </span>
                  ) : (
                    <>
                      {st === "pending" && (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void approve([e.id])}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
                          >
                            <Svg d="M5 13l4 4L19 7" className="h-3.5 w-3.5" /> Approve
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => openRejectModal([e.id], e.workerName || "Worker")}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-600 transition-colors hover:bg-red-50 disabled:opacity-50 cursor-pointer"
                          >
                            <Svg d="M6 18L18 6M6 6l12 12" className="h-3.5 w-3.5" /> Reject
                          </button>
                        </>
                      )}
                      {st === "approved" && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void revokeApproved([e.id])}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 bg-red-50 px-3 py-1.5 text-xs font-bold text-red-700 transition-colors hover:bg-red-600 hover:text-white disabled:opacity-50 cursor-pointer"
                        >
                          <Svg d="M3 10h10a5 5 0 015 5v2M3 10l4-4M3 10l4 4" className="h-3.5 w-3.5" />
                          {isLeaveReq
                            ? "إلغاء الإجازة وإرجاع الرصيد · Revoke & Restore Leave"
                            : "إلغاء الاعتماد وإرجاع الرصيد · Revoke Approval"}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => openResponseModal(e.id, e.workerName || "Worker")}
                        className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-zinc-600 transition-colors hover:bg-white hover:text-zinc-900 cursor-pointer"
                      >
                        <Svg d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" className="h-3.5 w-3.5" />
                        {e.adminResponse ? "Edit note" : "Add note"}
                      </button>
                      <button
                        type="button"
                        onClick={() => void remove([e.id])}
                        className="ml-auto inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600 cursor-pointer"
                        aria-label="Delete request"
                      >
                        <Svg d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" className="h-3.5 w-3.5" />
                      </button>
                    </>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      <BulkBar count={selected.size} onClear={() => setSelected(new Set())}>
        <BulkButton tone="success" disabled={busy || selectedPending.length === 0} onClick={() => void approve(selectedPending)}>
          Approve{selectedPending.length && selectedPending.length !== selected.size ? ` ${selectedPending.length} pending` : ""}
        </BulkButton>
        <BulkButton disabled={busy || selectedPending.length === 0} onClick={() => openRejectModal(selectedPending, `${selectedPending.length} workers`)}>
          Reject
        </BulkButton>
        <BulkButton tone="danger" disabled={busy} onClick={() => void remove(selectedIds)}>
          Delete
        </BulkButton>
      </BulkBar>

      {/* Response / Rejection Modal */}
      {responseModal && (
        <ModalPortal onClose={() => setResponseModal(null)}>
          <div className="fixed inset-0 z-[120] flex items-center justify-center bg-zinc-950/45 p-4 backdrop-blur-[2px] animate-fade-in" onMouseDown={(ev) => ev.target === ev.currentTarget && setResponseModal(null)}>
            <div className="w-full max-w-md rounded-2xl border border-zinc-200 bg-white p-6 animate-scale-in" style={{ boxShadow: "var(--mft-shadow-lg)" }}>
              <div className="mb-1 flex items-start justify-between">
                <h3 className="text-base font-semibold text-zinc-900">
                  {responseModal.mode === "reject" ? (responseModal.ids.length > 1 ? `Reject ${responseModal.ids.length} requests` : "Reject request") : "Response note"}
                </h3>
                <button type="button" onClick={() => setResponseModal(null)} className="rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 cursor-pointer" aria-label="Close">
                  <Svg d="M6 18L18 6M6 6l12 12" />
                </button>
              </div>
              <p className="text-sm text-zinc-500">
                {responseModal.mode === "reject" ? "The worker will see this request as rejected." : "Visible to"} <span className="font-medium text-zinc-800">{responseModal.workerName}</span>
              </p>
              <form onSubmit={submitModalAction} className="mt-4 space-y-4">
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-zinc-700">{responseModal.mode === "reject" ? "Reason (optional)" : "Message"}</label>
                  <textarea
                    rows={4}
                    autoFocus
                    required={responseModal.mode === "response"}
                    value={modalText}
                    onChange={(ev) => setModalText(ev.target.value)}
                    placeholder={responseModal.mode === "reject" ? "e.g. No supporting evidence was provided" : "Write a note for the worker…"}
                    className="brutal-input resize-y"
                  />
                </div>
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setResponseModal(null)} className="brutal-btn-outline normal-case tracking-normal">
                    Cancel
                  </button>
                  <button type="submit" disabled={busy} className={`inline-flex items-center rounded-lg px-4 py-2 text-xs font-semibold text-white transition-colors disabled:opacity-50 cursor-pointer ${responseModal.mode === "reject" ? "bg-red-600 hover:bg-red-700" : "bg-zinc-900 hover:bg-zinc-800"}`}>
                    {busy ? "Saving…" : responseModal.mode === "reject" ? "Reject" : "Save note"}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Full-Size Mission Screenshot Lightbox */}
      {previewScreenshot && (
        <ModalPortal onClose={() => setPreviewScreenshot(null)}>
          <div
            className="fixed inset-0 z-[130] flex items-center justify-center bg-black/85 p-4 backdrop-blur-xs animate-fade-in"
            onClick={() => setPreviewScreenshot(null)}
          >
            <div
              className="relative max-h-[92vh] max-w-4xl overflow-auto rounded-2xl bg-zinc-900 p-3 shadow-2xl"
              onClick={(ev) => ev.stopPropagation()}
            >
              <div className="mb-2 flex items-center justify-between px-2 text-white">
                <span className="text-xs font-bold">📸 سكرين شوت المأمورية الخارجية · External Mission Proof</span>
                <button
                  type="button"
                  onClick={() => setPreviewScreenshot(null)}
                  className="rounded-lg bg-red-600 px-3 py-1 text-xs font-bold text-white hover:bg-red-700 cursor-pointer"
                >
                  ✕ إغلاق
                </button>
              </div>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={previewScreenshot}
                alt="Mission Screenshot Full"
                className="mx-auto max-h-[82vh] w-auto rounded-lg object-contain"
              />
            </div>
          </div>
        </ModalPortal>
      )}
    </div>
  );
}
