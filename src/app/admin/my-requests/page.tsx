"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { onAuthStateChanged } from "firebase/auth";
import { auth, db } from "@/lib/firebase";
import { cairoYmd } from "@/lib/admin/cairoTime";
import { DEFAULT_HR_SETTINGS, type HolidayItem, type HrSettings, type PayrollAdjustment } from "@/lib/admin/hrReports";
import { policyConfigFromSettings, type PermissionLedgerEntry } from "@/lib/admin/hrPolicy2026";
import { subscribeHolidays, subscribeHrSettings } from "@/lib/admin/hrSettings";
import { formatAdminDisplayName, resolveAdminRole, type AdminRole } from "@/lib/admin/nav";
import { isStaffShiftRole } from "@/lib/admin/staffShiftLifecycle";
import { useUrlState } from "@/lib/admin/useUrlState";
import { PageHeader, SkeletonRows } from "@/components/admin/ui/States";
import StaffPermissionLeaveOverview from "@/components/admin/self-service/StaffPermissionLeaveOverview";
import StaffRequestsPanel from "@/components/admin/self-service/StaffRequestsPanel";
import StaffMissionPanel from "@/components/admin/self-service/StaffMissionPanel";
import StaffExpensesPanel from "@/components/admin/self-service/StaffExpensesPanel";
import {
  computeStaffLeaveBalance,
  computeStaffPermissionUsage,
  resolveStaffCycleYmdRange,
  STAFF_REQUEST_FORM_TYPES,
  subscribeOwnExceptions,
  subscribeOwnPayrollAdjustments,
  subscribeOwnPermissionLedger,
  subscribeOwnReimbursements,
  subscribeOwnWorkerProfile,
  type StaffExceptionRecord,
  type StaffExceptionType,
  type StaffReimbursementRecord,
  type StaffWorkerProfile,
} from "@/lib/admin/staffSelfService";

type SelfServiceTab = "requests" | "mission" | "expenses";

const TABS: { id: SelfServiceTab; labelAr: string; labelEn: string }[] = [
  { id: "requests", labelAr: "الأذونات والإجازات والطلبات", labelEn: "Permissions & Leave" },
  { id: "mission", labelAr: "المأموريات الخارجية", labelEn: "External Mission" },
  { id: "expenses", labelAr: "المصروفات والمواصلات", labelEn: "Expenses & Rides" },
];

