"use client";

import { useCallback, useEffect, useState } from "react";
import type { AdminRole } from "@/lib/admin/nav";
import type {
  AdminAiGenerateReportDraft,
  AdminAiReportPeriod,
} from "@/lib/admin/adminAiTypes";
import { buildAdminAiReport, type AiBuiltReport } from "@/lib/admin/aiReportBuilder";
import { downloadCsv } from "@/lib/admin/csv";
import { toast } from "@/lib/admin/feedback";
import { auth } from "@/lib/firebase";

interface Props {
  draft: AdminAiGenerateReportDraft;
  role: AdminRole;
}

const KPI_TONE: Record<string, string> = {
  default: "border-zinc-200 bg-zinc-50 text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-white",
  emerald: "border-emerald-200 bg-emerald-50/70 text-emerald-900 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-200",
  amber: "border-amber-200 bg-amber-50/70 text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200",
  red: "border-red-200 bg-red-50/70 text-red-900 dark:border-red-800/60 dark:bg-red-950/40 dark:text-red-200",
  sky: "border-sky-200 bg-sky-50/70 text-sky-900 dark:border-sky-800/60 dark:bg-sky-950/40 dark:text-sky-200",
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function openPrintableReportWindow(report: AiBuiltReport) {
  const win = window.open("", "_blank", "width=1024,height=760");
  if (!win) {
    toast.warning("Popup blocked — please allow popups to print/save PDF");
    return;
  }
  const hasArabic = /[\u0600-\u06FF]/.test(report.title + report.rows.slice(0, 5).flat().join(" "));
  const kpiHtml = report.kpis
    .map(
      (k) =>
        `<div class="kpi"><div class="kpi-label">${escapeHtml(k.label)}</div><div class="kpi-val">${escapeHtml(k.value)}</div></div>`,
    )
    .join("");
  const headHtml = report.headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  const bodyHtml = report.rows
    .map(
      (row) =>
        `<tr>${row.map((c) => `<td>${escapeHtml(String(c ?? ""))}</td>`).join("")}</tr>`,
    )
    .join("");

  win.document.open();
  win.document.write(`<!doctype html>
<html dir="${hasArabic ? "rtl" : "ltr"}">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(report.title)} — MFT Studio</title>
<style>
  body { font-family: system-ui, -apple-system, Segoe UI, sans-serif; color: #18181b; margin: 28px; }
  .header { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #dc2626; padding-bottom: 12px; margin-bottom: 18px; }
  h1 { margin: 0; font-size: 20px; }
  .meta { font-size: 12px; color: #52525b; margin-top: 4px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; margin-bottom: 18px; }
  .kpi { border: 1px solid #e4e4e7; border-radius: 10px; padding: 10px 12px; background: #fafafa; }
  .kpi-label { font-size: 11px; color: #71717a; text-transform: uppercase; }
  .kpi-val { font-size: 17px; font-weight: 700; margin-top: 4px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { border: 1px solid #e4e4e7; padding: 7px 9px; text-align: start; }
  th { background: #18181b; color: #fff; font-weight: 600; }
  tr:nth-child(even) td { background: #fafafa; }
  @media print { body { margin: 12px; } }
</style>
</head>
<body>
  <div class="header">
    <div>
      <h1>${escapeHtml(report.title)}</h1>
      <div class="meta">${escapeHtml(report.subtitle)} · ${escapeHtml(report.periodLabel)}</div>
    </div>
    <div class="meta">MFT Studio OS · ${escapeHtml(report.generatedAt)}</div>
  </div>
  <div class="kpis">${kpiHtml}</div>
  <table>
    <thead><tr>${headHtml}</tr></thead>
    <tbody>${bodyHtml || `<tr><td colspan="${report.headers.length}">No matching records.</td></tr>`}</tbody>
  </table>
  <script>window.onload = function () { setTimeout(function () { window.print(); }, 250); };</script>
</body>
</html>`);
  win.document.close();
}

export default function AiReportCard({ draft, role }: Props) {
  const defaultPeriod: AdminAiReportPeriod =
    draft.period ??
    (draft.reportType === "attendance" || draft.reportType === "payroll" ? "cycle" : "all");
  const [period, setPeriod] = useState<AdminAiReportPeriod>(defaultPeriod);
  const [manualPeriodOverride, setManualPeriodOverride] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<AiBuiltReport | null>(null);

  const loadReport = useCallback(
    async (targetPeriod: AdminAiReportPeriod, overridePeriod: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const effectiveDraft: AdminAiGenerateReportDraft = overridePeriod
          ? {
              ...draft,
              period: targetPeriod,
              lastDays: undefined,
              startDate: undefined,
              endDate: undefined,
            }
          : {
              ...draft,
              ...(draft.period ? { period: draft.period } : {}),
            };
        const built = await buildAdminAiReport({
          draft: effectiveDraft,
          role,
          actorEmail: auth.currentUser?.email,
        });
        setReport(built);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to build live report.");
      } finally {
        setLoading(false);
      }
    },
    [draft, role],
  );

  useEffect(() => {
    void loadReport(period, manualPeriodOverride);
  }, [loadReport, period, manualPeriodOverride]);

  const handleExportCsv = () => {
    if (!report) return;
    downloadCsv([report.headers, ...report.rows], report.csvFilename);
    toast.success("CSV report downloaded", { description: report.csvFilename });
  };

  const handleCopyMarkdown = async () => {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(report.markdownSummary);
      toast.success("Report summary copied");
    } catch {
      toast.warning("Unable to copy automatically");
    }
  };

  const supportsPeriod =
    draft.reportType === "attendance" ||
    draft.reportType === "payroll" ||
    draft.reportType === "projects_tasks" ||
    draft.reportType === "am_workload" ||
    draft.reportType === "exceptions_reimbursements";
  const isHrCycle = draft.reportType === "attendance" || draft.reportType === "payroll";

  return (
    <div
      dir="ltr"
      className="mt-3 rounded-xl border border-indigo-200/80 bg-white p-3 text-xs shadow-xs dark:border-indigo-900/60 dark:bg-zinc-900"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="font-code text-[10px] font-bold uppercase tracking-wider text-indigo-700 dark:text-indigo-400">
            Live Report · {draft.reportType.replace(/_/g, " ")}
          </span>
          <p className="truncate text-[13px] font-bold text-zinc-900 dark:text-white">
            {report?.title || draft.title || "Studio Report"}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {supportsPeriod && (
            <select
              value={period}
              disabled={loading}
              onChange={(e) => {
                setManualPeriodOverride(true);
                setPeriod(e.target.value as AdminAiReportPeriod);
              }}
              aria-label="Report period"
              className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[10.5px] font-medium text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
            >
              <option value="today">Today</option>
              <option value="week">7 Days</option>
              {isHrCycle && <option value="cycle">Payroll Cycle</option>}
              <option value="month">This Month</option>
              <option value="all">{isHrCycle ? "Full Year" : "All Time"}</option>
            </select>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadReport(period, manualPeriodOverride)}
            className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[10.5px] font-semibold text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
          >
            {loading ? "Loading…" : "Refresh"}
          </button>
        </div>
      </div>

      {loading && !report && (
        <div className="flex items-center gap-2 rounded-lg bg-zinc-50 px-3 py-4 text-[11px] text-zinc-500 dark:bg-zinc-800/60 dark:text-zinc-400">
          <span className="h-2 w-2 animate-pulse rounded-full bg-indigo-500" />
          <span>Compiling live Firestore data…</span>
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[11px] font-medium text-red-700 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300">
          {error}
        </div>
      )}

      {report && (
        <div className="space-y-2.5">
          <p className="font-code text-[10px] text-zinc-500 dark:text-zinc-400">
            {report.periodLabel} · {report.rows.length} row{report.rows.length === 1 ? "" : "s"}
          </p>

          {/* KPI Strip */}
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
            {report.kpis.map((k) => (
              <div
                key={k.label}
                className={`rounded-lg border px-2 py-1.5 ${KPI_TONE[k.tone ?? "default"]}`}
              >
                <p className="truncate text-[9.5px] font-medium uppercase tracking-wide opacity-75">
                  {k.label}
                </p>
                <p className="mt-0.5 truncate text-xs font-bold">{k.value}</p>
              </div>
            ))}
          </div>

          {/* Compact Preview Table */}
          <div className="max-h-52 overflow-auto rounded-lg border border-zinc-200 dark:border-zinc-700">
            <table className="w-full border-collapse text-left text-[10.5px]">
              <thead className="sticky top-0 bg-zinc-900 text-white dark:bg-zinc-800">
                <tr>
                  {report.headers.map((h) => (
                    <th key={h} className="whitespace-nowrap px-2 py-1.5 font-semibold">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {report.rows.length === 0 ? (
                  <tr>
                    <td
                      colSpan={report.headers.length}
                      className="px-3 py-4 text-center text-zinc-400"
                    >
                      No records found for this period.
                    </td>
                  </tr>
                ) : (
                  report.rows.slice(0, 20).map((r, rIdx) => (
                    <tr key={rIdx} className="hover:bg-zinc-50 dark:hover:bg-zinc-800/50">
                      {r.map((cell, cIdx) => (
                        <td
                          key={cIdx}
                          className="max-w-[140px] truncate whitespace-nowrap px-2 py-1.5 text-zinc-700 dark:text-zinc-200"
                          title={String(cell ?? "")}
                        >
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {report.rows.length > 20 && (
            <p className="text-[10px] text-zinc-500">
              Showing first 20 of {report.rows.length} rows — export CSV or PDF for all rows.
            </p>
          )}

          {/* 1-Click Export Actions */}
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            <button
              type="button"
              onClick={handleExportCsv}
              className="flex-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-700 cursor-pointer"
            >
              ⬇ Export CSV (Excel)
            </button>
            <button
              type="button"
              onClick={() => openPrintableReportWindow(report)}
              className="flex-1 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-zinc-800 dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-200 cursor-pointer"
            >
              🖨 Print / Save PDF
            </button>
            <button
              type="button"
              onClick={() => void handleCopyMarkdown()}
              className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
            >
              Copy MD
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
