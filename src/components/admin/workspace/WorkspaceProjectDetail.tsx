"use client";

import { useMemo, useState } from "react";
import { PROJECT_STATUSES, PROJECT_TYPES } from "@/lib/admin/constants";
import type { AdminRole } from "@/lib/admin/nav";
import { getProjectAmProfiles, type WorkspaceAccount } from "@/lib/admin/workspace";
import {
  getAssigneeIds,
  getProjectMemberIds,
  getWorkerDisplayName,
  getWorkerSortKey,
  parseDate,
  type Project,
  type TaskRow,
  type Worker,
} from "@/components/admin/projects/types";
import ProjectListView from "@/components/admin/projects/ProjectListView";
import ProjectBoardView from "@/components/admin/projects/ProjectBoardView";
import ProjectGroupChatView from "@/components/admin/projects/ProjectGroupChatView";
import ProjectClientVaultView from "@/components/admin/projects/ProjectClientVaultView";
import LinkifiedText from "@/components/admin/ui/LinkifiedText";

export type ProjectDetailViewMode = "list" | "board" | "chat" | "vault";

interface Props {
  project: Project;
  tasks: TaskRow[];
  workers: Worker[];
  linkedAccount: WorkspaceAccount | null;
  callerRole?: AdminRole;
  canDeleteProject?: boolean;
  unreadTaskIdSet: Set<string>;
  unreadChatCount: number;
  activeView: ProjectDetailViewMode;
  onChangeView: (view: ProjectDetailViewMode) => void;
  onBack: () => void;
  onEditProject: () => void;
  onToggleProjectStatus: () => Promise<void>;
  onDeleteProject: () => Promise<void>;
  onOpenAccount?: (accountId: string) => void;
  onCreateTask: (prefill?: { status?: string; priority?: string }) => void;
  onSelectTask: (task: TaskRow) => void;
  onOpenEditTask: (task: TaskRow) => void;
  onDeleteTask: (taskId: string) => Promise<void>;
  onApproveTask: (task: TaskRow) => Promise<void>;
  onRejectTask: (task: TaskRow) => Promise<void>;
  onQuickUpdateStatus: (taskId: string, newStatus: string) => Promise<void>;
  onQuickUpdatePriority: (taskId: string, newPriority: string) => Promise<void>;
  onOpenGlobalVaultSearch?: () => void;
}

