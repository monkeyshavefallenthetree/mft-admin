"use client";

import { useMemo, useState } from "react";
import { getAuth } from "firebase/auth";
import { resolveAdminRole, type AdminRole } from "@/lib/admin/nav";
import type { WorkspaceAccount } from "@/lib/admin/workspace";
import { getTaskAssignerLabel } from "@/lib/admin/taskAttribution";
import {
  PRIORITY_CONFIG,
  STATUS_CONFIG,
  formatSmartDate,
  getAssigneeIds,
  getTaskBriefItems,
  getUnresolvedSherifEdits,
  getWorkerDisplayName,
  getWorkerSortKey,
  hasPendingSherifEdits,
  parseDate,
  sanitizeSubmissions,
  type Project,
  type TaskRow,
  type Worker,
} from "@/components/admin/projects/types";

interface Props {
  tasks: TaskRow[];
  projects: Project[];
  accounts: WorkspaceAccount[];
  workers: Worker[];
  unreadTaskIdSet: Set<string>;
  callerRole?: AdminRole;
  statusFilter: string;
  onStatusFilterChange: (next: string) => void;
  onOpenCreateTask: () => void;
  onSelectTask: (task: TaskRow) => void;
  onOpenEditTask: (task: TaskRow) => void;
  onApproveTask: (task: TaskRow) => Promise<void>;
  onRejectTask: (task: TaskRow) => Promise<void>;
  onQuickUpdateStatus?: (taskId: string, nextStatus: string) => Promise<void> | void;
  onDeleteTask: (taskId: string) => Promise<void>;
  onOpenProject: (projectId: string) => void;
}

