"use client";

import { Fragment, useCallback, useMemo, useState } from "react";
import Link from "next/link";
import { getAccountManagerDirectory, getAccountManagerProfile } from "@/lib/admin/nav";
import {
  LEGACY_ASSIGNER_KEY,
  getTaskCreatorLabel,
  hasDistinctCreator,
  resolveTaskAssigner,
} from "@/lib/admin/taskAttribution";
import {
  summarizeTaskAssigners,
  type WorkspaceAccount,
} from "@/lib/admin/workspace";
import { attributeLegacyTasks } from "@/lib/admin/workspaceStore";
import { confirmDialog, toast } from "@/lib/admin/feedback";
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
  /** Optional controlled assigner filter synced with parent AM workload cards. */
  externalAssignerFilter?: string;
  onExternalAssignerFilterChange?: (key: string) => void;
  initialAssignerFilter?: string;
  /** Enables Super Admin inline & bulk legacy task attribution tools. */
  isSuperAdmin?: boolean;
  actorName?: string;
}

function formatShortDate(raw: unknown): string {
  const d = parseDate(raw as Parameters<typeof parseDate>[0]);
  if (!d) return "—";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function taskSortTimestamp(t: TaskRow): number {
  const a = parseDate(t.assignedAt as Parameters<typeof parseDate>[0]);
  if (a) return a.getTime();
  const c = parseDate(t.createdAt as Parameters<typeof parseDate>[0]);
  if (c) return c.getTime();
  const u = parseDate(t.updatedAt as Parameters<typeof parseDate>[0]);
  if (u) return u.getTime();
  return 0;
}

function resolveCombinedAssigneeIds(t: TaskRow): string[] {
  const fromPrimary = getAssigneeIds(t.assignedTo);
  const fromMirror = Array.isArray(t.assignedWorkerIds)
    ? t.assignedWorkerIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  if (fromMirror.length === 0) return fromPrimary;
  if (fromPrimary.length === 0) return Array.from(new Set(fromMirror));
  return Array.from(new Set([...fromPrimary, ...fromMirror]));
}

export default function TaskAttributionLedger({
  tasks,
  projects,
  accounts,
  workers,
  lockedAssignerEmail = null,
  externalAssignerFilter,
  onExternalAssignerFilterChange,
  initialAssignerFilter = "all",
  isSuperAdmin = false,
  actorName = "Super Admin",
}: Props) {
  const [localAssignerFilter, setLocalAssignerFilter] = useState(
    lockedAssignerEmail ? lockedAssignerEmail.toLowerCase() : initialAssignerFilter,
  );
  const assignerFilter = lockedAssignerEmail
    ? lockedAssignerEmail.toLowerCase()
    : externalAssignerFilter !== undefined
      ? externalAssignerFilter
      : localAssignerFilter;

  const setAssignerFilter = useCallback(
    (next: string) => {
      if (lockedAssignerEmail) return;
      if (onExternalAssignerFilterChange) {
        onExternalAssignerFilterChange(next);
      } else {
        setLocalAssignerFilter(next);
      }
    },
    [lockedAssignerEmail, onExternalAssignerFilterChange],
  );

  const [workerFilter, setWorkerFilter] = useState("all");
  const [accountFilter, setAccountFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [bulkTargetEmail, setBulkTargetEmail] = useState("admin@mft.com");
  const [attributingId, setAttributingId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);

  const adminDirectory = useMemo(
    () => getAccountManagerDirectory({ includeSuperAdmin: true }),
    [],
  );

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

  const resolvedByTaskId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof resolveTaskAssigner>>();
    for (const t of tasks) {
      map.set(t.id, resolveTaskAssigner(t, workers));
    }
    return map;
  }, [tasks, workers]);

  const scopedTasks = useMemo(() => {
    if (!lockedAssignerEmail) return tasks;
    const clean = lockedAssignerEmail.trim().toLowerCase();
    return tasks.filter((t) => {
      const res = resolvedByTaskId.get(t.id);
      return Boolean(res && !res.isLegacy && (res.key === clean || res.email === clean));
    });
  }, [tasks, lockedAssignerEmail, resolvedByTaskId]);

  const assignerSummaries = useMemo(
    () => summarizeTaskAssigners(scopedTasks, workers),
    [scopedTasks, workers],
  );

  const legacyTasks = useMemo(
    () => scopedTasks.filter((t) => resolvedByTaskId.get(t.id)?.isLegacy),
    [scopedTasks, resolvedByTaskId],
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

  const legacyProjectOwnerMatches = useMemo(() => {
    const matches: Array<{
      taskId: string;
      targetEmail: string;
      targetName: string;
      targetRole: string;
    }> = [];
    for (const t of legacyTasks) {
      const proj = t.projectId ? projectMap.get(t.projectId) : null;
      const acc = resolveTaskAccount(t);
      const ownerEmail = (
        proj?.accountManagerEmail ||
        acc?.ownerEmail ||
        ""
      )
        .trim()
        .toLowerCase();
      if (!ownerEmail) continue;
      const prof = getAccountManagerProfile(ownerEmail, proj?.accountManagerName || acc?.ownerName);
      matches.push({
        taskId: t.id,
        targetEmail: prof.email,
        targetName: prof.name,
        targetRole: prof.role,
      });
    }
    return matches;
  }, [legacyTasks, projectMap, resolveTaskAccount]);

  const filteredTasks = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = scopedTasks.filter((t) => {
      const resolved = resolvedByTaskId.get(t.id) ?? resolveTaskAssigner(t, workers);
      if (!lockedAssignerEmail && assignerFilter !== "all") {
        if (assignerFilter === "legacy" || assignerFilter === LEGACY_ASSIGNER_KEY) {
          if (!resolved.isLegacy) return false;
        } else if (resolved.key !== assignerFilter && resolved.email !== assignerFilter) {
          return false;
        }
      }
      if (statusFilter !== "all" && t.status !== statusFilter) return false;
      const assigneeIds = resolveCombinedAssigneeIds(t);
      if (workerFilter !== "all" && !assigneeIds.includes(workerFilter)) {
        return false;
      }
      if (accountFilter !== "all") {
        const acc = resolveTaskAccount(t);
        if (accountFilter === "none" && acc) return false;
        if (accountFilter !== "none" && acc?.id !== accountFilter) return false;
      }
      if (!q) return true;
      const assigneeText = assigneeIds
        .map((id) => workerMap.get(id) || id)
        .join(" ")
        .toLowerCase();
      const assignerText = resolved.label.toLowerCase();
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

    // Always sort newest assignedAt || createdAt first so newly assigned tasks appear on top.
    return [...list].sort((a, b) => {
      const diff = taskSortTimestamp(b) - taskSortTimestamp(a);
      if (diff !== 0) return diff;
      return (a.title || "").localeCompare(b.title || "");
    });
  }, [
    scopedTasks,
    resolvedByTaskId,
    workers,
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
    () =>
      workers
        .filter((w) => w && (!w.status || w.status === "approved"))
        .sort((a, b) =>
          String(a.firstName ?? a.email ?? a.id ?? "").localeCompare(
            String(b.firstName ?? b.email ?? b.id ?? ""),
          ),
        ),
    [workers],
  );

  const handleAttributeSingleRow = async (taskId: string, targetEmail: string) => {
    if (!targetEmail || !isSuperAdmin) return;
    const prof = getAccountManagerProfile(targetEmail);
    setAttributingId(taskId);
    try {
      await attributeLegacyTasks({
        assignments: [
          {
            taskId,
            targetEmail: prof.email,
            targetName: prof.name,
            targetRole: prof.role,
          },
        ],
        actorName,
      });
      toast.success(`Attributed to ${prof.name}`);
    } catch (err) {
      console.error("[ledger] single legacy attribution failed", err);
      toast.error("Could not update task assigner");
    } finally {
      setAttributingId(null);
    }
  };

  const handleMatchLegacyFromProjectOwners = async () => {
    if (!isSuperAdmin || legacyProjectOwnerMatches.length === 0) return;
    const ok = await confirmDialog({
      title: `Match ${legacyProjectOwnerMatches.length} legacy task(s) from project owners?`,
      message:
        "Each unrecorded task whose project or account has an assigned Account Manager will be attributed to that project's owner.",
      confirmLabel: `Match ${legacyProjectOwnerMatches.length} tasks`,
    });
    if (!ok) return;
    setBulkBusy(true);
    try {
      const count = await attributeLegacyTasks({
        assignments: legacyProjectOwnerMatches,
        actorName,
      });
      toast.success(`Matched ${count} legacy task(s) to their project owners`);
    } catch (err) {
      console.error("[ledger] project owner backfill failed", err);
      toast.error("Could not match legacy tasks");
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkAttributeLegacy = async () => {
    if (!isSuperAdmin || legacyTasks.length === 0 || !bulkTargetEmail) return;
    const prof = getAccountManagerProfile(bulkTargetEmail);
    const visibleLegacy = filteredTasks.filter((t) => resolvedByTaskId.get(t.id)?.isLegacy);
    const targets = visibleLegacy.length > 0 && visibleLegacy.length < legacyTasks.length
      ? visibleLegacy
      : legacyTasks;
    const scopeText =
      targets.length < legacyTasks.length
        ? `${targets.length} filtered legacy task(s)`
        : `all ${targets.length} unrecorded legacy task(s)`;

    const ok = await confirmDialog({
      title: `Attribute ${scopeText} to ${prof.name}?`,
      message: `This will set "Assigned By" to ${prof.name} (${prof.email}) on ${scopeText}. Existing tasks that already have an assigner will not be touched.`,
      confirmLabel: `Attribute to ${prof.name}`,
    });
    if (!ok) return;
    setBulkBusy(true);
    try {
      const count = await attributeLegacyTasks({
        assignments: targets.map((t) => ({
          taskId: t.id,
          targetEmail: prof.email,
          targetName: prof.name,
          targetRole: prof.role,
        })),
        actorName,
      });
      toast.success(`Attributed ${count} legacy task(s) to ${prof.name}`);
    } catch (err) {
      console.error("[ledger] bulk legacy attribution failed", err);
      toast.error("Could not bulk-attribute legacy tasks");
    } finally {
      setBulkBusy(false);
    }
  };

  const visibleLegacyCount = useMemo(
    () => filteredTasks.filter((t) => resolvedByTaskId.get(t.id)?.isLegacy).length,
    [filteredTasks, resolvedByTaskId],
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
            const isLegacyPill = Boolean(a.isLegacy || a.key === LEGACY_ASSIGNER_KEY);
            return (
              <button
                key={a.key}
                type="button"
                onClick={() => setAssignerFilter(selected ? "all" : a.key)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors ${
                  selected
                    ? isLegacyPill
                      ? "border-amber-600 bg-amber-600 text-white"
                      : "border-sky-600 bg-sky-600 text-white"
                    : isLegacyPill
                      ? "border-amber-200 bg-amber-50/70 text-amber-800 hover:bg-amber-100/80"
                      : "border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50"
                }`}
              >
                <span>{a.name}</span>
                <span
                  className={`rounded-full px-1.5 py-[1px] font-code text-[10px] font-bold ${
                    selected
                      ? "bg-white/20 text-white"
                      : isLegacyPill
                        ? "bg-amber-100 text-amber-900"
                        : "bg-zinc-100 text-zinc-700"
                  }`}
                >
                  {a.count}
                </span>
                {a.pendingReviewCount > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-[1px] font-code text-[9.5px] font-bold ${
                      selected ? "bg-amber-300 text-amber-950" : "bg-amber-50 text-amber-800"
                    }`}
                  >
                    {a.pendingReviewCount} rev
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Super Admin Legacy Attribution Helper Bar */}
      {isSuperAdmin && !lockedAssignerEmail && legacyTasks.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200/90 bg-amber-50/70 px-4 py-3">
          <div className="min-w-0">
            <p className="text-xs font-bold text-amber-950">
              {legacyTasks.length} legacy task{legacyTasks.length === 1 ? "" : "s"} pre-date assigner tracking
            </p>
            <p className="mt-0.5 text-[11px] text-amber-800">
              New tasks automatically record who assigned them. You can attribute older rows individually below or in 1 click here.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {legacyProjectOwnerMatches.length > 0 && (
              <button
                type="button"
                disabled={bulkBusy}
                onClick={() => void handleMatchLegacyFromProjectOwners()}
                className="cursor-pointer rounded-xl border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-900 transition-colors hover:bg-amber-100/60 disabled:opacity-50"
              >
                Match from Project Owner ({legacyProjectOwnerMatches.length})
              </button>
            )}
            <div className="inline-flex items-center gap-1.5 rounded-xl border border-amber-300 bg-white p-1">
              <select
                value={bulkTargetEmail}
                onChange={(e) => setBulkTargetEmail(e.target.value)}
                disabled={bulkBusy}
                aria-label="Choose assigner for legacy backfill"
                className="cursor-pointer rounded-lg bg-transparent px-2 py-1 text-xs font-semibold text-zinc-800 focus:outline-none"
              >
                {adminDirectory.map((am) => (
                  <option key={am.email} value={am.email}>
                    {am.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={bulkBusy}
                onClick={() => void handleBulkAttributeLegacy()}
                className="cursor-pointer rounded-lg bg-zinc-900 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-zinc-700 disabled:opacity-50"
              >
                {bulkBusy
                  ? "Saving…"
                  : visibleLegacyCount > 0 && visibleLegacyCount < legacyTasks.length
                    ? `Attribute ${visibleLegacyCount} Filtered`
                    : `Attribute All (${legacyTasks.length})`}
              </button>
            </div>
          </div>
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
            <option value="assigned">Assigned</option>
            <option value="in-progress">In Progress</option>
            <option value="edit">AM Edit</option>
            <option value="pending-approval">Review by Sherif</option>
            <option value="completed">Completed</option>
          </select>

          {(search ||
            workerFilter !== "all" ||
            accountFilter !== "all" ||
            statusFilter !== "all" ||
            (!lockedAssignerEmail && assignerFilter !== "all")) && (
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
          {filteredTasks.length} of {scopedTasks.length} directives · newest first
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
            Tasks created or reassigned from My Workspace, Projects, Tasks, Workers, or Super AI appear here in real time.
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
                const resolved = resolvedByTaskId.get(t.id) ?? resolveTaskAssigner(t, workers);
                const creatorDifferent = !resolved.isLegacy && hasDistinctCreator(t, workers);
                const acc = resolveTaskAccount(t);
                const projName =
                  t.projectName || (t.projectId ? projectMap.get(t.projectId)?.name : "") || "";
                const assigneeNames =
                  resolveCombinedAssigneeIds(t)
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
                        {resolved.isLegacy ? (
                          <div className="space-y-1.5">
                            <span className="inline-flex items-center rounded-lg border border-amber-200 bg-amber-50/80 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                              {resolved.label}
                            </span>
                            {isSuperAdmin && !lockedAssignerEmail && (
                              <select
                                value=""
                                disabled={attributingId === t.id || bulkBusy}
                                aria-label={`Set assigner for ${t.title}`}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  if (val) void handleAttributeSingleRow(t.id, val);
                                }}
                                className="block cursor-pointer rounded-lg border border-zinc-200 bg-white px-2 py-0.5 text-[10.5px] font-medium text-zinc-700 hover:border-zinc-400 focus:border-zinc-900 focus:outline-none disabled:opacity-50"
                              >
                                <option value="">
                                  {attributingId === t.id ? "Saving…" : "Set assigner…"}
                                </option>
                                {adminDirectory.map((am) => (
                                  <option key={am.email} value={am.email}>
                                    {am.name}
                                  </option>
                                ))}
                              </select>
                            )}
                          </div>
                        ) : (
                          <>
                            <span className="inline-flex items-center rounded-lg border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-semibold text-sky-800">
                              {resolved.label}
                            </span>
                            {creatorDifferent && (
                              <span className="mt-1 block text-[10px] text-zinc-400">
                                Created by {getTaskCreatorLabel(t, workers)}
                              </span>
                            )}
                          </>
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
