"use client";

import { useEffect, useMemo, useState, useCallback } from "react";
import {
  collection,
  onSnapshot,
  addDoc,
  deleteDoc,
  doc,
  serverTimestamp,
} from "firebase/firestore";
import { onAuthStateChanged } from "firebase/auth";
import { auth, db } from "@/lib/firebase";
import { downloadCsv } from "@/lib/admin/csv";
import { DEPARTMENTS } from "@/lib/admin/constants";
import { sessionHours } from "@/lib/admin/workTime";
import { cairoYmd } from "@/lib/admin/cairoTime";
import {
  type SessionForHr,
  type HrSettings,
  type HolidayItem,
  type PayrollAdjustment,
  DEFAULT_HR_SETTINGS,
  computeDailyOfficePin,
  computePayrollForWorker,
  formatDepartment,
  formatEmploymentType,
  getPayrollCycleRange,
  getHrDateRange,
  isDateHoliday,
  isLateTodayHtml,
  performanceRating,
  productivityScore,
  sessionDateYmd,
  workerSessionsInRange,
} from "@/lib/admin/hrReports";
import {
  subscribeHrSettings,
  subscribeHolidays,
  subscribePayrollAdjustments,
  deletePayrollAdjustment,
  subscribePayrollCycles,
  setPayrollCycleStatus,
  subscribePermissionLedger,
  subscribeApprovedPolicyRequests,
  mergeLedgerWithApprovedRequests,
  subscribeReimbursements,
  type PayrollCycleRecord,
  type PermissionLedgerDoc,
  type ApprovedRequestRow,
  type ReimbursementDoc,
} from "@/lib/admin/hrSettings";
import { effectiveLeaveDaysForRequest, ymd as localYmd } from "@/lib/admin/hrPolicy2026";
import { useHrLang } from "@/lib/admin/hrI18n";
import Link from "next/link";
import { toast, confirmDialog } from "@/lib/admin/feedback";
import { logActivity } from "@/lib/admin/activity";
import { sendExpoPushToWorkers } from "@/lib/chatNotifications";
import { notifyAdmins } from "@/lib/adminNotifications";
import { useUrlState } from "@/lib/admin/useUrlState";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import HrPolicyModal from "@/components/admin/hr/HrPolicyModal";
import HrHolidaysManager from "@/components/admin/hr/HrHolidaysManager";
import HrPayslipModal from "@/components/admin/hr/HrPayslipModal";
import HrAdjustmentModal, { type AdjustmentKind } from "@/components/admin/hr/HrAdjustmentModal";
import HrDateRangeSelector from "@/components/admin/hr/HrDateRangeSelector";
import HrExcuseModal from "@/components/admin/hr/HrExcuseModal";
import HrComplianceView from "@/components/admin/hr/HrComplianceView";
import WorkerLeaveProfileCard from "@/components/admin/hr/WorkerLeaveProfileCard";
import HrDisciplinaryCatalog from "@/components/admin/hr/HrDisciplinaryCatalog";
import { DISCIPLINARY_RULES } from "@/lib/admin/hrDisciplinary";
import TodayTab, { type TodayFilter } from "@/components/admin/hr/tabs/TodayTab";
import PayrollTab from "@/components/admin/hr/tabs/PayrollTab";
import TeamTab from "@/components/admin/hr/tabs/TeamTab";
import AlertsTab from "@/components/admin/hr/tabs/AlertsTab";
import SendAlertModal from "@/components/admin/hr/SendAlertModal";
import WorkerOnboardModal from "@/components/admin/hr/WorkerOnboardModal";
import Worker360Drawer, { type Worker360Tab } from "@/components/admin/hr/Worker360Drawer";
import { useHrData } from "@/lib/admin/useHrData";
import type { Worker } from "@/lib/admin/hrPageTypes";
import { assignedIds, SvgI, workerName } from "@/components/admin/hr/hrPageUtils";

const HR_NAV_TABS = [
  {
    key: "overview",
    ar: "حضور اليوم والطلبات",
    en: "Live Ops & Inbox",
    icon: "M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z",
  },
  {
    key: "people",
    ar: "الفريق والإجازات والأذونات",
    en: "People & Leave",
    icon: "M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z",
  },
  {
    key: "payroll",
    ar: "الرواتب والجزاءات",
    en: "Payroll & Rules",
    icon: "M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z",
  },
  {
    key: "settings",
    ar: "العطلات والتنبيهات",
    en: "Holidays & Notices",
    icon: "M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z",
  },
];