export default function WorkspaceMyTasksTab({
  tasks,
  projects,
  accounts,
  workers,
  unreadTaskIdSet,
  callerRole,
  statusFilter,
  onStatusFilterChange,
  onOpenCreateTask,
  onSelectTask,
  onOpenEditTask,
  onApproveTask,
  onQuickUpdateStatus,
  onDeleteTask,
  onOpenProject,
}: Props) {
  const effectiveRole: AdminRole =
    callerRole ?? resolveAdminRole(getAuth().currentUser?.email) ?? "ops_admin";
  const isSuper = effectiveRole === "super_admin";
  const [search, setSearch] = useState("");
  const [projectFilter, setProjectFilter] = useState("all");
  const [accountFilter, setAccountFilter] = useState("all");
  const [workerFilter, setWorkerFilter] = useState("");

  const projectById = useMemo(() => {
    const map = new Map<string, Project>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const accountById = useMemo(() => {
    const map = new Map<string, WorkspaceAccount>();
    for (const a of accounts) map.set(a.id, a);
    return map;
  }, [accounts]);

  const workerNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of workers) {
      if (w?.id) map.set(w.id, getWorkerDisplayName(w));
    }
    return map;
  }, [workers]);

  const approvedWorkers = useMemo(
    () =>
      workers
        .filter((w) => w && (!w.status || w.status === "approved"))
        .sort((a, b) => getWorkerSortKey(a).localeCompare(getWorkerSortKey(b))),
    [workers],
  );

  const counts = useMemo(() => {
    let edit = 0;
    let review = 0;
    let inProgress = 0;
    let completed = 0;
    for (const t of tasks) {
      if (t.status === "edit") edit++;
      else if (t.status === "pending-approval") review++;
      else if (t.status === "in-progress") inProgress++;
      else if (t.status === "completed") completed++;
    }
    return { total: tasks.length, edit, review, inProgress, completed };
  }, [tasks]);

  const filteredTasks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tasks
      .filter((t) => {
        if (statusFilter !== "all" && t.status !== statusFilter) return false;
        if (projectFilter !== "all") {
          if (projectFilter === "none" && t.projectId) return false;
          if (projectFilter !== "none" && t.projectId !== projectFilter) return false;
        }
        if (accountFilter !== "all") {
          const projAccId = t.projectId ? projectById.get(t.projectId)?.accountId : null;
          const resolvedAccId = t.accountId || projAccId || null;
          if (resolvedAccId !== accountFilter) return false;
        }
        if (workerFilter && !getAssigneeIds(t.assignedTo).includes(workerFilter)) return false;
        if (!q) return true;
        const projName = (t.projectId ? projectById.get(t.projectId)?.name : t.projectName) || "";
        const accName =
          (t.accountId ? accountById.get(t.accountId)?.name : t.accountName) || "";
        const assignees = getAssigneeIds(t.assignedTo)
          .map((id) => workerNameById.get(id) || id)
          .join(" ");
        return (
          (t.title || "").toLowerCase().includes(q) ||
          (t.description || "").toLowerCase().includes(q) ||
          projName.toLowerCase().includes(q) ||
          accName.toLowerCase().includes(q) ||
          assignees.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        // Pending approval floats to top when viewing all
        if (statusFilter === "all") {
          const aRev = a.status === "pending-approval" ? 1 : 0;
          const bRev = b.status === "pending-approval" ? 1 : 0;
          if (aRev !== bRev) return bRev - aRev;
        }
        return (
          (parseDate(b.createdAt)?.getTime() ?? 0) -
          (parseDate(a.createdAt)?.getTime() ?? 0)
        );
      });
  }, [
    tasks,
    statusFilter,
    projectFilter,
    accountFilter,
    workerFilter,
    search,
    projectById,
    accountById,
    workerNameById,
  ]);

  const hasFilters =
    Boolean(search) ||
    statusFilter !== "all" ||
    projectFilter !== "all" ||
    accountFilter !== "all" ||
    Boolean(workerFilter);

  return (
    <div className="space-y-4">
      {/* Quick Status Strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <button
          type="button"
          onClick={() => onStatusFilterChange("all")}
          className={`ui-card cursor-pointer p-3.5 text-left transition-all ${
            statusFilter === "all" ? "ring-2 ring-zinc-900" : "hover:border-zinc-300"
          }`}
        >
          <span className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-500">
            All My Tasks
          </span>
          <p className="mt-1 font-code text-xl font-bold tabular-nums text-zinc-950">
            {counts.total}
          </p>
        </button>

        <button
          type="button"
          onClick={() =>
            onStatusFilterChange(statusFilter === "edit" ? "all" : "edit")
          }
          className={`ui-card cursor-pointer p-3.5 text-left transition-all ${
            statusFilter === "edit"
              ? "ring-2 ring-violet-500 bg-violet-50/40"
              : counts.edit > 0
                ? "border-violet-200 bg-violet-50/20 hover:border-violet-300"
                : "hover:border-zinc-300"
          }`}
        >
          <span className="text-[10.5px] font-semibold uppercase tracking-wider text-violet-800">
            AM Edit
          </span>
          <p className="mt-1 font-code text-xl font-bold tabular-nums text-violet-700">
            {counts.edit}
          </p>
        </button>

        <button
          type="button"
          onClick={() =>
            onStatusFilterChange(statusFilter === "pending-approval" ? "all" : "pending-approval")
          }
          className={`ui-card cursor-pointer p-3.5 text-left transition-all ${
            statusFilter === "pending-approval"
              ? "ring-2 ring-amber-500 bg-amber-50/40"
              : counts.review > 0
                ? "border-amber-200 bg-amber-50/20 hover:border-amber-300"
                : "hover:border-zinc-300"
          }`}
        >
          <span className="text-[10.5px] font-semibold uppercase tracking-wider text-amber-800">
            Review by Sherif
          </span>
          <p className="mt-1 font-code text-xl font-bold tabular-nums text-amber-700">
            {counts.review}
          </p>
        </button>

        <button
          type="button"
          onClick={() =>
            onStatusFilterChange(statusFilter === "in-progress" ? "all" : "in-progress")
          }
          className={`ui-card cursor-pointer p-3.5 text-left transition-all ${
            statusFilter === "in-progress" ? "ring-2 ring-blue-500" : "hover:border-zinc-300"
          }`}
        >
          <span className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-500">
            In Progress
          </span>
          <p className="mt-1 font-code text-xl font-bold tabular-nums text-blue-700">
            {counts.inProgress}
          </p>
        </button>

        <button
          type="button"
          onClick={() =>
            onStatusFilterChange(statusFilter === "completed" ? "all" : "completed")
          }
          className={`ui-card cursor-pointer p-3.5 text-left transition-all ${
            statusFilter === "completed" ? "ring-2 ring-emerald-500" : "hover:border-zinc-300"
          }`}
        >
          <span className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-500">
            Completed
          </span>
          <p className="mt-1 font-code text-xl font-bold tabular-nums text-emerald-700">
            {counts.completed}
          </p>
        </button>
      </div>

      {/* Filter Toolbar */}
      <div className="ui-card flex flex-wrap items-center justify-between gap-2.5 p-3.5">
        <div className="flex flex-1 flex-wrap items-center gap-2 min-w-[220px]">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search your tasks, projects, workers..."
            aria-label="Search my tasks"
            className="min-w-[180px] max-w-xs flex-1 rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-xs text-zinc-900 focus:border-zinc-900 focus:bg-white focus:outline-none"
          />

          <select
            value={statusFilter}
            onChange={(e) => onStatusFilterChange(e.target.value)}
            aria-label="Filter by status"
            className="cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-xs font-medium text-zinc-700"
          >
            <option value="all">All Statuses</option>
            <option value="assigned">Assigned</option>
            <option value="in-progress">In Progress</option>
            <option value="edit">AM Edit</option>
            <option value="pending-approval">Review by Sherif</option>
            <option value="completed">Completed</option>
          </select>

          <select
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
            aria-label="Filter by project"
            className="max-w-[180px] cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-xs font-medium text-zinc-700"
          >
            <option value="all">All My Projects</option>
            <option value="none">Standalone (No Project)</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          <select
            value={accountFilter}
            onChange={(e) => setAccountFilter(e.target.value)}
            aria-label="Filter by account"
            className="max-w-[180px] cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-xs font-medium text-zinc-700"
          >
            <option value="all">All My Accounts</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>

          <select
            value={workerFilter}
            onChange={(e) => setWorkerFilter(e.target.value)}
            aria-label="Filter by worker"
            className="max-w-[170px] cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-xs font-medium text-zinc-700"
          >
            <option value="">All Assignees</option>
            {approvedWorkers.map((w) => (
              <option key={w.id} value={w.id}>
                {w.firstName} {w.lastName}
              </option>
            ))}
          </select>

          {hasFilters && (
            <button
              type="button"
              onClick={() => {
                setSearch("");
                onStatusFilterChange("all");
                setProjectFilter("all");
                setAccountFilter("all");
                setWorkerFilter("");
              }}
              className="cursor-pointer px-2 text-xs font-semibold text-red-600 hover:underline"
            >
              Reset
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={onOpenCreateTask}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-red-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-red-700"
        >
          <span>+ Assign New Task</span>
        </button>
      </div>

      {/* Tasks List */}
      {filteredTasks.length === 0 ? (
        <div className="ui-card p-12 text-center">
          <p className="text-sm font-semibold text-zinc-900">
            {tasks.length === 0 ? "No tasks in your workspace yet" : "No tasks match your filters"}
          </p>
          <p className="mt-1 text-xs text-zinc-500">
            Assign a new task to your team or create tasks inside any of your projects.
          </p>
          <button type="button" onClick={onOpenCreateTask} className="mt-4 brutal-btn">
            + Assign New Task
          </button>
        </div>
      ) : (
        <div className="space-y-2.5">
          {filteredTasks.map((t) => {
            const stCfg = STATUS_CONFIG[t.status] ?? STATUS_CONFIG.assigned;
            const prCfg = PRIORITY_CONFIG[t.priority] ?? PRIORITY_CONFIG.medium;
            const hasUnread = unreadTaskIdSet.has(t.id);
            const ownProject = t.projectId ? projectById.get(t.projectId) ?? null : null;
            const ownAccount = t.accountId
              ? accountById.get(t.accountId) ?? null
              : ownProject?.accountId
                ? accountById.get(ownProject.accountId) ?? null
                : null;
            const assigneeNames =
              getAssigneeIds(t.assignedTo)
                .map((id) => workerNameById.get(id) || id)
                .join(", ") ||
              t.assignedWorkerName ||
              "Unassigned";
            const due = t.dueDate ? formatSmartDate(t.dueDate) : null;

            return (
              <div
                key={t.id}
                onClick={() => onSelectTask(t)}
                className="ui-card ui-card-hover group flex cursor-pointer flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${stCfg.badge}`}>
                      {stCfg.label}
                    </span>
                    {hasPendingSherifEdits(t) && (
                      <span className="rounded-full border border-red-300 bg-red-50 px-2 py-0.5 text-[10px] font-bold text-red-700">
                        ✏️ Edits by Sherif
                        {getUnresolvedSherifEdits(t).length > 0
                          ? ` (${getUnresolvedSherifEdits(t).length})`
                          : ""}
                      </span>
                    )}
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${prCfg.badge}`}>
                      {prCfg.label}
                    </span>
                    {getTaskBriefItems(t).length > 0 && (
                      <span className="rounded-md border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-code text-[10px] font-semibold text-zinc-600">
                        🧭 {getTaskBriefItems(t).length}
                      </span>
                    )}
                    {sanitizeSubmissions(t.submissions).length > 0 && (
                      <span className="rounded-md border border-sky-200 bg-sky-50 px-1.5 py-0.5 font-code text-[10px] font-semibold text-sky-700">
                        📦 {sanitizeSubmissions(t.submissions).length}
                      </span>
                    )}
                    {hasUnread && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-red-600 px-2 py-0.5 text-[9.5px] font-bold text-white">
                        New chat
                      </span>
                    )}
                    {due && (
                      <span
                        className={`font-code text-[10.5px] font-semibold ${
                          due.isOverdue && t.status !== "completed"
                            ? "text-red-600"
                            : "text-zinc-500"
                        }`}
                      >
                        Due: {due.label}
                      </span>
                    )}
                  </div>

                  <p className="text-sm font-bold text-zinc-950 transition-colors group-hover:text-red-600">
                    {t.title}
                  </p>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
                    <span>
                      To: <strong className="text-zinc-800">{assigneeNames}</strong>
                    </span>
                    <span>
                      By: <strong className="text-sky-700">{getTaskAssignerLabel(t)}</strong>
                    </span>
                    {ownProject && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenProject(ownProject.id);
                        }}
                        className="cursor-pointer rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-medium text-zinc-700 hover:border-zinc-300 hover:text-zinc-950"
                      >
                        Project: {ownProject.name}
                      </button>
                    )}
                    {ownAccount && (
                      <span className="rounded-md border border-red-100 bg-red-50/70 px-2 py-0.5 font-medium text-red-700">
                        Account: {ownAccount.name}
                      </span>
                    )}
                  </div>
                </div>

                <div
                  className="flex shrink-0 flex-wrap items-center gap-1.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  {t.status === "edit" && (
                    <button
                      type="button"
                      onClick={() => {
                        if (onQuickUpdateStatus) {
                          void onQuickUpdateStatus(t.id, "pending-approval");
                        } else {
                          onSelectTask(t);
                        }
                      }}
                      className="cursor-pointer rounded-lg bg-amber-600 px-2.5 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-amber-700"
                    >
                      Send to Sherif →
                    </button>
                  )}
                  {t.status === "pending-approval" && isSuper && (
                    <>
                      <button
                        type="button"
                        onClick={() => void onApproveTask(t)}
                        className="cursor-pointer rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-emerald-700"
                      >
                        ✓ Accept &amp; Complete
                      </button>
                      <button
                        type="button"
                        onClick={() => onSelectTask(t)}
                        className="cursor-pointer rounded-lg border border-red-300 bg-red-50 px-2.5 py-1.5 text-[11px] font-semibold text-red-700 transition-colors hover:bg-red-100"
                      >
                        ✏️ Edits by Sherif
                      </button>
                    </>
                  )}
                  {t.status === "pending-approval" && !isSuper && (
                    <span className="rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[10.5px] font-semibold text-amber-900">
                      ⏳ Waiting for Sherif
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => onOpenEditTask(t)}
                    className="cursor-pointer rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-zinc-700 transition-colors hover:bg-zinc-50"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => void onDeleteTask(t.id)}
                    className="cursor-pointer rounded-lg px-2 py-1.5 text-[11px] font-semibold text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600"
                  >
                    Delete
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