export default function WorkspaceProjectDetail({
  project,
  tasks,
  workers,
  linkedAccount,
  callerRole = "ops_admin",
  canDeleteProject = true,
  unreadTaskIdSet,
  unreadChatCount,
  activeView,
  onChangeView,
  onBack,
  onEditProject,
  onToggleProjectStatus,
  onDeleteProject,
  onOpenAccount,
  onCreateTask,
  onSelectTask,
  onOpenEditTask,
  onDeleteTask,
  onApproveTask,
  onRejectTask,
  onQuickUpdateStatus,
  onQuickUpdatePriority,
  onOpenGlobalVaultSearch,
}: Props) {
  const [taskSearch, setTaskSearch] = useState("");
  const [priorityFilter, setPriorityFilter] = useState("all");
  const [workerFilter, setWorkerFilter] = useState("");
  const [groupBy, setGroupBy] = useState<"status" | "priority" | "none">("status");
  const [statusBusy, setStatusBusy] = useState(false);

  const memberIds = useMemo(
    () => getProjectMemberIds(project, tasks),
    [project, tasks],
  );

  const approvedWorkers = useMemo(
    () =>
      (Array.isArray(workers) ? workers : [])
        .filter((w) => w && (!w.status || w.status === "approved"))
        .sort((a, b) => getWorkerSortKey(a).localeCompare(getWorkerSortKey(b))),
    [workers],
  );

  const filteredTasks = useMemo(() => {
    const q = taskSearch.trim().toLowerCase();
    return tasks
      .filter((t) => {
        if (priorityFilter !== "all" && t.priority !== priorityFilter) return false;
        if (workerFilter && !getAssigneeIds(t.assignedTo).includes(workerFilter)) return false;
        if (!q) return true;
        return (
          (t.title || "").toLowerCase().includes(q) ||
          (t.description || "").toLowerCase().includes(q) ||
          (t.department || "").toLowerCase().includes(q)
        );
      })
      .sort(
        (a, b) =>
          (parseDate(b.createdAt)?.getTime() ?? 0) -
          (parseDate(a.createdAt)?.getTime() ?? 0),
      );
  }, [tasks, taskSearch, priorityFilter, workerFilter]);

  const doneCount = tasks.filter((t) => t.status === "completed").length;
  const reviewCount = tasks.filter((t) => t.status === "pending-approval").length;
  const pct = tasks.length > 0 ? Math.round((doneCount / tasks.length) * 100) : 0;
  const statusInfo =
    PROJECT_STATUSES.find((s) => s.value === (project.status || "active")) ??
    PROJECT_STATUSES[0];
  const amProfiles = useMemo(() => getProjectAmProfiles(project), [project]);
  const isSharedProject = amProfiles.length >= 2;

  const handleToggleStatus = async () => {
    setStatusBusy(true);
    try {
      await onToggleProjectStatus();
    } finally {
      setStatusBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Top Bar & Project Header Card */}
      <div className="ui-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-100 pb-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 py-1.5 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-950"
            >
              <span>← My Projects</span>
            </button>

            <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-200 bg-zinc-50 px-2.5 py-0.5 text-[10.5px] font-semibold uppercase text-zinc-700">
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  project.status === "completed"
                    ? "bg-emerald-500"
                    : project.status === "on-hold"
                      ? "bg-amber-500"
                      : "bg-blue-500"
                }`}
              />
              {statusInfo?.label || project.status || "Active"}
            </span>

            {isSharedProject && (
              <span className="inline-flex items-center gap-1 rounded-full border border-violet-200 bg-violet-50 px-2.5 py-0.5 text-[10.5px] font-semibold text-violet-800">
                <span className="h-1.5 w-1.5 rounded-full bg-violet-500" />
                Shared · {amProfiles.map((a) => a.name).join(" + ")}
              </span>
            )}

            {linkedAccount && onOpenAccount && (
              <button
                type="button"
                onClick={() => onOpenAccount(linkedAccount.id)}
                className="cursor-pointer rounded-full border border-red-200 bg-red-50 px-2.5 py-0.5 text-[10.5px] font-semibold text-red-700 transition-colors hover:bg-red-100"
              >
                Account: {linkedAccount.name} →
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onEditProject}
              className="brutal-btn-outline px-3 py-1.5 text-xs"
            >
              Edit Project
            </button>
            <button
              type="button"
              disabled={statusBusy}
              onClick={() => void handleToggleStatus()}
              className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-3 py-1.5 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-50"
            >
              {project.status === "completed" ? "Reopen" : "Mark Complete"}
            </button>
            {canDeleteProject && (
              <button
                type="button"
                onClick={() => void onDeleteProject()}
                className="cursor-pointer rounded-xl border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-semibold text-red-700 transition-colors hover:bg-red-600 hover:text-white"
              >
                Delete
              </button>
            )}
            <button
              type="button"
              onClick={() => onCreateTask()}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-red-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-red-700"
            >
              <span>+ New Task</span>
            </button>
          </div>
        </div>

        <div className="mt-4 flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0 flex-1">
            <h2 className="text-xl font-bold tracking-tight text-zinc-950">
              {project.name}
            </h2>
            {project.clientName && (
              <p className="mt-0.5 text-xs font-medium text-zinc-500">
                Client: {project.clientName}
              </p>
            )}
            {project.description && (
              <div className="mt-2 max-w-3xl text-xs leading-relaxed text-zinc-600">
                <LinkifiedText text={project.description} />
              </div>
            )}
            {Array.isArray(project.projectTypes) && project.projectTypes.length > 0 && (
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {project.projectTypes.map((ptVal) => {
                  const label = PROJECT_TYPES.find((x) => x.value === ptVal)?.label ?? ptVal;
                  return (
                    <span
                      key={ptVal}
                      className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10.5px] font-medium text-zinc-700"
                    >
                      {label}
                    </span>
                  );
                })}
              </div>
            )}
          </div>

          <div className="w-full shrink-0 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3.5 lg:w-64">
            <div className="flex items-center justify-between text-[11px] font-semibold text-zinc-600">
              <span>Progress</span>
              <span className="font-code text-zinc-900">{pct}%</span>
            </div>
            <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-zinc-200">
              <div
                className="h-full rounded-full bg-emerald-500 transition-all"
                style={{ width: `${pct}%` }}
              />
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
              <span>
                {doneCount}/{tasks.length} done
              </span>
              <span>{memberIds.length} member{memberIds.length === 1 ? "" : "s"}</span>
              {reviewCount > 0 && (
                <span className="font-semibold text-amber-700">{reviewCount} review</span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Sub-view Switcher & Filters */}
      <div className="ui-card flex flex-wrap items-center justify-between gap-3 p-3.5">
        <div className="inline-flex items-center rounded-xl border border-zinc-200 bg-zinc-100/80 p-0.5">
          {(
            [
              { id: "list", label: "List View" },
              { id: "board", label: "Board View" },
              { id: "chat", label: "Group Chat" },
              { id: "vault", label: "Client Data" },
            ] as const
          ).map((v) => {
            const active = activeView === v.id;
            return (
              <button
                key={v.id}
                type="button"
                onClick={() => onChangeView(v.id)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-all ${
                  active
                    ? "bg-white text-zinc-950 shadow-2xs"
                    : "text-zinc-500 hover:text-zinc-900"
                }`}
              >
                <span>{v.label}</span>
                {v.id === "chat" && unreadChatCount > 0 && (
                  <span className="rounded-full bg-red-600 px-1.5 py-0.5 font-code text-[9.5px] font-bold text-white">
                    {unreadChatCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {activeView !== "chat" && activeView !== "vault" && (
          <div className="flex flex-1 flex-wrap items-center justify-end gap-2">
            <input
              type="search"
              value={taskSearch}
              onChange={(e) => setTaskSearch(e.target.value)}
              placeholder="Search tasks..."
              className="min-w-[160px] max-w-xs flex-1 rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-xs text-zinc-900 focus:border-zinc-900 focus:bg-white focus:outline-none"
            />
            <select
              value={priorityFilter}
              onChange={(e) => setPriorityFilter(e.target.value)}
              aria-label="Filter tasks by priority"
              className="cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-xs font-medium text-zinc-700"
            >
              <option value="all">All Priorities</option>
              <option value="urgent">Urgent</option>
              <option value="high">High</option>
              <option value="medium">Normal</option>
              <option value="low">Low</option>
            </select>
            <select
              value={workerFilter}
              onChange={(e) => setWorkerFilter(e.target.value)}
              aria-label="Filter tasks by assignee"
              className="cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-xs font-medium text-zinc-700"
            >
              <option value="">All Assignees</option>
              {approvedWorkers.map((w) => (
                <option key={w.id} value={w.id}>
                  {getWorkerDisplayName(w)}
                </option>
              ))}
            </select>
            {activeView === "list" && (
              <select
                value={groupBy}
                onChange={(e) =>
                  setGroupBy(e.target.value as "status" | "priority" | "none")
                }
                aria-label="Group tasks by"
                className="cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-xs font-medium text-zinc-700"
              >
                <option value="status">Group: Status</option>
                <option value="priority">Group: Priority</option>
                <option value="none">No Grouping</option>
              </select>
            )}
          </div>
        )}
      </div>

      {/* Active Sub-View */}
      {activeView === "list" && (
        <ProjectListView
          tasks={filteredTasks}
          workers={workers}
          callerRole={callerRole}
          groupBy={groupBy}
          unreadTaskIdSet={unreadTaskIdSet}
          onSelectTask={onSelectTask}
          onOpenEditTask={onOpenEditTask}
          onDeleteTask={(id) => void onDeleteTask(id)}
          onApproveTask={(t) => void onApproveTask(t)}
          onRejectTask={(t) => void onRejectTask(t)}
          onQuickUpdateStatus={(id, s) => void onQuickUpdateStatus(id, s)}
          onQuickUpdatePriority={(id, p) => void onQuickUpdatePriority(id, p)}
          onQuickAddTask={(prefill) => onCreateTask(prefill)}
        />
      )}

      {activeView === "board" && (
        <ProjectBoardView
          tasks={filteredTasks}
          workers={workers}
          callerRole={callerRole}
          unreadTaskIdSet={unreadTaskIdSet}
          onSelectTask={onSelectTask}
          onOpenEditTask={onOpenEditTask}
          onDeleteTask={(id) => void onDeleteTask(id)}
          onApproveTask={(t) => void onApproveTask(t)}
          onRejectTask={(t) => void onRejectTask(t)}
          onQuickUpdateStatus={(id, s) => void onQuickUpdateStatus(id, s)}
          onQuickAddTask={(prefill) => onCreateTask(prefill)}
        />
      )}

      {activeView === "chat" && (
        <ProjectGroupChatView
          project={project}
          tasks={tasks}
          workers={workers}
          onSelectTask={onSelectTask}
        />
      )}

      {activeView === "vault" && (
        <ProjectClientVaultView
          project={project}
          callerRole={callerRole}
          onOpenGlobalSearch={onOpenGlobalVaultSearch}
        />
      )}
    </div>
  );
}