export default function AdminHRPage() {
  const { isAr, dir, toggleLang, t } = useHrLang();

  const [refreshTick, setRefreshTick] = useState(0);
  const [hrActionsOpen, setHrActionsOpen] = useState(false);

  // Modals
  const [sendOpen, setSendOpen] = useState(false);

  const [policyModalOpen, setPolicyModalOpen] = useState(false);

  const [adjustmentModalOpen, setAdjustmentModalOpen] = useState(false);

  const [adjustmentWorkerId, setAdjustmentWorkerId] = useState<string | undefined>(undefined);

  const [adjustmentInitialType, setAdjustmentInitialType] = useState<AdjustmentKind>("bonus");

  const [excuseModalWorker, setExcuseModalWorker] = useState<Worker | null>(null);

  const [payslipModalWorker, setPayslipModalWorker] = useState<Worker | null>(null);

  const [dashboardWorker, setDashboardWorker] = useState<Worker | null>(null);
  const [dashboardTab, setDashboardTab] = useState<Worker360Tab>("overview");

  const [onboardModalWorker, setOnboardModalWorker] = useState<Worker | null>(null);

  const openWorkerDashboard = (w: Worker, tab: Worker360Tab = "overview") => {
    setDashboardTab(tab);
    setDashboardWorker(w);
  };

  const openAdjustmentFor = (workerId?: string, kind: AdjustmentKind = "bonus") => {
    setAdjustmentWorkerId(workerId);
    setAdjustmentInitialType(kind);
    setAdjustmentModalOpen(true);
  };

  // Navigation & Search State (4 pillars + backwards-compatible deep-link mapping)
  const [section, setSection] = useUrlState("tab", "overview");
  const [subTab, setSubTab] = useUrlState("sub", "");
  const activePillar: "overview" | "people" | "payroll" | "settings" =
    section === "people" || section === "compliance" || section === "team"
      ? "people"
      : section === "payroll" || section === "disciplinary"
        ? "payroll"
        : section === "settings" || section === "holidays" || section === "alerts"
          ? "settings"
          : "overview";
  const peopleSub: "compliance" | "team" =
    subTab === "team" || section === "team" ? "team" : "compliance";
  const payrollSub: "sheet" | "disciplinary" =
    subTab === "disciplinary" || section === "disciplinary" ? "disciplinary" : "sheet";
  const settingsSub: "holidays" | "alerts" =
    subTab === "alerts" || section === "alerts" ? "alerts" : "holidays";

  const [todayFilter, setTodayFilter] = useState<"all" | "present" | "absent" | "late" | "overtime">("all");

  // Date Range and Cycle Selection State
  const [rangeKey, setRangeKey] = useState<string>("cycle");

  const [customStart, setCustomStart] = useState<Date>(() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return d;
  });

  const [customEnd, setCustomEnd] = useState<Date>(() => new Date());

  const {
    adminEmail,
    workers,
    sessions,
    tasks,
    alerts,
    settings,
    holidays,
    adjustments,
    cycleRecords,
    ledger,
    approvedRequests,
    reimbursements,
    effectiveLedger,
    approved,
    today,
    liveNowMs,
    activeCycle,
    activePeriod,
    currentCycleId,
    currentCycleStatus,
    todayHoliday,
    todaysSessions,
    staffTodaysSessions,
    presentWorkerIds,
    activeShiftWorkerIds,
    lateWorkerIds,
    overtimeWorkerIds,
    approvedOtByKey,
    approvedTodayOtByWorker,
    hrSummary,
    workerTaskStats,
    policyInputsFor,
    payrollTableData,
    payrollTotals,
    missingHireCount,
    pendingExpensesCount,
    pendingExceptionsCount,
    staleUnclosedSessionsCount,
  } = useHrData({ refreshTick, rangeKey, customStart, customEnd });

  const totalInboxCount =
    pendingExceptionsCount + pendingExpensesCount + staleUnclosedSessionsCount;

  const handleRemoveAdjustment = async (adj: PayrollAdjustment, workerDisplayName?: string) => {
    if (!adj.id) return;
    const typeAr =
      adj.type === "bonus"
        ? "البونص / المكافأة"
        : adj.type === "deduction"
          ? "الخصم الإداري"
          : adj.type === "allowance"
            ? "البدل"
            : "السلفة";
    const ok = await confirmDialog({
      title: t(`حذف ${typeAr} (${adj.amount} ج.م)؟`, `Remove ${adj.type} (EGP ${adj.amount})?`),
      message: t(
        `هل تريد إزالة ${typeAr} بقيمة ${adj.amount} ج.م (${adj.reason || "—"}) من شيت الرواتب فوراً؟`,
        `Remove this ${adj.type} of EGP ${adj.amount} ("${adj.reason || "—"}") from the Payroll Sheet immediately?`,
      ),
      confirmLabel: t("شيل من شيت الرواتب 🗑️", "Remove from Payroll 🗑️"),
      tone: "danger",
    });
    if (!ok) return;
    try {
      await deletePayrollAdjustment(adj.id);
      if (adj.workerId) {
        void sendExpoPushToWorkers(db, {
          recipientUids: [adj.workerId],
          title: `↩ تم إلغاء ${typeAr}`,
          body: `تم إزالة ${typeAr} بقيمة ${adj.amount} ج.م من شيت الرواتب.`,
          tab: "profile",
        }).catch(() => {});
      }
      void logActivity({
        action: "deleted",
        entity: "hr",
        entityId: adj.id,
        label: `Removed ${adj.type} (EGP ${adj.amount}) for ${workerDisplayName || adj.workerName || adj.workerId}`,
        detail: adj.reason,
      });
      toast.success(
        t(
          `تم حذف ${typeAr} (${adj.amount} ج.م) وتحديث شيت الرواتب فوراً`,
          `Removed ${adj.type} (EGP ${adj.amount}) & updated Payroll Sheet`,
        ),
      );
    } catch (err) {
      toast.error(t("تعذر حذف البند", "Failed to remove adjustment"), {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const exportPayrollCsv = () => {
    const headers = [
      "Employee Name",
      "Employee ID",
      "Department",
      "Role",
      "Company Join Date",
      "Days Worked",
      "Expected Days",
      "Total Hours",
      "Hourly Rate (EGP)",
      "Base Pay (EGP)",
      "Overtime Pay (EGP)",
      "Bonuses / مكافآت (EGP)",
      "Allowances / بدلات ومصروفات (EGP)",
      "Admin Deductions / خصومات إدارية (EGP)",
      "Absence Deductions (EGP)",
      "Late Penalties (EGP)",
      "Salary Advances / سلف (EGP)",
      "Adjustments Details / تفاصيل البونص والخصومات",
      "Net Payable / صافي المستحق (EGP)",
    ];

    const rows: (string | number)[][] = [headers];

    for (const row of payrollTableData) {
      const adjSummary = row.adjustments
        .filter((a) => a.status !== "cancelled")
        .map((a) => {
          const sign = a.type === "bonus" || a.type === "allowance" ? "+" : "-";
          return `[${a.type.toUpperCase()} ${sign}${a.amount} EGP: ${a.reason || ""}]`;
        })
        .join(" | ");

      rows.push([
        workerName(row.worker),
        row.worker.id,
        formatDepartment(row.worker.department),
        row.worker.role || "Operator",
        row.worker.hireDate || "Not Set",
        row.payroll.daysWorked,
        row.payroll.expectedWorkDays,
        row.payroll.totalHours,
        row.payroll.hourlyRate,
        row.payroll.basePay,
        row.payroll.overtimePay,
        row.payroll.manualBonuses,
        row.payroll.allowances,
        row.payroll.manualDeductions,
        row.payroll.absencePenalty,
        row.payroll.totalLatePenaltyEgp,
        row.payroll.salaryAdvances,
        adjSummary,
        row.payroll.netPayable,
      ]);
    }

    const s = cairoYmd(activePeriod.start);
    const e = cairoYmd(activePeriod.end);
    downloadCsv(rows, `payroll_${s}_to_${e}.csv`);
    toast.success(t("تم تحميل شيت الرواتب بصيغة CSV شاملاً البونص والخصومات", "Payroll sheet CSV downloaded (with Bonuses & Deductions)"));
  };

  const handleToggleCycleStatus = async (nextStatus: "draft" | "approved" | "paid") => {
    const confirmMessages = {
      approved: t(
        "اعتماد دورة الرواتب الحالية؟ يؤكد ذلك مراجعة الساعات والأذونات والخصومات.",
        "Approve this payroll cycle? This confirms that hours and penalties have been reviewed.",
      ),
      paid: t(
        "تأكيد صرف الرواتب (تم الصرف)؟ سيتم قفل الدورة كمدفوعة.",
        "Mark this payroll as PAID (تم الصرف)? This locks the cycle as disbursed.",
      ),
      draft: t(
        "إعادة دورة الرواتب إلى وضع المسودة (قيد المراجعة)؟",
        "Revert payroll back to Draft review mode?",
      ),
    };

    const ok = await confirmDialog({
      title: t(`تأكيد حالة الرواتب: ${nextStatus.toUpperCase()}`, `Confirm Payroll Status: ${nextStatus.toUpperCase()}`),
      message: confirmMessages[nextStatus],
      confirmLabel: t("تأكيد", `Mark as ${nextStatus.toUpperCase()}`),
    });
    if (!ok) return;

    try {
      const updateData: Partial<PayrollCycleRecord> = {
        cycleLabel: activePeriod.label,
        periodStart: cairoYmd(activePeriod.start),
        periodEnd: cairoYmd(activePeriod.end),
        status: nextStatus,
        totalGrossPay: payrollTotals.gross,
        totalNetPay: payrollTotals.net,
        totalWorkers: approved.length,
      };

      if (nextStatus === "approved") {
        updateData.approvedAt = { toDate: () => new Date() };
        updateData.approvedBy = adminEmail;
      } else if (nextStatus === "paid") {
        updateData.paidAt = { toDate: () => new Date() };
        updateData.paidBy = adminEmail;
      }

      await setPayrollCycleStatus(currentCycleId, updateData, adminEmail);
      void notifyAdmins(db, {
        targetRoles: ["super_admin", "hr_admin"],
        category: "hr",
        eventType: `payroll_cycle_${nextStatus}`,
        title: `💳 Payroll Cycle ${nextStatus.toUpperCase()}: ${activePeriod.label}`,
        body: `${adminEmail} marked payroll cycle (${activePeriod.label}) as ${nextStatus.toUpperCase()} — Net EGP ${payrollTotals.net}.`,
        href: "/admin/hr?tab=payroll",
        actorUid: auth.currentUser?.uid,
        actorName: adminEmail,
      });
      if (nextStatus === "paid" && approved.length > 0) {
        void sendExpoPushToWorkers(db, {
          recipientUids: approved.map((w) => w.id),
          title: "💳 Monthly Payroll Disbursed",
          body: `Payroll for cycle ${activePeriod.label} has been marked as PAID.`,
          tab: "profile",
        }).catch(() => {});
      }
      toast.success(t("تم تحديث حالة دورة الرواتب", `Payroll cycle marked as ${nextStatus.toUpperCase()}`));
    } catch (err) {
      toast.error(t("فشل تحديث حالة الدورة", "Failed to update cycle status"), {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return (
    <div dir={dir} className="space-y-4">
      {/* ── Slim Studio HR Header (Single Clean Row + "+ HR Actions" Dropdown) ── */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-2xl font-bold tracking-tight text-zinc-950">
              {t("إدارة الموارد البشرية والرواتب", "HR Operations & Payroll")}
            </h2>
            <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2.5 py-0.5 font-code text-[11px] font-semibold text-zinc-700">
              {t(`دورة: ${activePeriod.label}`, `Cycle: ${activePeriod.label}`)}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-zinc-500">
            {t(
              "الحضور اليومي، التعيين والأذونات، لائحة الجزاءات، وكشوف الرواتب.",
              "Daily attendance, joining dates & leave quotas, disciplinary schedule, and automated payroll.",
            )}
          </p>
        </div>

        {/* Slim Controls: AR/EN · Copy PIN · Settings & Office Gate · Policy Lab · + HR Actions ▾ */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            id="hr-lang-toggle"
            onClick={toggleLang}
            className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50 cursor-pointer"
          >
            <SvgI d="M3 5h12M9 3v2m1.048 9.5A18.022 18.022 0 016.412 9m6.088 9h7M11 21l5-10 5 10M12.751 5C11.783 10.77 8.07 15.61 3 18.129" className="h-3.5 w-3.5 text-red-600" />
            <span>{isAr ? "EN" : "AR"}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const pin = computeDailyOfficePin(settings);
              navigator.clipboard?.writeText(pin);
              toast.success(
                t(`تم نسخ كود حضور المكتب اليوم (${pin}) ✓`, `Copied Today's Office PIN (${pin}) ✓`),
                {
                  description: t(
                    "يستخدمه الموظفون داخل الشركة على الأجهزة لبدء الشيفت فوراً.",
                    "Used by workers inside the office to start their shift immediately.",
                  ),
                },
              );
            }}
            title={t("اضغط لنسخ كود حضور المكتب اليومي", "Click to copy today's Office PIN")}
            className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50/70 px-2.5 py-1.5 text-xs font-semibold text-indigo-900 transition-colors hover:bg-indigo-100 cursor-pointer"
          >
            <span>{t("PIN:", "PIN:")}</span>
            <strong className="font-code text-xs tracking-widest text-indigo-950" dir="ltr">
              {computeDailyOfficePin(settings)}
            </strong>
          </button>

          <button
            type="button"
            onClick={() => setPolicyModalOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 py-1.5 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50 cursor-pointer"
          >
            <SvgI d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" className="h-3.5 w-3.5 text-zinc-500" />
            <span>
              {t(
                `الإعدادات وبوابة المكتب (${(settings.officeNetworks ?? []).filter((n) => n.active !== false).length})`,
                `Settings & Office Gate (${(settings.officeNetworks ?? []).filter((n) => n.active !== false).length})`,
              )}
            </span>
          </button>

          <Link
            href="/admin/hr/policy-lab"
            id="hr-open-policy-lab"
            className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 py-1.5 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50"
          >
            <SvgI d="M9 3v6.5L4.2 18.1A2 2 0 006 21h12a2 2 0 001.8-2.9L15 9.5V3M8 3h8M7 15h10" className="h-3.5 w-3.5 text-zinc-500" />
            <span>{t("مختبر اللائحة", "Policy Lab")}</span>
          </Link>

          {/* Consolidated + HR Actions ▾ Dropdown */}
          <div className="relative">
            <button
              type="button"
              id="btn-hr-actions-menu"
              onClick={() => setHrActionsOpen((v) => !v)}
              aria-expanded={hrActionsOpen}
              className="inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-red-700 cursor-pointer"
            >
              <span>{t("+ إجراءات HR ▾", "+ HR Actions ▾")}</span>
            </button>
            {hrActionsOpen && (
              <div className="absolute right-0 mt-1.5 w-56 rounded-2xl border border-zinc-200 bg-white py-1.5 shadow-xl z-40 animate-scale-in">
                <button
                  type="button"
                  onClick={() => {
                    setHrActionsOpen(false);
                    openAdjustmentFor(undefined, "bonus");
                  }}
                  className="flex w-full items-center gap-2 px-3.5 py-2 text-start text-xs font-semibold text-emerald-800 hover:bg-emerald-50 cursor-pointer"
                >
                  <span>＋</span>
                  <span>{t("بونص / مكافأة", "Add Bonus")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setHrActionsOpen(false);
                    openAdjustmentFor(undefined, "deduction");
                  }}
                  className="flex w-full items-center gap-2 px-3.5 py-2 text-start text-xs font-semibold text-red-700 hover:bg-red-50 cursor-pointer"
                >
                  <span>−</span>
                  <span>{t("خصم / سلفة", "Deduction / Advance")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setHrActionsOpen(false);
                    setSendOpen(true);
                  }}
                  className="flex w-full items-center gap-2 px-3.5 py-2 text-start text-xs font-semibold text-amber-900 hover:bg-amber-50 cursor-pointer"
                >
                  <span>📢</span>
                  <span>{t("إرسال تعميم للكل", "Broadcast Alert")}</span>
                </button>
                <Link
                  href="/admin/reimbursements"
                  onClick={() => setHrActionsOpen(false)}
                  className="flex w-full items-center justify-between px-3.5 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-50"
                >
                  <span>{t("المصروفات والمأموريات", "Expenses & Missions")}</span>
                  {pendingExpensesCount > 0 && (
                    <span className="rounded-full bg-violet-100 px-1.5 py-0.5 font-code text-[10px] font-bold text-violet-800">
                      {pendingExpensesCount}
                    </span>
                  )}
                </Link>
                <button
                  type="button"
                  onClick={() => {
                    setHrActionsOpen(false);
                    setSection("payroll");
                    setSubTab("disciplinary");
                  }}
                  className="flex w-full items-center justify-between px-3.5 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 cursor-pointer"
                >
                  <span>{t("لائحة الجزاءات", "Disciplinary Schedule")}</span>
                  <span className="font-code text-[10px] text-zinc-400">{DISCIPLINARY_RULES.length}</span>
                </button>
                <div className="my-1 border-t border-zinc-100" />
                <button
                  type="button"
                  onClick={() => {
                    setHrActionsOpen(false);
                    exportPayrollCsv();
                  }}
                  className="flex w-full items-center gap-2 px-3.5 py-2 text-start text-xs font-semibold text-zinc-700 hover:bg-zinc-50 cursor-pointer"
                >
                  <span>⬇</span>
                  <span>{t("تصدير شيت الرواتب CSV", "Export Payroll CSV")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setHrActionsOpen(false);
                    setRefreshTick((n) => n + 1);
                    toast.info(t("تم تحديث البيانات الحية", "Refreshed live data"));
                  }}
                  className="flex w-full items-center gap-2 px-3.5 py-2 text-start text-xs font-semibold text-zinc-600 hover:bg-zinc-50 cursor-pointer"
                >
                  <span>↻</span>
                  <span>{t("تحديث البيانات", "Refresh Live Data")}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ── Official Holiday Banner (If Today is a Holiday) ── */}
      {todayHoliday && (
        <div className="ui-card flex items-center justify-between gap-3 border-emerald-300 bg-emerald-50/70 p-3.5 animate-fade-in">
          <div className="flex items-center gap-3">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-600 text-white">
              <SvgI d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" className="h-4 w-4" />
            </span>
            <div>
              <div className="text-xs font-bold text-emerald-950">
                {t(`اليوم عطلة رسمية: ${todayHoliday.name}`, `Today is an Official Holiday: ${todayHoliday.name}`)}
              </div>
              <p className="text-[11px] text-emerald-800">
                {t(
                  "العمل معفى اليوم ولن يتم احتساب أي خصم غياب على الموظفين.",
                  "Work shift is excused — zero absence deductions today.",
                )}
              </p>
            </div>
          </div>
          <span className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white">
            {t("عطلة مدفوعة الأجر", "Paid Holiday")}
          </span>
        </div>
      )}

      {/* ── Accessible 4-Pillar Navigation Tablist with Live Pill Counts ── */}
      <div
        role="tablist"
        aria-label={t("أقسام الموارد البشرية", "HR Modules")}
        className="flex items-center gap-1 overflow-x-auto border-b border-zinc-200 bg-white px-2 pt-1 rounded-t-xl"
      >
        {HR_NAV_TABS.map((tab) => {
          const isSelected = activePillar === tab.key;
          const badgeCount =
            tab.key === "overview"
              ? totalInboxCount > 0
                ? totalInboxCount
                : hrSummary.presentToday
              : tab.key === "people"
                ? missingHireCount
                : tab.key === "payroll"
                  ? DISCIPLINARY_RULES.length
                  : tab.key === "settings"
                    ? holidays.length
                    : 0;
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={isSelected}
              id={`hr-nav-tab-${tab.key}`}
              onClick={(e) => {
                setSection(tab.key);
                setSubTab("");
                e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
              }}
              className={`mft-tab-btn flex shrink-0 items-center gap-1.5 rounded-t-lg px-3.5 py-2.5 text-xs font-semibold transition-colors cursor-pointer ${
                isSelected
                  ? "bg-red-50/60 text-red-700"
                  : "text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900"
              }`}
            >
              <SvgI d={tab.icon} className={`h-4 w-4 ${isSelected ? "text-red-600" : "text-zinc-400"}`} />
              <span>{isAr ? tab.ar : tab.en}</span>
              {badgeCount > 0 && (
                <span
                  className={`rounded-full px-1.5 py-[1px] font-code text-[10px] font-bold ${
                    isSelected
                      ? "bg-red-600 text-white"
                      : (tab.key === "overview" && totalInboxCount > 0) ||
                          (tab.key === "people" && missingHireCount > 0)
                        ? "bg-amber-100 text-amber-800"
                        : "bg-zinc-100 text-zinc-600"
                  }`}
                >
                  {badgeCount}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* ══════════════════════════════════════════════════════════════════
          PILLAR 1: LIVE OPS & ACTION INBOX
      ══════════════════════════════════════════════════════════════════ */}
      {activePillar === "overview" && (
        <div className="space-y-4">
          {(totalInboxCount > 0 || missingHireCount > 0) && (
            <div className="ui-card p-3 flex flex-wrap items-center justify-between gap-2 bg-zinc-50/90 border-zinc-200">
              <div className="flex items-center gap-2 text-xs font-bold text-zinc-800">
                <span className="h-2 w-2 rounded-full bg-amber-500 animate-pulse" />
                <span>{t("صندوق المهام والإجراءات المعلقة:", "HR Action Inbox:")}</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                {pendingExceptionsCount > 0 && (
                  <Link
                    href="/admin/exceptions"
                    className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-1 font-semibold text-amber-900 hover:bg-amber-100"
                  >
                    ⏳ {pendingExceptionsCount} {t("طلبات إجازات/استثناءات", "pending exceptions")}
                  </Link>
                )}
                {pendingExpensesCount > 0 && (
                  <Link
                    href="/admin/reimbursements"
                    className="rounded-lg bg-violet-50 border border-violet-200 px-2.5 py-1 font-semibold text-violet-900 hover:bg-violet-100"
                  >
                    🧾 {pendingExpensesCount} {t("مراجعة مصروفات", "pending expenses")}
                  </Link>
                )}
                {staleUnclosedSessionsCount > 0 && (
                  <Link
                    href="/admin/work-sessions"
                    className="rounded-lg bg-red-50 border border-red-200 px-2.5 py-1 font-semibold text-red-800 hover:bg-red-100"
                  >
                    ⏱️ {staleUnclosedSessionsCount} {t("شيفتات معلقة", "unclosed shifts")}
                  </Link>
                )}
                {missingHireCount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setSection("people");
                      setSubTab("compliance");
                    }}
                    className="rounded-lg bg-white border border-zinc-200 px-2.5 py-1 font-semibold text-zinc-700 hover:border-red-500 cursor-pointer"
                  >
                    🗓️ {missingHireCount} {t("ناقصو تاريخ تعيين", "missing join date")}
                  </button>
                )}
              </div>
            </div>
          )}

          <TodayTab
            approved={approved}
            settings={settings}
            hrSummary={hrSummary}
            todaysSessions={todaysSessions}
            staffTodaysSessions={staffTodaysSessions}
            liveNowMs={liveNowMs}
            presentWorkerIds={presentWorkerIds}
            lateWorkerIds={lateWorkerIds}
            overtimeWorkerIds={overtimeWorkerIds}
            approvedTodayOtByWorker={approvedTodayOtByWorker}
            todayFilter={todayFilter}
            setTodayFilter={setTodayFilter}
            setOnboardModalWorker={setOnboardModalWorker}
            setExcuseModalWorker={setExcuseModalWorker}
            setPayslipModalWorker={setPayslipModalWorker}
            setDashboardWorker={(w) => openWorkerDashboard(w, "overview")}
            openAdjustmentFor={openAdjustmentFor}
          />
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════
          PILLAR 2: PEOPLE, LEAVE & QUOTAS
      ══════════════════════════════════════════════════════════════════ */}
      {activePillar === "people" && (
        <div className="space-y-4 animate-fade-in">
          <div className="inline-flex rounded-xl border border-zinc-200 bg-zinc-100/80 p-1 gap-1">
            <button
              type="button"
              onClick={() => setSubTab("compliance")}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
                peopleSub === "compliance" ? "bg-white text-zinc-900 shadow-2xs" : "text-zinc-600 hover:text-zinc-900"
              }`}
            >
              {t("التعيين والأذونات والإجازات", "Joining, Permissions & Leave")}
            </button>
            <button
              type="button"
              onClick={() => setSubTab("team")}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
                peopleSub === "team" ? "bg-white text-zinc-900 shadow-2xs" : "text-zinc-600 hover:text-zinc-900"
              }`}
            >
              {t("تقييم أداء الفريق", "Team Performance & Hours")}
            </button>
          </div>

          {peopleSub === "compliance" ? (
            <div className="space-y-5 font-mono">
              <HrComplianceView
                workers={approved}
                ledger={effectiveLedger}
                approvedRequests={approvedRequests}
                reimbursements={reimbursements}
                settings={settings}
                adminEmail={adminEmail}
                onOpenPolicyModal={() => setPolicyModalOpen(true)}
                onOpenWorker360={(wId) => {
                  const found = approved.find((x) => x.id === wId);
                  if (found) openWorkerDashboard(found, "contract");
                }}
              />
            </div>
          ) : (
            <TeamTab
              approved={approved}
              sessions={sessions}
              settings={settings}
              activePeriod={activePeriod}
              workerTaskStats={workerTaskStats}
              approvedOtByKey={approvedOtByKey}
              setOnboardModalWorker={setOnboardModalWorker}
              setPayslipModalWorker={setPayslipModalWorker}
              setDashboardWorker={(w) => openWorkerDashboard(w, "overview")}
            />
          )}
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════
          PILLAR 3: PAYROLL & DISCIPLINARY RULES
      ══════════════════════════════════════════════════════════════════ */}
      {activePillar === "payroll" && (
        <div className="space-y-4 animate-fade-in">
          <div className="inline-flex rounded-xl border border-zinc-200 bg-zinc-100/80 p-1 gap-1">
            <button
              type="button"
              onClick={() => setSubTab("sheet")}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
                payrollSub === "sheet" ? "bg-white text-zinc-900 shadow-2xs" : "text-zinc-600 hover:text-zinc-900"
              }`}
            >
              {t("شيت الرواتب وكشوف المرتبات", "Payroll Sheet & Payslips")}
            </button>
            <button
              type="button"
              onClick={() => setSubTab("disciplinary")}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
                payrollSub === "disciplinary" ? "bg-white text-zinc-900 shadow-2xs" : "text-zinc-600 hover:text-zinc-900"
              }`}
            >
              {t(`لائحة الجزاءات (${DISCIPLINARY_RULES.length})`, `Disciplinary Schedule (${DISCIPLINARY_RULES.length})`)}
            </button>
          </div>

          {payrollSub === "sheet" ? (
            <PayrollTab
              settings={settings}
              holidays={holidays}
              rangeKey={rangeKey}
              setRangeKey={setRangeKey}
              setCustomStart={setCustomStart}
              setCustomEnd={setCustomEnd}
              activePeriod={activePeriod}
              currentCycleStatus={currentCycleStatus}
              payrollTableData={payrollTableData}
              payrollTotals={payrollTotals}
              setPolicyModalOpen={setPolicyModalOpen}
              setSection={(k) => {
                if (k === "disciplinary") {
                  setSection("payroll");
                  setSubTab("disciplinary");
                } else {
                  setSection(k);
                }
              }}
              setOnboardModalWorker={setOnboardModalWorker}
              setPayslipModalWorker={setPayslipModalWorker}
              openAdjustmentFor={openAdjustmentFor}
              handleRemoveAdjustment={handleRemoveAdjustment}
              handleToggleCycleStatus={handleToggleCycleStatus}
              exportPayrollCsv={exportPayrollCsv}
              missingHireCount={missingHireCount}
              pendingExceptionsCount={pendingExceptionsCount}
              pendingExpensesCount={pendingExpensesCount}
              staleUnclosedSessionsCount={staleUnclosedSessionsCount}
              onGoToMissingHire={() => {
                setSection("people");
                setSubTab("compliance");
              }}
            />
          ) : (
            <HrDisciplinaryCatalog
              workers={approved}
              adjustments={adjustments}
              defaultHourlyRate={settings.defaultHourlyRate}
              standardHours={settings.standardHours}
              adminEmail={adminEmail}
            />
          )}
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════
          PILLAR 4: HOLIDAYS, POLICY & TEAM ALERTS
      ══════════════════════════════════════════════════════════════════ */}
      {activePillar === "settings" && (
        <div className="space-y-4 animate-fade-in">
          <div className="inline-flex rounded-xl border border-zinc-200 bg-zinc-100/80 p-1 gap-1">
            <button
              type="button"
              onClick={() => setSubTab("holidays")}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
                settingsSub === "holidays" ? "bg-white text-zinc-900 shadow-2xs" : "text-zinc-600 hover:text-zinc-900"
              }`}
            >
              {t(`العطلات الرسمية (${holidays.length})`, `Holidays & Rules (${holidays.length})`)}
            </button>
            <button
              type="button"
              onClick={() => setSubTab("alerts")}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
                settingsSub === "alerts" ? "bg-white text-zinc-900 shadow-2xs" : "text-zinc-600 hover:text-zinc-900"
              }`}
            >
              {t(`التنبيهات والتعاميم (${alerts.length})`, `Alerts & Notices (${alerts.length})`)}
            </button>
          </div>

          {settingsSub === "holidays" ? (
            <div className="space-y-6 font-mono">
              <HrHolidaysManager
                holidays={holidays}
                adminEmail={adminEmail}
                onOpenPolicyModal={() => setPolicyModalOpen(true)}
              />
            </div>
          ) : (
            <AlertsTab alerts={alerts} approved={approved} setSendOpen={setSendOpen} />
          )}
        </div>
      )}

      {/* ── MODALS ── */}

      {/* 1. Policy Settings Modal */}
      {policyModalOpen && (
        <HrPolicyModal
          initialSettings={settings}
          adminEmail={adminEmail}
          onClose={() => setPolicyModalOpen(false)}
        />
      )}

      {/* 2. Record Bonus / Deduction / Advance / Allowance Modal */}
      {adjustmentModalOpen && (
        <HrAdjustmentModal
          workers={approved}
          preselectedWorkerId={adjustmentWorkerId}
          initialType={adjustmentInitialType}
          existingAdjustments={adjustments.filter((a) => {
            const pStart = cairoYmd(activePeriod.start);
            const pEnd = cairoYmd(activePeriod.end);
            return a.date >= pStart && a.date <= pEnd;
          })}
          adminEmail={adminEmail}
          onClose={() => {
            setAdjustmentModalOpen(false);
            setAdjustmentWorkerId(undefined);
            setAdjustmentInitialType("bonus");
          }}
        />
      )}

      {/* 3. Excuse Worker Absence / Grant Leave / Credit Overtime Modal */}
      {excuseModalWorker && (
        <HrExcuseModal
          worker={excuseModalWorker}
          date={today}
          settings={settings}
          holidays={holidays}
          adminEmail={adminEmail}
          onClose={() => setExcuseModalWorker(null)}
          onExcused={() => setRefreshTick((n) => n + 1)}
        />
      )}

      {/* 4. Worker Payslip Modal */}
      {payslipModalWorker &&
        (() => {
          const row = payrollTableData.find((r) => r.worker.id === payslipModalWorker.id);
          const computed = row
            ? row.payroll
            : computePayrollForWorker(
                workerSessionsInRange(sessions, payslipModalWorker.id, activePeriod.start, activePeriod.end),
                payslipModalWorker.hourlyRate || settings.defaultHourlyRate || 31.25,
                activePeriod.start,
                activePeriod.end,
                {
                  weekendDays: settings.weekendDays,
                  holidays,
                  settings,
                  ...policyInputsFor(payslipModalWorker, activePeriod.start, activePeriod.end),
                },
              );

          return (
            <HrPayslipModal
              worker={payslipModalWorker}
              payroll={computed}
              adjustments={row?.adjustments ?? []}
              onRemoveAdjustment={(adj) => void handleRemoveAdjustment(adj, workerName(payslipModalWorker))}
              onOpenAddAdjustment={(kind) => {
                const wId = payslipModalWorker.id;
                setPayslipModalWorker(null);
                openAdjustmentFor(wId, kind);
              }}
              cycleLabel={activePeriod.label}
              periodStart={activePeriod.start}
              periodEnd={activePeriod.end}
              onClose={() => setPayslipModalWorker(null)}
            />
          );
        })()}

      {/* 5. Quick Onboarding / Joining Date & Rate Modal */}
      {onboardModalWorker && (
        <WorkerOnboardModal
          worker={onboardModalWorker}
          adminEmail={adminEmail}
          onClose={() => setOnboardModalWorker(null)}
        />
      )}

      {/* 6. Send Alert Modal */}
      {sendOpen && <SendAlertModal approved={approved} adminEmail={adminEmail} onClose={() => setSendOpen(false)} />}

      {/* 7. Unified Worker 360 Drawer */}
      {dashboardWorker && (() => {
        const payRow = payrollTableData.find((r) => r.worker.id === dashboardWorker.id);
        const wTasks = tasks.filter((tsk) => assignedIds(tsk).includes(dashboardWorker.id));
        return (
          <Worker360Drawer
            key={dashboardWorker.id}
            worker={dashboardWorker}
            initialTab={dashboardTab}
            isLiveOnline={activeShiftWorkerIds.has(dashboardWorker.id)}
            settings={settings}
            holidays={holidays}
            sessions={sessions}
            tasks={wTasks}
            adjustments={adjustments}
            payroll={payRow?.payroll ?? null}
            adminEmail={adminEmail}
            onClose={() => {
              setDashboardWorker(null);
              setDashboardTab("overview");
            }}
            onOpenPayslip={(w) => setPayslipModalWorker(w)}
            onOpenAdjustment={(w, kind) => {
              setDashboardWorker(null);
              openAdjustmentFor(w.id, kind);
            }}
          />
        );
      })()}
    </div>
  );
}
