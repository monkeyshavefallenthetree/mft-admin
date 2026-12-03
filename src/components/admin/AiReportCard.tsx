"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { AdminRole } from "@/lib/admin/nav";
import type {
  AdminAiGenerateReportDraft,
  AdminAiReportPeriod,
} from "@/lib/admin/adminAiTypes";
import {
  buildAdminAiReport,
  type AiBuiltReport,
  type AiReportBreakdownItem,
  type AiReportChartSpec,
} from "@/lib/admin/aiReportBuilder";
import { parseDateRangeFromText, shiftYmd } from "@/lib/admin/bilingualMatch";
import { cairoYmd } from "@/lib/admin/cairoTime";
import { downloadCsv } from "@/lib/admin/csv";
import { toast } from "@/lib/admin/feedback";
import { auth } from "@/lib/firebase";

type PeriodSelectKey = AdminAiReportPeriod | "10d" | "14d" | "30d" | "custom";

interface PeriodOverrideSpec {
  key: PeriodSelectKey;
  period: AdminAiReportPeriod;
  startDate?: string;
  endDate?: string;
  lastDays?: number;
}

function resolveInitialPeriodState(draft: AdminAiGenerateReportDraft): {
  key: PeriodSelectKey;
  fromYmd: string;
  toYmd: string;
} {
  const today = cairoYmd();
  if (draft.startDate && draft.endDate) {
    const key: PeriodSelectKey =
      draft.lastDays === 10
        ? "10d"
        : draft.lastDays === 14
          ? "14d"
          : draft.lastDays === 30
            ? "30d"
            : "custom";
    return { key, fromYmd: draft.startDate, toYmd: draft.endDate };
  }
  if (typeof draft.lastDays === "number" && draft.lastDays >= 1) {
    const n = Math.min(365, Math.floor(draft.lastDays));
    const key: PeriodSelectKey = n === 10 ? "10d" : n === 14 ? "14d" : n === 30 ? "30d" : "custom";
    return { key, fromYmd: shiftYmd(today, -(n - 1)), toYmd: today };
  }
  if (draft.period !== "all" && draft.title) {
    const parsed = parseDateRangeFromText(draft.title, today);
    if (parsed) {
      const key: PeriodSelectKey =
        parsed.lastDays === 10
          ? "10d"
          : parsed.lastDays === 14
            ? "14d"
            : parsed.lastDays === 30
              ? "30d"
              : "custom";
      return { key, fromYmd: parsed.fromDate, toYmd: parsed.toDate };
    }
  }
  const fallbackPeriod: AdminAiReportPeriod =
    draft.period ??
    (draft.reportType === "attendance" || draft.reportType === "payroll" ? "cycle" : "all");
  return { key: fallbackPeriod, fromYmd: shiftYmd(today, -9), toYmd: today };
}

interface Props {
  draft: AdminAiGenerateReportDraft;
  role: AdminRole;
}

const KPI_TONE: Record<string, string> = {
  default:
    "border-zinc-200 bg-zinc-50 text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-white",
  emerald:
    "border-emerald-200 bg-emerald-50/70 text-emerald-900 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-200",
  amber:
    "border-amber-200 bg-amber-50/70 text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200",
  red: "border-red-200 bg-red-50/70 text-red-900 dark:border-red-800/60 dark:bg-red-950/40 dark:text-red-200",
  sky: "border-sky-200 bg-sky-50/70 text-sky-900 dark:border-sky-800/60 dark:bg-sky-950/40 dark:text-sky-200",
};

