"use client";

import { useMemo, useState } from "react";
import { PROJECT_STATUSES, PROJECT_TYPES } from "@/lib/admin/constants";
import {
  getProjectAccountIds,
  getProjectAmProfiles,
  isSoleProjectOwner,
  type WorkspaceAccount,
} from "@/lib/admin/workspace";
import {
  getProjectMemberIds,
  parseDate,
  type Project,
  type TaskRow,
} from "@/components/admin/projects/types";

interface Props {
  projects: Project[];
  tasks: TaskRow[];
  accounts: WorkspaceAccount[];
  currentEmail?: string;
  unreadByProject: Map<string, number>;
  unassignedProjectsCount: number;
  canChooseProjects?: boolean;
  canUnclaimProjects?: boolean;
  onOpenProject: (projectId: string) => void;
  onCreateProject: () => void;
  onEditProject: (project: Project) => void;
  onDeleteProject: (projectId: string) => Promise<void>;
  onReleaseProject?: (project: Project) => Promise<void>;
  onOpenClaimModal: () => void;
}

export default function WorkspaceMyProjectsTab({
  projects,
  tasks,
  accounts,
  currentEmail = "",
  unreadByProject,
  unassignedProjectsCount,
  canChooseProjects = true,
  canUnclaimProjects = false,
  onOpenProject,
  onCreateProject,
  onEditProject,
  onDeleteProject,
  onReleaseProject,
  onOpenClaimModal,
}: Props) {
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [accountFilter, setAccountFilter] = useState("all");
  const cleanEmail = (currentEmail || "").trim().toLowerCase();

  const accountById = useMemo(() => {
    const map = new Map<string, WorkspaceAccount>();
    for (const a of accounts) map.set(a.id, a);
    return map;
  }, [accounts]);
  const myAccountIdSet = useMemo(() => new Set(accounts.map((a) => a.id)), [accounts]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return projects
      .filter((p) => {
        const myLinkedAccIds = getProjectAccountIds(p, accounts).filter((id) =>
          myAccountIdSet.has(id),
        );
        if (statusFilter !== "all" && (p.status || "active") !== statusFilter) return false;
        if (accountFilter !== "all") {
          if (accountFilter === "none" && myLinkedAccIds.length > 0) return false;
          if (accountFilter !== "none" && !myLinkedAccIds.includes(accountFilter)) return false;
        }
        if (!q) return true;
        const accNames = myLinkedAccIds
          .map((id) => accountById.get(id)?.name || "")
          .join(" ");
        return (
          (p.name || "").toLowerCase().includes(q) ||
          (p.clientName || "").toLowerCase().includes(q) ||
          (p.description || "").toLowerCase().includes(q) ||
          accNames.toLowerCase().includes(q)
        );
      })
      .sort(
        (a, b) =>
          (parseDate(b.createdAt)?.getTime() ?? 0) -
          (parseDate(a.createdAt)?.getTime() ?? 0),
      );
  }, [projects, accounts, myAccountIdSet, statusFilter, accountFilter, search, accountById]);

  const hasFilters = Boolean(search) || statusFilter !== "all" || accountFilter !== "all";

  return (
    <div className="space-y-4">
      {/* Filter & Action Toolbar */}
      <div className="ui-card flex flex-wrap items-center justify-between gap-2.5 p-3.5">
        <div className="flex flex-1 flex-wrap items-center gap-2 min-w-[220px]">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search your projects, clients..."
            aria-label="Search my projects"
            className="min-w-[180px] max-w-xs flex-1 rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-xs text-zinc-900 focus:border-zinc-900 focus:bg-white focus:outline-none"
          />

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filter projects by status"
            className="cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-xs font-medium text-zinc-700"
          >
            <option value="all">All Statuses</option>
            {PROJECT_STATUSES.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>

          <select
            value={accountFilter}
            onChange={(e) => setAccountFilter(e.target.value)}
            aria-label="Filter projects by account"
            className="max-w-[190px] cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1.5 text-xs font-medium text-zinc-700"
          >
            <option value="all">All My Accounts</option>
            <option value="none">Standalone (No Account)</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>

          {hasFilters && (
            <button
              type="button"
              onClick={() => {
                setSearch("");
                setStatusFilter("all");
                setAccountFilter("all");
              }}
              className="cursor-pointer px-2 text-xs font-semibold text-red-600 hover:underline"
            >
              Reset
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canChooseProjects ? (
            <button
              type="button"
              id="btn-claim-unassigned-projects"
              onClick={onOpenClaimModal}
              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                unassignedProjectsCount > 0
                  ? "border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100"
                  : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50"
              }`}
            >
              <span>Choose Your Projects</span>
              <span
                className={`rounded-full px-1.5 py-[1px] font-code text-[10px] font-bold ${
                  unassignedProjectsCount > 0
                    ? "bg-amber-600 text-white"
                    : "bg-zinc-100 text-zinc-500"
                }`}
              >
                {unassignedProjectsCount}
              </span>
            </button>
          ) : (
            <span className="rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-[11px] font-medium text-zinc-500">
              Project assignment is managed by Super Admin
            </span>
          )}

          <button
            type="button"
            onClick={onCreateProject}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-red-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-red-700"
          >
            <span>+ New Project</span>
          </button>
        </div>
      </div>

      {/* Projects Grid */}
      {filtered.length === 0 ? (
        <div className="ui-card p-12 text-center">
          <p className="text-sm font-semibold text-zinc-900">
            {projects.length === 0 ? "No projects in your workspace yet" : "No projects match your filters"}
          </p>
          <p className="mt-1 text-xs text-zinc-500">
            {canChooseProjects
              ? "Create a new project directly inside your workspace or choose from available studio projects."
              : "Project assignment is managed by Super Admin, or you can create a new project below."}
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <button type="button" onClick={onCreateProject} className="brutal-btn">
              + New Project
            </button>
            {canChooseProjects && unassignedProjectsCount > 0 && (
              <button
                type="button"
                onClick={onOpenClaimModal}
                className="cursor-pointer rounded-xl border border-amber-300 bg-amber-50 px-4 py-2 text-xs font-semibold text-amber-900 hover:bg-amber-100"
              >
                Choose Your Projects ({unassignedProjectsCount} available)
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {filtered.map((p) => {
            const pTasks = tasks.filter((t) => t.projectId === p.id);
            const doneCount = pTasks.filter((t) => t.status === "completed").length;
            const reviewCount = pTasks.filter((t) => t.status === "pending-approval").length;
            const pct = pTasks.length > 0 ? Math.round((doneCount / pTasks.length) * 100) : 0;
            const unread = unreadByProject.get(p.id) ?? 0;
            const memberCount = getProjectMemberIds(p, pTasks).length;
            const myLinkedAccId = getProjectAccountIds(p, accounts).find((id) =>
              myAccountIdSet.has(id),
            );
            const linkedAcc = myLinkedAccId ? accountById.get(myLinkedAccId) ?? null : null;
            const amProfiles = getProjectAmProfiles(p, accounts);
            const isShared = amProfiles.length >= 2;
            const canDelete =
              !cleanEmail || isSoleProjectOwner(p, cleanEmail, myAccountIdSet);
            const statusInfo =
              PROJECT_STATUSES.find((s) => s.value === (p.status || "active")) ??
              PROJECT_STATUSES[0];

            return (
              <div
                key={p.id}
                onClick={() => onOpenProject(p.id)}
                className="ui-card ui-card-hover group flex cursor-pointer flex-col justify-between p-5"
              >
                <div>
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-200 bg-zinc-50 px-2.5 py-0.5 text-[10px] font-semibold uppercase text-zinc-700">
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            p.status === "completed"
                              ? "bg-emerald-500"
                              : p.status === "on-hold"
                                ? "bg-amber-500"
                                : "bg-blue-500"
                          }`}
                        />
                        {statusInfo?.label || p.status || "Active"}
                      </span>
                      {isShared && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10px] font-semibold text-violet-800">
                          <span className="h-1.5 w-1.5 rounded-full bg-violet-500" />
                          Shared · {amProfiles.map((a) => a.name).join(" + ")}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {unread > 0 && (
                        <span className="rounded-full bg-red-600 px-2 py-0.5 font-code text-[10px] font-bold text-white">
                          {unread} chat
                        </span>
                      )}
                      {reviewCount > 0 && (
                        <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 font-code text-[10px] font-bold text-amber-800">
                          {reviewCount} rev
                        </span>
                      )}
                    </div>
                  </div>

                  <h3 className="truncate text-base font-bold text-zinc-950 transition-colors group-hover:text-red-600">
                    {p.name}
                  </h3>
                  <p className="mt-0.5 truncate text-xs text-zinc-500">
                    {p.clientName || linkedAcc?.name || "Standalone Project"}
                    {" · "}
                    {memberCount} member{memberCount === 1 ? "" : "s"}
                  </p>

                  {linkedAcc && (
                    <div className="mt-2.5">
                      <span className="inline-flex items-center rounded-lg border border-red-100 bg-red-50/70 px-2 py-0.5 text-[10.5px] font-semibold text-red-700">
                        Account: {linkedAcc.name}
                      </span>
                    </div>
                  )}

                  {Array.isArray(p.projectTypes) && p.projectTypes.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap gap-1">
                      {p.projectTypes.slice(0, 3).map((ptVal) => {
                        const label = PROJECT_TYPES.find((x) => x.value === ptVal)?.label ?? ptVal;
                        return (
                          <span
                            key={ptVal}
                            className="rounded-md border border-zinc-200 bg-white px-2 py-0.5 text-[10.5px] font-medium text-zinc-600"
                          >
                            {label}
                          </span>
                        );
                      })}
                      {p.projectTypes.length > 3 && (
                        <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 font-code text-[10px] text-zinc-500">
                          +{p.projectTypes.length - 3}
                        </span>
                      )}
                    </div>
                  )}

                  <div className="mt-4 border-t border-zinc-100 pt-3">
                    <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-500">
                      <span>
                        {doneCount}/{pTasks.length} directives done
                      </span>
                      <span className="font-code font-semibold text-zinc-800">{pct}%</span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-100">
                      <div
                        className="h-full rounded-full bg-emerald-500 transition-all"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                </div>

                <div
                  className="mt-4 flex items-center justify-between border-t border-zinc-100 pt-3 text-xs"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onEditProject(p)}
                      className="cursor-pointer rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 transition-colors hover:bg-zinc-50"
                    >
                      Edit
                    </button>
                    {canUnclaimProjects && onReleaseProject && (
                      <button
                        type="button"
                        onClick={() => void onReleaseProject(p)}
                        className="cursor-pointer rounded-lg border border-amber-200 bg-amber-50/70 px-2 py-1 text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-100"
                        title="Remove from your workspace (keeps other assigned Account Managers)"
                      >
                        Remove
                      </button>
                    )}
                    {canDelete && (
                      <button
                        type="button"
                        onClick={() => void onDeleteProject(p.id)}
                        className="cursor-pointer rounded-lg px-2 py-1 text-[11px] font-semibold text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600"
                      >
                        Delete
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => onOpenProject(p.id)}
                    className="cursor-pointer font-semibold text-red-600 hover:text-red-700"
                  >
                    Open Project →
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