export default function MyRequestsPage() {
  const [authState, setAuthState] = useState<{
    uid: string;
    email: string;
    name: string;
    role: AdminRole;
  } | null>(null);
  const [authReady, setAuthReady] = useState(false);

  const [tabParam, setTabParam] = useUrlState("tab", "requests");
  const [typeParam, setTypeParam] = useUrlState("type", "");

  const activeTab: SelfServiceTab =
    tabParam === "mission" || tabParam === "expenses" ? tabParam : "requests";
  const initialRequestType = useMemo<Exclude<StaffExceptionType, "external_mission"> | undefined>(
    () =>
      STAFF_REQUEST_FORM_TYPES.includes(typeParam as Exclude<StaffExceptionType, "external_mission">)
        ? (typeParam as Exclude<StaffExceptionType, "external_mission">)
        : undefined,
    [typeParam],
  );

  const [hrSettings, setHrSettings] = useState<HrSettings>(DEFAULT_HR_SETTINGS);
  const [holidays, setHolidays] = useState<HolidayItem[]>([]);
  const [ledger, setLedger] = useState<PermissionLedgerEntry[]>([]);
  const [exceptions, setExceptions] = useState<StaffExceptionRecord[]>([]);
  const [reimbursements, setReimbursements] = useState<StaffReimbursementRecord[]>([]);
  const [adjustments, setAdjustments] = useState<PayrollAdjustment[]>([]);
  const [workerProfile, setWorkerProfile] = useState<StaffWorkerProfile | null>(null);

  useEffect(() => {
    let active = true;
    const unsub = onAuthStateChanged(auth, (u) => {
      if (!u) {
        if (active) {
          setAuthState(null);
          setAuthReady(true);
        }
        return;
      }
      void u
        .getIdTokenResult()
        .then((res) => {
          if (!active) return;
          const role = resolveAdminRole(u.email, res.claims);
          if (!role) {
            setAuthState(null);
            setAuthReady(true);
            return;
          }
          const cleanEmail = (u.email || "").trim().toLowerCase();
          setAuthState({
            uid: u.uid,
            email: cleanEmail,
            name: formatAdminDisplayName(cleanEmail, u.displayName),
            role,
          });
          setAuthReady(true);
        })
        .catch(() => {
          if (active) {
            setAuthState(null);
            setAuthReady(true);
          }
        });
    });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  useEffect(() => subscribeHrSettings(setHrSettings), []);
  useEffect(() => subscribeHolidays(setHolidays), []);

  const staffUid = authState && isStaffShiftRole(authState.role) ? authState.uid : "";

  useEffect(() => {
    if (!staffUid) return;
    const u1 = subscribeOwnPermissionLedger(staffUid, setLedger, db);
    const u2 = subscribeOwnExceptions(staffUid, setExceptions, db);
    const u3 = subscribeOwnReimbursements(staffUid, setReimbursements, db);
    const u4 = subscribeOwnPayrollAdjustments(staffUid, setAdjustments, db);
    const u5 = subscribeOwnWorkerProfile(staffUid, setWorkerProfile, db);
    return () => {
      u1();
      u2();
      u3();
      u4();
      u5();
    };
  }, [staffUid]);

  const todayCairoYmd = cairoYmd();
  const policyCfg = useMemo(() => policyConfigFromSettings(hrSettings), [hrSettings]);
  const cycleInfo = useMemo(
    () => resolveStaffCycleYmdRange(new Date(), hrSettings.monthStartDay),
    [hrSettings.monthStartDay],
  );
  const cycleRange = useMemo(
    () => ({ startYmd: cycleInfo.startYmd, endYmd: cycleInfo.endYmd }),
    [cycleInfo.startYmd, cycleInfo.endYmd],
  );
  const usage = useMemo(
    () => computeStaffPermissionUsage(ledger, exceptions, cycleRange, policyCfg, todayCairoYmd),
    [ledger, exceptions, cycleRange, policyCfg, todayCairoYmd],
  );
  const leaveAccrual = useMemo(
    () =>
      computeStaffLeaveBalance(
        workerProfile,
        exceptions,
        hrSettings.weekendDays || [5, 6],
        holidays,
        policyCfg,
        hrSettings.policy2026EffectiveFrom,
      ),
    [
      workerProfile,
      exceptions,
      hrSettings.weekendDays,
      holidays,
      policyCfg,
      hrSettings.policy2026EffectiveFrom,
    ],
  );

  if (!authReady || !authState) {
    return (
      <div className="space-y-4">
        <PageHeader title="طلباتي وأذوناتي · My Requests" description="Loading your self-service HR workspace..." />
        <div className="ui-card">
          <SkeletonRows rows={5} cols={3} />
        </div>
      </div>
    );
  }

  if (!isStaffShiftRole(authState.role)) {
    return (
      <div className="space-y-4 pb-16">
        <PageHeader
          title="طلباتي وأذوناتي · Staff Self-Service"
          description="Dedicated self-service HR portal for Account Managers & HR Staff."
        />
        <div className="ui-card space-y-3 p-6">
          <p className="text-sm font-semibold text-zinc-900">
            Super Admin Review View
          </p>
          <p className="text-xs leading-relaxed text-zinc-600">
            Account Managers and HR Staff use this page to submit their own monthly permissions, leaves, external missions, overtime, and expense reimbursements. As Super Admin, you review and approve all submitted requests from the Exceptions and Reimbursements pages.
          </p>
          <div className="flex flex-wrap gap-2 pt-1">
            <Link href="/admin/exceptions" className="brutal-btn normal-case tracking-normal">
              Review Exceptions &amp; Leaves
            </Link>
            <Link href="/admin/reimbursements" className="brutal-btn-outline normal-case tracking-normal">
              Review Reimbursements
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const pendingExCount = exceptions.filter(
    (e) => e.type !== "external_mission" && (!e.status || e.status === "pending"),
  ).length;
  const pendingMissionCount = exceptions.filter(
    (e) => e.type === "external_mission" && (!e.status || e.status === "pending"),
  ).length;
  const pendingExpenseCount = reimbursements.filter(
    (r) => r.stage === "pre_approval" || r.stage === "review" || r.stage === "pending_invoice",
  ).length;

  const handleQuickSelect = (nextTab: SelfServiceTab, requestType?: StaffExceptionType) => {
    setTabParam(nextTab);
    if (requestType && requestType !== "external_mission") {
      setTypeParam(requestType);
    } else {
      setTypeParam("");
    }
  };

  return (
    <div className="space-y-5 pb-20">
      <PageHeader
        title="طلباتي وأذوناتي · My Requests & Expenses"
        description={`مرحباً ${authState.name} — قدّم الأذونات الشهرية، الإجازات، المأموريات الخارجية، وطلبات المصروفات وفق لائحة HR-POL-2026.`}
      />

      <StaffPermissionLeaveOverview
        cfg={policyCfg}
        cycleLabel={cycleInfo.label}
        usage={usage}
        leaveAccrual={leaveAccrual}
        exceptions={exceptions}
        reimbursements={reimbursements}
        todayCairoYmd={todayCairoYmd}
        onQuickSelectTab={handleQuickSelect}
      />

      {/* Tab Navigation */}
      <div className="ui-card overflow-hidden">
        <div
          role="tablist"
          aria-label="أقسام طلباتي"
          className="flex flex-wrap items-center gap-1 border-b border-zinc-100 px-3 pt-2"
          dir="rtl"
        >
          {TABS.map((t) => {
            const count =
              t.id === "requests"
                ? pendingExCount
                : t.id === "mission"
                  ? pendingMissionCount
                  : pendingExpenseCount;
            const selected = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={selected}
                id={`my-requests-tab-${t.id}`}
                onClick={() => handleQuickSelect(t.id)}
                className={`relative flex cursor-pointer items-center gap-2 px-3.5 pb-2.5 pt-2 text-xs font-bold transition-colors ${
                  selected
                    ? "border-b-2 border-red-600 text-zinc-900"
                    : "text-zinc-500 hover:text-zinc-800"
                }`}
              >
                <span>{t.labelAr}</span>
                <span className="hidden text-[11px] font-medium text-zinc-400 sm:inline">
                  ({t.labelEn})
                </span>
                {count > 0 && (
                  <span className="rounded-full bg-amber-100 px-1.5 py-0.5 font-code text-[10px] font-bold text-amber-800">
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {activeTab === "requests" && (
        <StaffRequestsPanel
          key={initialRequestType ?? "default"}
          db={db}
          uid={authState.uid}
          workerName={authState.name}
          workerEmail={authState.email}
          staffRole={authState.role}
          todayCairoYmd={todayCairoYmd}
          cycleRange={cycleRange}
          hrSettings={hrSettings}
          holidays={holidays}
          policyCfg={policyCfg}
          usage={usage}
          leaveAccrual={leaveAccrual}
          ledger={ledger}
          exceptions={exceptions}
          adjustments={adjustments}
          workerProfile={workerProfile}
          initialType={initialRequestType}
        />
      )}

      {activeTab === "mission" && (
        <StaffMissionPanel
          db={db}
          uid={authState.uid}
          workerName={authState.name}
          workerEmail={authState.email}
          staffRole={authState.role}
          todayCairoYmd={todayCairoYmd}
          exceptions={exceptions}
        />
      )}

      {activeTab === "expenses" && (
        <StaffExpensesPanel
          db={db}
          uid={authState.uid}
          workerName={authState.name}
          workerEmail={authState.email}
          staffRole={authState.role}
          todayCairoYmd={todayCairoYmd}
          reimbursements={reimbursements}
          policyCfg={policyCfg}
        />
      )}
    </div>
  );
}