const BAR_TONE: Record<string, string> = {
  default: "bg-zinc-400 dark:bg-zinc-500",
  emerald: "bg-emerald-500 dark:bg-emerald-400",
  amber: "bg-amber-500 dark:bg-amber-400",
  red: "bg-red-500 dark:bg-red-400",
  sky: "bg-indigo-500 dark:bg-sky-400",
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getStatusPillClass(val: string): string | null {
  const clean = val.trim().toLowerCase();
  if (clean === "completed" || clean === "approved" || clean === "paid") {
    return "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300";
  }
  if (clean === "review by sherif" || clean === "pending-approval" || clean === "pending" || clean === "review") {
    return "bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300";
  }
  if (clean === "in-progress" || clean === "assigned" || clean === "pre_approval") {
    return "bg-sky-100 text-sky-800 dark:bg-sky-950/60 dark:text-sky-300";
  }
  if (clean === "urgent" || clean === "rejected" || clean === "am edit" || clean === "edit") {
    return "bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300";
  }
  if (clean === "high") {
    return "bg-orange-100 text-orange-800 dark:bg-orange-950/60 dark:text-orange-300";
  }
  return null;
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
  const chartsHtml =
    report.charts && report.charts.length > 0
      ? report.charts
          .map(
            (ch) =>
              `<div class="bd-box"><div class="bd-title">${escapeHtml(ch.title)}</div><div class="bd-grid">${ch.segments
                .map(
                  (seg) =>
                    `<div class="bd-row"><span style="display:inline-block;width:8px;height:8px;border-radius:999px;background:${seg.color};margin-inline-end:6px;"></span><strong>${escapeHtml(seg.label)}</strong>: ${escapeHtml(seg.displayValue || String(seg.value))}</div>`,
                )
                .join("")}</div></div>`,
          )
          .join("")
      : "";
  const breakdownHtml =
    report.breakdowns && report.breakdowns.length > 0
      ? `<div class="bd-box"><div class="bd-title">${escapeHtml(report.breakdownTitle || "Breakdown")}</div><div class="bd-grid">${report.breakdowns
          .slice(0, 16)
          .map(
            (b) =>
              `<div class="bd-row"><strong>${escapeHtml(b.label)}</strong>: ${escapeHtml(b.displayValue)}${b.badges && b.badges.length > 0 ? ` <span class="bd-meta">(${escapeHtml(b.badges.join(" · "))})</span>` : ""}</div>`,
          )
          .join("")}</div></div>`
      : "";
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
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; margin-bottom: 14px; }
  .kpi { border: 1px solid #e4e4e7; border-radius: 10px; padding: 10px 12px; background: #fafafa; }
  .kpi-label { font-size: 11px; color: #71717a; text-transform: uppercase; }
  .kpi-val { font-size: 17px; font-weight: 700; margin-top: 4px; }
  .bd-box { border: 1px solid #e4e4e7; border-radius: 10px; padding: 10px 12px; margin-bottom: 16px; background: #fcfcfd; }
  .bd-title { font-size: 11px; font-weight: 700; text-transform: uppercase; color: #52525b; margin-bottom: 6px; }
  .bd-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 6px 14px; font-size: 12px; }
  .bd-meta { color: #71717a; font-size: 11px; }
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
  ${chartsHtml}
  ${breakdownHtml}
  <table>
    <thead><tr>${headHtml}</tr></thead>
    <tbody>${bodyHtml || `<tr><td colspan="${report.headers.length}">No matching records.</td></tr>`}</tbody>
  </table>
  <script>window.onload = function () { setTimeout(function () { window.print(); }, 250); };</script>
</body>
</html>`);
  win.document.close();
}

function ReportDonutChart({ spec, compact }: { spec: AiReportChartSpec; compact?: boolean }) {
  const nonZero = spec.segments.filter((s) => s.value > 0);
  const total = Math.max(1, nonZero.reduce((sum, s) => sum + s.value, 0));
  const r = 34;
  const circ = 2 * Math.PI * r;
  const arcs = nonZero.reduce<Array<{ label: string; color: string; dash: number; dashOffset: number }>>(
    (acc, seg) => {
      const prior = acc.reduce((sum, a) => sum + a.dash, 0);
      const dash = (seg.value / total) * circ;
      acc.push({ label: seg.label, color: seg.color, dash, dashOffset: -prior });
      return acc;
    },
    [],
  );

  return (
    <div className="rounded-lg border border-zinc-200/90 bg-zinc-50/70 p-2.5 dark:border-zinc-700/80 dark:bg-zinc-800/40">
      <p className="mb-2 text-[10px] font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-300">
        {spec.title}
      </p>
      <div className={`flex ${compact ? "items-center gap-3" : "flex-col sm:flex-row items-center gap-4"}`}>
        <div className="relative h-24 w-24 shrink-0">
          <svg viewBox="0 0 92 92" className="h-24 w-24 -rotate-90">
            <circle cx="46" cy="46" r={r} fill="none" stroke="currentColor" strokeWidth="10" className="text-zinc-200 dark:text-zinc-700" />
            {arcs.map((arc) => (
              <circle
                key={arc.label}
                cx="46"
                cy="46"
                r={r}
                fill="none"
                stroke={arc.color}
                strokeWidth="10"
                strokeDasharray={`${arc.dash} ${Math.max(0, circ - arc.dash)}`}
                strokeDashoffset={arc.dashOffset}
              />
            ))}
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
            <span className="text-sm font-bold leading-none text-zinc-900 dark:text-white">
              {spec.centerValue ?? total}
            </span>
            {spec.centerLabel && (
              <span className="mt-0.5 text-[9px] font-semibold uppercase text-zinc-400">
                {spec.centerLabel}
              </span>
            )}
          </div>
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          {spec.segments.map((seg) => {
            const pct = Math.round((seg.value / total) * 100);
            return (
              <div key={seg.label} className="flex items-center justify-between gap-2 text-[10.5px]">
                <span className="flex min-w-0 items-center gap-1.5 text-zinc-700 dark:text-zinc-300">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: seg.color }} />
                  <span className="truncate">{seg.label}</span>
                </span>
                <span className="shrink-0 font-code font-semibold text-zinc-900 dark:text-zinc-100">
                  {seg.displayValue ?? seg.value}{" "}
                  <span className="text-[9.5px] font-normal text-zinc-400">({pct}%)</span>
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function ReportBarChart({ spec }: { spec: AiReportChartSpec }) {
  const maxVal = Math.max(1, ...spec.segments.map((s) => s.value));
  const items = spec.segments.slice(0, 8);
  const svgHeight = Math.max(44, items.length * 24 + 8);

  return (
    <div className="rounded-lg border border-zinc-200/90 bg-zinc-50/70 p-2.5 dark:border-zinc-700/80 dark:bg-zinc-800/40">
      <div className="mb-1.5 flex items-baseline justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-300">
          {spec.title}
        </p>
        {spec.subtitle && (
          <span className="text-[9.5px] text-zinc-400">{spec.subtitle}</span>
        )}
      </div>
      {items.length === 0 ? (
        <p className="py-2 text-[10.5px] text-zinc-400">No data points in this period.</p>
      ) : (
        <svg viewBox={`0 0 360 ${svgHeight}`} className="w-full overflow-visible">
          {items.map((seg, idx) => {
            const y = idx * 24 + 4;
            const ratio = seg.value <= 0 ? 0 : Math.min(1, seg.value / maxVal);
            const barWidth = seg.value <= 0 ? 4 : Math.max(10, Math.round(ratio * 190));
            return (
              <g key={`${seg.label}-${idx}`} transform={`translate(0, ${y})`}>
                <text
                  x="0"
                  y="12"
                  className="fill-zinc-700 text-[10px] font-semibold dark:fill-zinc-200"
                >
                  {seg.label.length > 13 ? `${seg.label.slice(0, 12)}…` : seg.label}
                </text>
                <rect x="86" y="4" width="190" height="10" rx="5" className="fill-zinc-200 dark:fill-zinc-700" />
                <rect x="86" y="4" width={barWidth} height="10" rx="5" fill={seg.color} />
                <text
                  x="284"
                  y="12"
                  className="fill-zinc-600 font-mono text-[9.5px] font-bold dark:fill-zinc-300"
                >
                  {seg.displayValue ?? String(seg.value)}
                </text>
              </g>
            );
          })}
        </svg>
      )}
    </div>
  );
}

function ReportChartsGrid({
  charts,
  expanded,
}: {
  charts?: AiReportChartSpec[];
  expanded?: boolean;
}) {
  if (!charts || charts.length === 0) return null;
  return (
    <div className={expanded ? "grid gap-3 md:grid-cols-2" : "space-y-2"}>
      {charts.map((ch) =>
        ch.kind === "donut" ? (
          <ReportDonutChart key={ch.id} spec={ch} compact={!expanded} />
        ) : (
          <ReportBarChart key={ch.id} spec={ch} />
        ),
      )}
    </div>
  );
}

function BreakdownSection({
  title,
  items,
  expanded,
  onToggleShowAll,
  showAll,
}: {
  title: string;
  items: AiReportBreakdownItem[];
  expanded?: boolean;
  showAll: boolean;
  onToggleShowAll: () => void;
}) {
  if (items.length === 0) return null;
  const maxItems = expanded || showAll ? items.length : 8;
  const visible = items.slice(0, maxItems);

  return (
    <div className="rounded-lg border border-zinc-200/90 bg-zinc-50/70 p-2.5 dark:border-zinc-700/80 dark:bg-zinc-800/40">
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-300">
          {title}
        </p>
        {!expanded && items.length > 8 && (
          <button
            type="button"
            onClick={onToggleShowAll}
            className="text-[10px] font-semibold text-indigo-600 hover:underline dark:text-indigo-400 cursor-pointer"
          >
            {showAll ? "Show top 8" : `Show all ${items.length}`}
          </button>
        )}
      </div>
      <div className={expanded ? "grid gap-2.5 sm:grid-cols-2" : "space-y-2"}>
        {visible.map((item) => {
          const max = Math.max(1, item.maxValue || item.value || 1);
          const pct = item.value <= 0 ? 0 : Math.min(100, Math.max(4, Math.round((item.value / max) * 100)));
          return (
            <div key={`${item.label}-${item.sublabel ?? ""}`} className="space-y-1">
              <div className="flex items-baseline justify-between gap-2">
                <div className="min-w-0">
                  <span className="text-[11px] font-semibold text-zinc-900 dark:text-zinc-100">
                    {item.label}
                  </span>
                  {item.sublabel && (
                    <span className="ml-1.5 text-[10px] text-zinc-500 dark:text-zinc-400">
                      ({item.sublabel})
                    </span>
                  )}
                </div>
                <span className="shrink-0 font-code text-[10.5px] font-bold text-zinc-800 dark:text-zinc-200">
                  {item.displayValue}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-200/80 dark:bg-zinc-700">
                <div
                  className={`h-full rounded-full transition-all ${BAR_TONE[item.tone ?? "default"]}`}
                  style={{ width: `${pct}%` }}
                />
              </div>
              {item.badges && item.badges.length > 0 && (
                <div className="flex flex-wrap gap-1 pt-0.5">
                  {item.badges.map((badge) => (
                    <span
                      key={badge}
                      className="rounded bg-white px-1.5 py-0.5 text-[9.5px] font-medium text-zinc-600 ring-1 ring-zinc-200/80 dark:bg-zinc-900 dark:text-zinc-300 dark:ring-zinc-700"
                    >
                      {badge}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DetailCardsList({
  report,
  rows,
}: {
  report: AiBuiltReport;
  rows: (string | number)[][];
}) {
  if (rows.length === 0) {
    return (
      <div className="rounded-lg border border-zinc-200 px-3 py-5 text-center text-[11px] text-zinc-400 dark:border-zinc-700">
        No matching records found.
      </div>
    );
  }

  const isProjectTaskTable =
    report.headers[0] === "Project" && report.headers[1] === "Task";

  return (
    <div className="max-h-72 space-y-2 overflow-y-auto pr-0.5">
      {rows.map((row, idx) => {
        const primaryTitle = isProjectTaskTable
          ? String(row[1] ?? "Untitled")
          : String(row[0] ?? "Record");
        const secondaryBadge = isProjectTaskTable
          ? String(row[0] ?? "")
          : report.headers[1] === "Department"
            ? String(row[1] ?? "")
            : "";

        const statusCellIdx = report.headers.findIndex((h) =>
          /^(status|priority)/i.test(h),
        );
        const priorityIdx = report.headers.findIndex((h) => h === "Priority");
        const statusVal = statusCellIdx >= 0 ? String(row[statusCellIdx] ?? "") : "";
        const priorityVal = priorityIdx >= 0 && priorityIdx !== statusCellIdx ? String(row[priorityIdx] ?? "") : "";

        const skipIdx = new Set<number>();
        if (isProjectTaskTable) {
          skipIdx.add(0);
          skipIdx.add(1);
        } else {
          skipIdx.add(0);
          if (report.headers[1] === "Department") skipIdx.add(1);
        }
        if (statusCellIdx >= 0) skipIdx.add(statusCellIdx);
        if (priorityIdx >= 0) skipIdx.add(priorityIdx);

        const detailFields = report.headers
          .map((h, i) => ({ header: h, value: String(row[i] ?? "—"), index: i }))
          .filter((f) => !skipIdx.has(f.index));

        const statusCls = statusVal ? getStatusPillClass(statusVal) : null;
        const prioCls = priorityVal ? getStatusPillClass(priorityVal) : null;

        return (
          <div
            key={idx}
            className="rounded-lg border border-zinc-200/90 bg-white p-2.5 shadow-2xs dark:border-zinc-700/80 dark:bg-zinc-900/90"
          >
            <div className="flex flex-wrap items-start justify-between gap-1.5">
              <div className="min-w-0 flex-1">
                <p className="break-words text-[11.5px] font-bold leading-snug text-zinc-900 dark:text-white">
                  {primaryTitle}
                </p>
                {secondaryBadge && (
                  <span className="mt-1 inline-block rounded bg-indigo-50 px-1.5 py-0.5 text-[9.5px] font-semibold text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300">
                    {secondaryBadge}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1">
                {statusVal && (
                  <span
                    className={`rounded-full px-2 py-0.5 text-[9.5px] font-semibold capitalize ${
                      statusCls ??
                      "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                    }`}
                  >
                    {statusVal}
                  </span>
                )}
                {priorityVal && (
                  <span
                    className={`rounded-full px-2 py-0.5 text-[9.5px] font-semibold capitalize ${
                      prioCls ??
                      "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                    }`}
                  >
                    {priorityVal}
                  </span>
                )}
              </div>
            </div>

            {detailFields.length > 0 && (
              <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 border-t border-zinc-100 pt-1.5 text-[10.5px] dark:border-zinc-800">
                {detailFields.map((f) => (
                  <div key={f.header} className="min-w-0">
                    <span className="text-zinc-400 dark:text-zinc-500">{f.header}: </span>
                    <span className="break-words font-medium text-zinc-800 dark:text-zinc-200">
                      {f.value || "—"}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export default function AiReportCard({ draft, role }: Props) {
  const [initialPeriod] = useState(() => resolveInitialPeriodState(draft));
  const [overrideSpec, setOverrideSpec] = useState<PeriodOverrideSpec | null>(null);
  const [selectedKey, setSelectedKey] = useState<PeriodSelectKey>(initialPeriod.key);
  const [customFrom, setCustomFrom] = useState<string>(initialPeriod.fromYmd);
  const [customTo, setCustomTo] = useState<string>(initialPeriod.toYmd);
  const [showCustomPicker, setShowCustomPicker] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<AiBuiltReport | null>(null);
  const [viewMode, setViewMode] = useState<"visuals" | "details" | "table">("visuals");
  const [expanded, setExpanded] = useState(false);
  const [showAllBreakdowns, setShowAllBreakdowns] = useState(false);
  const [showAllRows, setShowAllRows] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [sortColIdx, setSortColIdx] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");

  const loadReport = useCallback(
    async (spec: PeriodOverrideSpec | null) => {
      setLoading(true);
      setError(null);
      try {
        const effectiveDraft: AdminAiGenerateReportDraft = spec
          ? {
              ...draft,
              title: undefined,
              period: spec.period,
              lastDays: spec.lastDays,
              startDate: spec.startDate,
              endDate: spec.endDate,
            }
          : draft;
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
    void loadReport(overrideSpec);
  }, [loadReport, overrideSpec]);

  const handleSelectPeriodKey = (nextKey: PeriodSelectKey) => {
    setSelectedKey(nextKey);
    setStatusFilter("all");
    setFilterText("");
    if (nextKey === "custom") {
      setShowCustomPicker(true);
      const from = customFrom || shiftYmd(cairoYmd(), -9);
      const to = customTo || cairoYmd();
      const [a, b] = from <= to ? [from, to] : [to, from];
      setOverrideSpec({ key: "custom", period: "cycle", startDate: a, endDate: b });
      return;
    }
    setShowCustomPicker(false);
    if (nextKey === "10d" || nextKey === "14d" || nextKey === "30d") {
      const n = nextKey === "10d" ? 10 : nextKey === "14d" ? 14 : 30;
      const to = cairoYmd();
      const from = shiftYmd(to, -(n - 1));
      setCustomFrom(from);
      setCustomTo(to);
      setOverrideSpec({
        key: nextKey,
        period: "cycle",
        lastDays: n,
        startDate: from,
        endDate: to,
      });
      return;
    }
    setOverrideSpec({ key: nextKey, period: nextKey });
  };

  const handleApplyCustomRange = () => {
    if (!customFrom || !customTo) return;
    const [a, b] = customFrom <= customTo ? [customFrom, customTo] : [customTo, customFrom];
    setCustomFrom(a);
    setCustomTo(b);
    setSelectedKey("custom");
    setStatusFilter("all");
    setFilterText("");
    setShowCustomPicker(false);
    setOverrideSpec({ key: "custom", period: "cycle", startDate: a, endDate: b });
  };

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  const statusColumnIdx = useMemo(() => {
    if (!report) return -1;
    return report.headers.findIndex((h) => /^(status|stage|source|decision)/i.test(h));
  }, [report]);

  const statusChipOptions = useMemo(() => {
    if (!report || statusColumnIdx < 0) return [];
    const counts = new Map<string, number>();
    for (const r of report.rows) {
      const val = String(r[statusColumnIdx] ?? "").trim();
      if (!val || val === "—") continue;
      counts.set(val, (counts.get(val) ?? 0) + 1);
    }
    if (counts.size <= 1) return [];
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([value, count]) => ({ value, count }));
  }, [report, statusColumnIdx]);

  const filteredRows = useMemo(() => {
    if (!report) return [];
    const q = filterText.trim().toLowerCase();
    let rows = report.rows;
    if (statusFilter !== "all" && statusColumnIdx >= 0) {
      rows = rows.filter(
        (r) => String(r[statusColumnIdx] ?? "").trim().toLowerCase() === statusFilter.toLowerCase(),
      );
    }
    if (q) {
      rows = rows.filter((r) =>
        r.some((cell) => String(cell ?? "").toLowerCase().includes(q)),
      );
    }
    if (sortColIdx !== null && sortColIdx >= 0 && sortColIdx < report.headers.length) {
      const col = sortColIdx;
      rows = [...rows].sort((a, b) => {
        const av = a[col] ?? "";
        const bv = b[col] ?? "";
        const an = Number(av);
        const bn = Number(bv);
        let cmp = 0;
        if (typeof av === "number" && typeof bv === "number") {
          cmp = an - bn;
        } else if (Number.isFinite(an) && Number.isFinite(bn) && av !== "" && bv !== "") {
          cmp = an - bn;
        } else {
          cmp = String(av).localeCompare(String(bv));
        }
        return sortDir === "asc" ? cmp : -cmp;
      });
    }
    return rows;
  }, [report, filterText, statusFilter, statusColumnIdx, sortColIdx, sortDir]);

  const handleToggleSortCol = (idx: number) => {
    if (sortColIdx === idx) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortColIdx(idx);
      setSortDir("desc");
    }
  };

  const handleExportCsv = () => {
    if (!report) return;
    downloadCsv([report.headers, ...filteredRows], report.csvFilename);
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

  const isHrCycle =
    draft.reportType === "attendance" ||
    draft.reportType === "payroll" ||
    draft.reportType === "executive_overview" ||
    draft.reportType === "worker_scorecard";
  const customRangeLabel = customFrom && customTo ? `${customFrom} → ${customTo}` : "Custom Range";
  const hasActiveRowFilter = statusFilter !== "all" || filterText.trim() !== "";

  const inlineRows = showAllRows ? filteredRows : filteredRows.slice(0, 12);

  const renderTable = (rowsToRender: (string | number)[][], isFullModal: boolean) => (
    <div
      className={`${
        isFullModal ? "max-h-[55vh]" : "max-h-60"
      } overflow-auto rounded-lg border border-zinc-200 dark:border-zinc-700`}
    >
      <table className="w-full border-collapse text-left text-[11px]">
        <thead className="sticky top-0 z-10 bg-zinc-900 text-white dark:bg-zinc-800">
          <tr>
            {report?.headers.map((h, hIdx) => (
              <th
                key={h}
                onClick={() => handleToggleSortCol(hIdx)}
                className="cursor-pointer select-none whitespace-nowrap px-2.5 py-2 font-semibold hover:bg-zinc-800 dark:hover:bg-zinc-700"
                title="Click to sort by column"
              >
                <span>{h}</span>
                {sortColIdx === hIdx && (
                  <span className="ml-1 text-[9px] opacity-80">
                    {sortDir === "asc" ? "▲" : "▼"}
                  </span>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {rowsToRender.length === 0 ? (
            <tr>
              <td
                colSpan={report?.headers.length ?? 1}
                className="px-3 py-4 text-center text-zinc-400"
              >
                No records found for this period.
              </td>
            </tr>
          ) : (
            rowsToRender.map((r, rIdx) => (
              <tr key={rIdx} className="hover:bg-zinc-50 dark:hover:bg-zinc-800/50">
                {r.map((cell, cIdx) => {
                  const text = String(cell ?? "");
                  const pillCls = getStatusPillClass(text);
                  return (
                    <td
                      key={cIdx}
                      className={`${
                        isFullModal ? "max-w-[280px] break-words" : "max-w-[220px] truncate whitespace-nowrap"
                      } px-2.5 py-1.5 text-zinc-700 dark:text-zinc-200`}
                      title={text}
                    >
                      {pillCls ? (
                        <span
                          className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold capitalize ${pillCls}`}
                        >
                          {text}
                        </span>
                      ) : (
                        text
                      )}
                    </td>
                  );
                })}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );

  return (
    <div
      dir="ltr"
      className="mt-3 rounded-xl border border-indigo-200/80 bg-white p-3 text-xs shadow-xs dark:border-indigo-900/60 dark:bg-zinc-900"
    >
      <div className="mb-2.5 space-y-1.5">
        {/* Row 1: Badge + Actions */}
        <div className="flex items-center justify-between gap-2">
          <span className="truncate font-code text-[10px] font-bold uppercase tracking-wider text-indigo-700 dark:text-indigo-400">
            Live Report · {draft.reportType.replace(/_/g, " ")}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadReport(overrideSpec)}
              className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[10.5px] font-semibold text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
            >
              {loading ? "Loading…" : "Refresh"}
            </button>
            {report && (
              <button
                type="button"
                onClick={() => setExpanded(true)}
                className="rounded-lg border border-indigo-200 bg-indigo-50 px-2 py-1 text-[10.5px] font-semibold text-indigo-700 hover:bg-indigo-100 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300 cursor-pointer"
                title="Open full-width report view"
              >
                ⤢ Full View
              </button>
            )}
          </div>
        </div>

        {/* Row 2: Full-width bilingual title */}
        <p
          dir="auto"
          className="break-words text-[13px] font-bold leading-snug text-zinc-900 dark:text-white"
        >
          {report?.title || draft.title || "Studio Report"}
        </p>

        {/* Row 3: Period presets + Custom range toggle */}
        <div className="flex flex-wrap items-center gap-1.5">
          <select
            value={selectedKey}
            disabled={loading}
            onChange={(e) => handleSelectPeriodKey(e.target.value as PeriodSelectKey)}
            aria-label="Report period"
            className="min-w-[140px] max-w-[210px] rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[10.5px] font-medium text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
          >
            {selectedKey === "custom" && <option value="custom">{customRangeLabel}</option>}
            <option value="today">Today</option>
            <option value="week">Last 7 Days</option>
            <option value="10d">Last 10 Days</option>
            <option value="14d">Last 14 Days</option>
            <option value="30d">Last 30 Days</option>
            {isHrCycle && <option value="cycle">Payroll Cycle</option>}
            <option value="month">This Month</option>
            <option value="all">{isHrCycle ? "Full Year" : "All Time"}</option>
            {selectedKey !== "custom" && <option value="custom">Custom Range…</option>}
          </select>
          <button
            type="button"
            disabled={loading}
            onClick={() => setShowCustomPicker((prev) => !prev)}
            className={`rounded-lg border px-2 py-1 text-[10.5px] font-semibold transition cursor-pointer ${
              showCustomPicker || selectedKey === "custom"
                ? "border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300"
                : "border-zinc-200 bg-zinc-50 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
            }`}
            title="Pick custom start & end date"
          >
            📅 Range
          </button>
        </div>

        {/* Collapsible Custom From → To Date Picker */}
        {showCustomPicker && (
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-indigo-200/80 bg-indigo-50/50 p-2 dark:border-indigo-800/60 dark:bg-indigo-950/30">
            <label className="flex items-center gap-1 text-[10px] font-semibold text-zinc-600 dark:text-zinc-300">
              From
              <input
                type="date"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                className="rounded border border-zinc-300 bg-white px-1.5 py-0.5 text-[10.5px] text-zinc-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
              />
            </label>
            <label className="flex items-center gap-1 text-[10px] font-semibold text-zinc-600 dark:text-zinc-300">
              To
              <input
                type="date"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
                className="rounded border border-zinc-300 bg-white px-1.5 py-0.5 text-[10.5px] text-zinc-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
              />
            </label>
            <button
              type="button"
              disabled={loading || !customFrom || !customTo}
              onClick={handleApplyCustomRange}
              className="rounded bg-indigo-600 px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-indigo-700 disabled:opacity-50 cursor-pointer"
            >
              Apply
            </button>
            <button
              type="button"
              onClick={() => setShowCustomPicker(false)}
              className="rounded border border-zinc-300 bg-white px-2 py-1 text-[10px] font-medium text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300 cursor-pointer"
            >
              Close
            </button>
          </div>
        )}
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="font-code text-[10px] text-zinc-500 dark:text-zinc-400">
                {report.periodLabel} · {filteredRows.length}
                {filteredRows.length !== report.rows.length ? `/${report.rows.length}` : ""} row
                {filteredRows.length === 1 ? "" : "s"}
              </p>
              {hasActiveRowFilter && (
                <button
                  type="button"
                  onClick={() => {
                    setStatusFilter("all");
                    setFilterText("");
                  }}
                  className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[9.5px] font-semibold text-amber-800 hover:bg-amber-200 dark:bg-amber-950/60 dark:text-amber-200 cursor-pointer"
                >
                  Filtered · Clear ✕
                </button>
              )}
            </div>
            <div className="inline-flex rounded-lg border border-zinc-200 bg-zinc-100/80 p-0.5 dark:border-zinc-700 dark:bg-zinc-800">
              {(
                [
                  { id: "visuals", label: "Visuals" },
                  { id: "details", label: "Cards" },
                  { id: "table", label: "Table" },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setViewMode(tab.id)}
                  className={`rounded-md px-2 py-0.5 text-[10px] font-semibold transition-colors cursor-pointer ${
                    viewMode === tab.id
                      ? "bg-white text-zinc-900 shadow-2xs dark:bg-zinc-900 dark:text-white"
                      : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {/* KPI Strip (untruncated labels) */}
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
            {report.kpis.map((k) => (
              <div
                key={k.label}
                className={`rounded-lg border px-2.5 py-1.5 ${KPI_TONE[k.tone ?? "default"]}`}
              >
                <p className="whitespace-normal text-[9.5px] font-semibold uppercase leading-tight tracking-wide opacity-75">
                  {k.label}
                </p>
                <p className="mt-0.5 text-xs font-bold">{k.value}</p>
              </div>
            ))}
          </div>

          {/* Visuals Tab: SVG Donut / Bar Charts + Breakdown Bars */}
          {viewMode === "visuals" && (
            <>
              <ReportChartsGrid charts={report.charts} />
              {report.breakdowns && report.breakdowns.length > 0 && (
                <BreakdownSection
                  title={report.breakdownTitle || "Breakdown"}
                  items={report.breakdowns}
                  showAll={showAllBreakdowns}
                  onToggleShowAll={() => setShowAllBreakdowns((prev) => !prev)}
                />
              )}
            </>
          )}

          {/* Quick Status Chips + Search Filter */}
          {statusChipOptions.length > 0 && (
            <div className="flex flex-wrap gap-1">
              <button
                type="button"
                onClick={() => setStatusFilter("all")}
                className={`rounded-full px-2 py-0.5 text-[9.5px] font-semibold transition cursor-pointer ${
                  statusFilter === "all"
                    ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900"
                    : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
                }`}
              >
                All ({report.rows.length})
              </button>
              {statusChipOptions.map((chip) => (
                <button
                  key={chip.value}
                  type="button"
                  onClick={() =>
                    setStatusFilter((cur) => (cur === chip.value ? "all" : chip.value))
                  }
                  className={`rounded-full px-2 py-0.5 text-[9.5px] font-semibold capitalize transition cursor-pointer ${
                    statusFilter.toLowerCase() === chip.value.toLowerCase()
                      ? "bg-indigo-600 text-white"
                      : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
                  }`}
                >
                  {chip.value} ({chip.count})
                </button>
              ))}
            </div>
          )}

          {report.rows.length > 3 && (
            <input
              type="search"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filter rows by project, worker, or status…"
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11px] text-zinc-800 placeholder:text-zinc-400 focus:border-indigo-400 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
            />
          )}

          {/* Cards or Table (and compact preview when in Visuals mode) */}
          {viewMode === "table" ? (
            renderTable(inlineRows, false)
          ) : (
            <DetailCardsList report={report} rows={inlineRows} />
          )}

          {filteredRows.length > 12 && (
            <div className="flex items-center justify-between gap-2 text-[10px] text-zinc-500">
              <span>
                Showing {inlineRows.length} of {filteredRows.length} matching rows
              </span>
              <button
                type="button"
                onClick={() => setShowAllRows((prev) => !prev)}
                className="font-semibold text-indigo-600 hover:underline dark:text-indigo-400 cursor-pointer"
              >
                {showAllRows ? "Show fewer" : `Show all ${filteredRows.length} rows`}
              </button>
            </div>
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

      {/* Expanded Full-Width Modal (rendered above drawer z-[90]) */}
      {expanded &&
        report &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="mft-no-print fixed inset-0 z-[120] flex items-center justify-center bg-zinc-950/60 p-4 backdrop-blur-xs"
            onClick={(e) => {
              if (e.target === e.currentTarget) setExpanded(false);
            }}
          >
            <div
              dir="ltr"
              className="flex max-h-[90vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 bg-zinc-50 px-5 py-3.5 dark:border-zinc-800 dark:bg-zinc-950">
                <div className="min-w-0">
                  <span className="font-code text-[10px] font-bold uppercase tracking-wider text-indigo-700 dark:text-indigo-400">
                    Live Report · {draft.reportType.replace(/_/g, " ")}
                  </span>
                  <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                    {report.title}
                  </h3>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">
                    {report.subtitle} · {report.periodLabel} · {report.generatedAt}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleExportCsv}
                    className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 cursor-pointer"
                  >
                    ⬇ Export CSV
                  </button>
                  <button
                    type="button"
                    onClick={() => openPrintableReportWindow(report)}
                    className="rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-zinc-800 dark:bg-white dark:text-zinc-950 cursor-pointer"
                  >
                    🖨 Print / PDF
                  </button>
                  <button
                    type="button"
                    onClick={() => setExpanded(false)}
                    className="rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
                  >
                    ✕ Close
                  </button>
                </div>
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto p-5">
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
                  {report.kpis.map((k) => (
                    <div
                      key={k.label}
                      className={`rounded-xl border px-3 py-2.5 ${KPI_TONE[k.tone ?? "default"]}`}
                    >
                      <p className="whitespace-normal text-[10px] font-semibold uppercase tracking-wide opacity-75">
                        {k.label}
                      </p>
                      <p className="mt-1 text-base font-bold">{k.value}</p>
                    </div>
                  ))}
                </div>

                <ReportChartsGrid charts={report.charts} expanded />

                {report.breakdowns && report.breakdowns.length > 0 && (
                  <BreakdownSection
                    title={report.breakdownTitle || "Breakdown"}
                    items={report.breakdowns}
                    expanded
                    showAll
                    onToggleShowAll={() => {}}
                  />
                )}

                {statusChipOptions.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => setStatusFilter("all")}
                      className={`rounded-full px-2.5 py-1 text-[10.5px] font-semibold transition cursor-pointer ${
                        statusFilter === "all"
                          ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900"
                          : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
                      }`}
                    >
                      All ({report.rows.length})
                    </button>
                    {statusChipOptions.map((chip) => (
                      <button
                        key={chip.value}
                        type="button"
                        onClick={() =>
                          setStatusFilter((cur) => (cur === chip.value ? "all" : chip.value))
                        }
                        className={`rounded-full px-2.5 py-1 text-[10.5px] font-semibold capitalize transition cursor-pointer ${
                          statusFilter.toLowerCase() === chip.value.toLowerCase()
                            ? "bg-indigo-600 text-white"
                            : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
                        }`}
                      >
                        {chip.value} ({chip.count})
                      </button>
                    ))}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                    All Records ({filteredRows.length} of {report.rows.length})
                  </p>
                  <input
                    type="search"
                    value={filterText}
                    onChange={(e) => setFilterText(e.target.value)}
                    placeholder="Filter any column…"
                    className="w-full max-w-xs rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs text-zinc-800 placeholder:text-zinc-400 focus:border-indigo-400 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
                  />
                </div>

                {renderTable(filteredRows, true)}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
