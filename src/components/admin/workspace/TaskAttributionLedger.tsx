"use client";

import { Fragment, useCallback, useMemo, useState } from "react";
import Link from "next/link";
import {
  getTaskAssignerKey,
  getTaskAssignerLabel,
  getTaskCreatorLabel,
  hasDistinctCreator,
} from "@/lib/admin/taskAttribution";
import {
  summarizeTaskAssigners,
  type WorkspaceAccount,
} from "@/lib/admin/workspace";
import {
  PRIORITY_CONFIG,
  STATUS_CONFIG,
  getAssigneeIds,
  parseDate,
  type Project,
  type TaskRow,
  type Worker,
} from "@/components/admin/projects/types";

interface Props {
  tasks: TaskRow[];
  projects: Project[];
  accounts: WorkspaceAccount[];
  workers: Worker[];
  /** When set, locks the ledger to tasks assigned by this email (AM "Tasks I Assigned" view). */
  lockedAssignerEmail?: string | null;
  initialAssignerFilter?: string;
}

function formatShortDate(raw: unknown): string {
  const d = parseDate(raw as Parameters<typeof parseDate>[0]);
  if (!d) return "—";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export default function TaskAttributionLedger({
  tasks,
  projects,
  accounts,
  workers,
  lockedAssignerEmail = null,
  initialAssignerFilter = "all",
}: Props) {
  const [assignerFilter, setAssignerFilter] = useState(
    lockedAssignerEmail ? lockedAssignerEmail.toLowerCase() : initialAssignerFilter,
  );
  const [workerFilter, setWorkerFilter] = useState("all");
  const [accountFilter, setAccountFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);

  const workerMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of workers) map.set(w.id, `${w.firstName} ${w.lastName}`.trim());
    return map;
  }, [workers]);

  const projectMap = useMemo(() => {
    const map = new Map<string, Project>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const accountById = useMemo(() => {
    const map = new Map<string, WorkspaceAccount>();
    for (const a of accounts) map.set(a.id, a);
    return map;
  }, [accounts]);

  const scopedTasks = useMemo(() => {
    if (!lockedAssignerEmail) return tasks;
    const clean = lockedAssignerEmail.trim().toLowerCase();
    return tasks.filter(
      (t) =>
        (t.assignedByEmail || "").trim().toLowerCase() === clean ||
        (!(t.assignedByEmail || "").trim() && (t.createdByEmail || "").trim().toLowerCase() === clean),
    );
  }, [tasks, lockedAssignerEmail]);

  const assignerSummaries = useMemo(
    () => summarizeTaskAssigners(scopedTasks),
    [scopedTasks],
  );

  const resolveTaskAccount = useCallback(
    (t: TaskRow): WorkspaceAccount | null => {
      if (t.accountId && accountById.has(t.accountId)) return accountById.get(t.accountId)!;
      if (t.projectId) {
        const proj = projectMap.get(t.projectId);
        if (proj?.accountId && accountById.has(proj.accountId)) return accountById.get(proj.accountId)!;
        const byLink = accounts.find((a) => (a.linkedProjectIds ?? []).includes(t.projectId!));
        if (byLink) return byLink;
      }
      return null;
    },
    [accountById, projectMap, accounts],
  );

  const filteredTasks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return scopedTasks.filter((t) => {
      if (!lockedAssignerEmail && assignerFilter !== "all" && getTaskAssignerKey(t) !== assignerFilter) {
        return false;
      }
      if (statusFilter !== "all" && t.status !== statusFilter) return false;
      if (workerFilter !== "all" && !getAssigneeIds(t.assignedTo).includes(workerFilter)) {
        return false;
      }
      if (accountFilter !== "all") {
        const acc = resolveTaskAccount(t);
        if (accountFilter === "none" && acc) return false;
        if (accountFilter !== "none" && acc?.id !== accountFilter) return false;
      }
      if (!q) return true;
      const assigneeText = getAssigneeIds(t.assignedTo)
        .map((id) => workerMap.get(id) || id)
        .join(" ")
        .toLowerCase();
      const assignerText = getTaskAssignerLabel(t, "").toLowerCase();
      const accName = (resolveTaskAccount(t)?.name || t.accountName || "").toLowerCase();
      const projName = (t.projectName || (t.projectId ? projectMap.get(t.projectId)?.name : "") || "").toLowerCase();
      return (
        (t.title || "").toLowerCase().includes(q) ||
        assigneeText.includes(q) ||
        assignerText.includes(q) ||
        accName.includes(q) ||
        projName.includes(q)
      );
    });
  }, [
    scopedTasks,
    lockedAssignerEmail,
    assignerFilter,
    statusFilter,
    workerFilter,
    accountFilter,
    search,
    workerMap,
    projectMap,
    resolveTaskAccount,
  ]);

  const approvedWorkers = useMemo(
    () => workers.filter((w) => !w.status || w.status === "approved").sort((a, b) => a.firstName.localeCompare(b.firstName)),
    [workers],
  );

  return (
    <div className="space-y-4">
      {/* Assigner Summary Pills (Super Admin cross-team overview) */}
      {!lockedAssignerEmail && assignerSummaries.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setAssignerFilter("all")}
            className={`cursor-pointer rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors ${
              assignerFilter === "all"
                ? "border-zinc-900 bg-zinc-900 text-white"
                : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
            }`}
          >
            All Assigners <span className="ml-1 font-code opacity-80">{scopedTasks.length}</span>
          </button>
          {assignerSummaries.map((a) => {
            const selected = assignerFilter === a.key;
            return (
              <button
                key={a.key}
                type="button"
                onClick={() => setAssignerFilter(selected ? "all" : a.key)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors ${
                  selected
                    ? "border-sky-600 bg-sky-600 text-white"
                    : "border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50"
                }`}
              >
                <span>{a.name}</span>
                <span className={`rounded-full px-1.5 py-[1px] font-code text-[10px] font-bold ${selected ? "bg-white/20 text-white" : "bg-zinc-100 text-zinc-700"}`}>
                  {a.count}
                </span>
                {a.pendingReviewCount > 0 && (
                  <span className={`rounded-full px-1.5 py-[1px] font-code text-[9.5px] font-bold ${selected ? "bg-amber-300 text-amber-950" : "bg-amber-50 text-amber-800"}`}>
                    {a.pendingReviewCount} rev
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Filter Bar */}
      <div className="ui-card flex flex-wrap items-center justify-between gap-2.5 p-3.5">
        <div className="flex flex-1 flex-wrap items-center gap-2 min-w-[240px]">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search task, assigner, worker, account, project..."
            aria-label="Search task attribution ledger"
            className="min-w-[210px] flex-1 max-w-sm rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-xs text-zinc-900 focus:border-zinc-900 focus:bg-white focus:outline-none"
          />

          <select
            value={accountFilter}
            onChange={(e) => setAccountFilter(e.target.value)}
            aria-label="Filter by workspace account"
            className="cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-xs font-medium text-zinc-700"
          >
            <option value="all">All Accounts</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} ({a.ownerName})
              </option>
            ))}
            <option value="none">No Linked Account</option>
          </select>

          <select
            value={workerFilter}
            onChange={(e) => setWorkerFilter(e.target.value)}
            aria-label="Filter by assigned worker"
            className="cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-xs font-medium text-zinc-700"
          >
            <option value="all">All Workers</option>
            {approvedWorkers.map((w) => (
              <option key={w.id} value={w.id}>
                {w.firstName} {w.lastName}
              </option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filter by status"
            className="cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-xs font-medium text-zinc-700"
          >
            <option value="all">All Statuses</option>
            <option value="assigned">To Do</option>
            <option value="in-progress">In Progress</option>
            <option value="pending-approval">Pending Review</option>
            <option value="completed">Completed</option>
          </select>

          {(search || workerFilter !== "all" || accountFilter !== "all" || statusFilter !== "all" || (!lockedAssignerEmail && assignerFilter !== "all")) && (
            <button
              type="button"
              onClick={() => {
                setSearch("");
                setWorkerFilter("all");
                setAccountFilter("all");
                setStatusFilter("all");
                if (!lockedAssignerEmail) setAssignerFilter("all");
              }}
              className="cursor-pointer px-2 text-xs font-semibold text-red-600 hover:underline"
            >
              Reset
            </button>
          )}
        </div>

        <span className="font-code text-xs font-semibold text-zinc-500">
          {filteredTasks.length} of {scopedTasks.length} directives
        </span>
      </div>

      {/* Responsive Attribution Table */}
      {filteredTasks.length === 0 ? (
        <div className="ui-card p-12 text-center">
          <p className="text-sm font-semibold text-zinc-900">
            {lockedAssignerEmail
              ? "No tasks assigned by you match these filters"
              : "No task attribution entries match your filters"}
          </p>
          <p className="mt-1 text-xs text-zinc-500">
            Tasks created or reassigned from My Workspace, Projects, Tasks, or Super AI appear here in real time.
          </p>
        </div>
      ) : (
        <div
          tabIndex={0}
          role="region"
          aria-labelledby="attribution-ledger-caption"
          className="ui-card mft-table-wrapper"
        >
          <table className="w-full min-w-[780px] text-left text-xs">
            <caption id="attribution-ledger-caption" className="sr-only">
              Task assignment attribution ledger showing who assigned each directive
            </caption>
            <thead>
              <tr className="border-b border-zinc-200 bg-zinc-50/95 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                <th scope="col" className="px-4 py-3">Assigned By</th>
                <th scope="col" className="px-4 py-3">Directive</th>
                <th scope="col" className="px-4 py-3">Assigned To</th>
                <th scope="col" className="px-4 py-3">Account / Project</th>
                <th scope="col" className="px-4 py-3">Status &amp; Priority</th>
                <th scope="col" className="px-4 py-3 text-right">Assigned</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {filteredTasks.map((t) => {
                const assignerName = getTaskAssignerLabel(t);
                const creatorDifferent = hasDistinctCreator(t);
                const acc = resolveTaskAccount(t);
                const projName =
                  t.projectName || (t.projectId ? projectMap.get(t.projectId)?.name : "") || "";
                const assigneeNames =
                  getAssigneeIds(t.assignedTo)
                    .map((id) => workerMap.get(id) || id)
                    .join(", ") ||
                  t.assignedWorkerName ||
                  "Unassigned";
                const stCfg = STATUS_CONFIG[t.status] ?? STATUS_CONFIG.assigned;
                const prCfg = PRIORITY_CONFIG[t.priority] ?? PRIORITY_CONFIG.medium;
                const history = Array.isArray(t.assignmentHistory) ? t.assignmentHistory : [];
                const isExpanded = expandedTaskId === t.id;

                return (
                  <Fragment key={t.id}>
                    <tr className="transition-colors hover:bg-zinc-50/80">
                      <td className="px-4 py-3 align-top">
                        <span className="inline-flex items-center rounded-lg border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-semibold text-sky-800">
                          {assignerName}
                        </span>
                        {creatorDifferent && (
                          <span className="mt-1 block text-[10px] text-zinc-400">
                            Created by {getTaskCreatorLabel(t)}
                          </span>
                        )}
                        {history.length > 1 && (
                          <button
                            type="button"
                            onClick={() => setExpandedTaskId(isExpanded ? null : t.id)}
                            className="mt-1 block cursor-pointer text-[10px] font-semibold text-red-600 hover:underline"
                          >
                            {isExpanded ? "Hide history" : `${history.length} handoffs ▾`}
                          </button>
                        )}
                      </td>

                      <td className="max-w-[260px] px-4 py-3 align-top">
                        <Link
                          href={`/admin/tasks?task=${encodeURIComponent(t.id)}`}
                          className="font-semibold text-zinc-950 hover:text-red-600 line-clamp-2"
                        >
                          {t.title}
                        </Link>
                        {t.department && (
                          <span className="mt-1 inline-block rounded-md bg-zinc-100 px-1.5 py-0.5 text-[10px] capitalize text-zinc-600">
                            {t.department}
                          </span>
                        )}
                      </td>

                      <td className="px-4 py-3 align-top font-medium text-zinc-800">
                        {assigneeNames}
                      </td>

                      <td className="px-4 py-3 align-top">
                        {acc || t.accountName ? (
                          <span className="inline-flex items-center rounded-md border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10.5px] font-semibold text-violet-800">
                            {acc?.name || t.accountName}
                            {acc?.ownerName ? ` · AM ${acc.ownerName}` : ""}
                          </span>
                        ) : null}
                        {projName ? (
                          <span className="mt-1 block text-[11px] text-zinc-600">{projName}</span>
                        ) : (
                          !acc && !t.accountName && <span className="text-zinc-400">—</span>
                        )}
                      </td>

                      <td className="px-4 py-3 align-top">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${stCfg.badge}`}>
                            {stCfg.label}
                          </span>
                          <span className={`rounded-full border px-2 py-0.5 text-[10px] ${prCfg.badge}`}>
                            {prCfg.label}
                          </span>
                        </div>
                      </td>

                      <td className="px-4 py-3 text-right align-top font-code text-[11px] tabular-nums text-zinc-500">
                        {formatShortDate(t.assignedAt || t.createdAt)}
                      </td>
                    </tr>

                    {isExpanded && history.length > 1 && (
                      <tr className="bg-zinc-50/70">
                        <td colSpan={6} className="px-6 py-3">
                          <p className="mb-2 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                            Assignment History ({history.length} events)
                          </p>
                          <ol className="space-y-1.5 border-l-2 border-sky-200 pl-3">
                            {history.map((h, i) => (
                              <li key={`${t.id}-h-${i}`} className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-700">
                                <span className="font-semibold text-sky-800">
                                  {h.assignedByName || h.assignedByEmail || "Admin"}
                                </span>
                                <span className="text-zinc-400">assigned to</span>
                                <span className="font-semibold text-zinc-900">{h.assignedWorkerName}</span>
                                <span className="font-code text-[10px] text-zinc-400">
                                  · {formatShortDate(h.assignedAt)}
                                </span>
                              </li>
                            ))}
                          </ol>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
