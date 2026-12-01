"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { addDoc, collection, serverTimestamp } from "firebase/firestore";
import { getAuth } from "firebase/auth";
import { db } from "@/lib/firebase";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import { DEPARTMENTS } from "@/lib/admin/constants";
import { confirmDialog, toast } from "@/lib/admin/feedback";
import { logActivity } from "@/lib/admin/activity";
import { getAccountManagerDirectory, getAccountManagerProfile } from "@/lib/admin/nav";
import {
  buildTaskCreateAttribution,
  formatTaskAssignAlertCopy,
  getTaskAssignerLabel,
  resolveTaskActor,
} from "@/lib/admin/taskAttribution";
import { notifyAdmins } from "@/lib/adminNotifications";
import { sendExpoPushToWorkers } from "@/lib/chatNotifications";
import {
  ACCOUNT_PRIORITY_CONFIG,
  ACCOUNT_STATUS_CONFIG,
  getProjectsForAccount,
  getTasksForAccount,
  type WorkspaceAccount,
} from "@/lib/admin/workspace";
import {
  STATUS_CONFIG,
  getAssigneeIds,
  getWorkerDisplayName,
  getWorkerSortKey,
  type Project,
  type TaskRow,
  type Worker,
} from "@/components/admin/projects/types";
import type { ClientRolloutPortal } from "@/lib/admin/clientPortalTypes";

interface Props {
  account: WorkspaceAccount;
  projects: Project[];
  tasks: TaskRow[];
  workers: Worker[];
  portals: ClientRolloutPortal[];
  canManage: boolean;
  isSuperAdmin: boolean;
  onClose: () => void;
  onEdit: (account: WorkspaceAccount) => void;
  onDelete: (account: WorkspaceAccount) => Promise<void>;
  onReassignOwner: (account: WorkspaceAccount, newOwnerEmail: string) => Promise<void>;
  onCreateProjectInAccount?: (account: WorkspaceAccount) => void;
  onOpenProject?: (projectId: string) => void;
  onOpenTask?: (taskId: string) => void;
}

export default function AccountDetailDrawer({
  account,
  projects,
  tasks,
  workers,
  portals,
  canManage,
  isSuperAdmin,
  onClose,
  onEdit,
  onDelete,
  onReassignOwner,
  onCreateProjectInAccount,
  onOpenProject,
  onOpenTask,
}: Props) {
  const amDirectory = useMemo(() => getAccountManagerDirectory({ includeSuperAdmin: true }), []);
  const linkedProjects = useMemo(
    () => getProjectsForAccount(account, projects),
    [account, projects],
  );
  const accountTasks = useMemo(
    () => getTasksForAccount(account, projects, tasks),
    [account, projects, tasks],
  );
  const linkedPortal = useMemo(
    () => (account.clientPortalId ? portals.find((p) => p.id === account.clientPortalId) ?? null : null),
    [account.clientPortalId, portals],
  );
  const approvedWorkers = useMemo(
    () =>
      (Array.isArray(workers) ? workers : [])
        .filter((w) => w && (!w.status || w.status === "approved"))
        .sort((a, b) => getWorkerSortKey(a).localeCompare(getWorkerSortKey(b))),
    [workers],
  );
  const workerNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of Array.isArray(workers) ? workers : []) {
      if (w?.id) map.set(w.id, getWorkerDisplayName(w, w.id));
    }
    return map;
  }, [workers]);

  // Quick Assign Task state
  const [showQuickTask, setShowQuickTask] = useState(false);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskDesc, setTaskDesc] = useState("");
  const [taskProjectId, setTaskProjectId] = useState(linkedProjects[0]?.id ?? "");
  const [taskDept, setTaskDept] = useState("general");
  const [taskPriority, setTaskPriority] = useState("medium");
  const [taskDue, setTaskDue] = useState("");
  const [selectedWorkerIds, setSelectedWorkerIds] = useState<string[]>([]);
  const [creatingTask, setCreatingTask] = useState(false);
  const [reassignBusy, setReassignBusy] = useState(false);

  const ownerProfile = getAccountManagerProfile(account.ownerEmail, account.ownerName);
  const statusCfg = ACCOUNT_STATUS_CONFIG[account.status] ?? ACCOUNT_STATUS_CONFIG.active;
  const prioCfg = ACCOUNT_PRIORITY_CONFIG[account.priority] ?? ACCOUNT_PRIORITY_CONFIG.normal;

  const openCount = accountTasks.filter((t) => t.status !== "completed").length;
  const completedCount = accountTasks.filter((t) => t.status === "completed").length;
  const pct = accountTasks.length > 0 ? Math.round((completedCount / accountTasks.length) * 100) : 0;

  const toggleWorker = (id: string) => {
    setSelectedWorkerIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const handleQuickCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!taskTitle.trim()) {
      toast.warning("Task title is required");
      return;
    }
    setCreatingTask(true);
    try {
      const currentUser = getAuth().currentUser;
      const actor = resolveTaskActor(currentUser);
      const selectedProj = taskProjectId ? projects.find((p) => p.id === taskProjectId) ?? null : null;
      const assignedWorkerNames = selectedWorkerIds
        .map((id) => workerNameById.get(id) || id)
        .join(", ");
      const assignedTo =
        selectedWorkerIds.length === 0
          ? ""
          : selectedWorkerIds.length === 1
            ? selectedWorkerIds[0]
            : selectedWorkerIds;

      const attribution = buildTaskCreateAttribution({
        actor,
        assignedTo,
        assignedWorkerName: assignedWorkerNames || "Unassigned",
        accountId: account.id,
        accountName: account.name,
        assignedAtValue: serverTimestamp(),
      });

      const payload: Record<string, unknown> = {
        title: taskTitle.trim(),
        description: taskDesc.trim(),
        projectName: selectedProj?.name || "",
        department: taskDept || "general",
        photo: null,
        assignedTo,
        assignedWorkerName: assignedWorkerNames || "Unassigned",
        priority: taskPriority,
        status: "assigned",
        startDate: null,
        dueDate: taskDue ? new Date(`${taskDue}T12:00:00Z`) : null,
        subtasks: [],
        ...attribution,
        createdAt: serverTimestamp(),
      };
      if (selectedProj) payload.projectId = selectedProj.id;

      const ref = await addDoc(collection(db, "tasks"), payload);

      const copy = formatTaskAssignAlertCopy({
        actorName: actor.name,
        taskTitle: taskTitle.trim(),
        projectName: selectedProj?.name || account.name,
        action: "assigned",
      });

      for (const workerId of selectedWorkerIds) {
        await addDoc(collection(db, "alerts"), {
          recipients: [workerId],
          title: copy.alertTitle,
          message: copy.alertMessage,
          type: "task_assigned",
          taskId: ref.id,
          projectId: selectedProj?.id || null,
          projectName: selectedProj?.name || account.name || null,
          assignedByName: actor.name,
          assignedByEmail: actor.email,
          assignedByRole: actor.role,
          priority: taskPriority || "medium",
          isRead: false,
          createdAt: serverTimestamp(),
          sentAt: serverTimestamp(),
          sentBy: actor.name,
        }).catch(() => {});
      }

      if (selectedWorkerIds.length > 0) {
        void sendExpoPushToWorkers(db, {
          recipientUids: selectedWorkerIds,
          title: copy.pushTitle,
          body: copy.pushBody,
          taskId: ref.id,
          taskTitle: taskTitle.trim(),
        }).catch(() => {});
      }

      const accountOwnerEmail = (account.ownerEmail || "").trim().toLowerCase();
      const notifyTarget = !isSuperAdmin
        ? { targetRoles: ["super_admin"] as ("super_admin" | "ops_admin")[] }
        : accountOwnerEmail && accountOwnerEmail !== (actor.email || "").trim().toLowerCase()
          ? {
              targetRoles: ["super_admin", "ops_admin"] as ("super_admin" | "ops_admin")[],
              targetEmails: [accountOwnerEmail],
            }
          : { targetRoles: ["super_admin"] as ("super_admin" | "ops_admin")[] };

      void notifyAdmins(db, {
        ...notifyTarget,
        category: "task",
        eventType: "task_created",
        title: `Task Assigned by ${actor.name} (${account.name}): ${taskTitle.trim()}`,
        body: `${actor.name} assigned "${taskTitle.trim()}" to ${assignedWorkerNames || "Unassigned"}.`,
        href: !isSuperAdmin
          ? `/admin/workspace?tab=tasks&task=${encodeURIComponent(ref.id)}`
          : `/admin/tasks?task=${encodeURIComponent(ref.id)}`,
        actorUid: currentUser?.uid,
        actorName: actor.name,
        assignedByName: actor.name,
        assignedByEmail: actor.email,
        taskId: ref.id,
        projectId: selectedProj?.id,
      });

      void logActivity({
        action: "created",
        entity: "task",
        entityId: ref.id,
        label: taskTitle.trim(),
        detail: `Account: ${account.name} · Assigned by ${actor.name}`,
      });

      toast.success("Task assigned", {
        description: assignedWorkerNames ? `Assigned to ${assignedWorkerNames}` : taskTitle.trim(),
      });
      setTaskTitle("");
      setTaskDesc("");
      setTaskDue("");
      setSelectedWorkerIds([]);
      setShowQuickTask(false);
    } catch (err) {
      console.error("[workspace] quick assign task failed", err);
      toast.error("Failed to create task");
    } finally {
      setCreatingTask(false);
    }
  };

  const handleDeleteClick = async () => {
    const ok = await confirmDialog({
      title: `Remove "${account.name}" from workspace?`,
      message:
        linkedProjects.length > 0
          ? `This unlinks ${linkedProjects.length} project(s) from this account without deleting the projects or tasks.`
          : "This permanently removes the workspace account record.",
      tone: "danger",
      confirmLabel: "Remove Account",
    });
    if (!ok) return;
    await onDelete(account);
    onClose();
  };

  const handleReassignChange = async (nextEmail: string) => {
    if (!isSuperAdmin || nextEmail === (account.ownerEmail || "").toLowerCase()) return;
    setReassignBusy(true);
    try {
      await onReassignOwner(account, nextEmail);
    } finally {
      setReassignBusy(false);
    }
  };

  return (
    <ModalPortal onClose={onClose}>
      <div
        className="fixed inset-0 z-[120] flex items-center justify-end bg-zinc-950/50 backdrop-blur-xs animate-fade-in"
        onClick={onClose}
      >
        <aside
          role="dialog"
          aria-modal="true"
          aria-labelledby="workspace-drawer-title"
          className="flex h-full w-full max-w-2xl flex-col overflow-hidden border-l border-zinc-200 bg-white shadow-2xl animate-slide-up dark:border-zinc-800 dark:bg-[#141419]"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Drawer Header */}
          <div className="flex items-start justify-between gap-3 border-b border-zinc-100 bg-zinc-50/80 px-6 py-4 dark:border-zinc-800">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] font-semibold uppercase ${statusCfg.badge}`}>
                  <span className={`h-1.5 w-1.5 rounded-full ${statusCfg.dot}`} />
                  {statusCfg.label}
                </span>
                <span className={`rounded-full border px-2 py-0.5 text-[10px] ${prioCfg.badge}`}>
                  {prioCfg.label}
                </span>
                {account.code && (
                  <span className="rounded-md border border-zinc-200 bg-white px-2 py-0.5 font-code text-[10px] font-semibold text-zinc-600">
                    {account.code}
                  </span>
                )}
              </div>
              <h2
                id="workspace-drawer-title"
                className="mt-1.5 truncate text-xl font-bold tracking-tight text-zinc-950"
              >
                {account.name}
              </h2>
              <p className="mt-0.5 text-xs text-zinc-500">
                {account.industry || "Client Account"}
                {account.contactName ? ` · Contact: ${account.contactName}` : ""}
              </p>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {canManage && (
                <>
                  <button
                    type="button"
                    onClick={() => onEdit(account)}
                    className="brutal-btn-outline py-1.5 px-3 text-xs"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteClick()}
                    className="cursor-pointer rounded-xl border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-semibold text-red-700 transition-colors hover:bg-red-600 hover:text-white"
                  >
                    Remove
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={onClose}
                aria-label="Close drawer"
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg bg-zinc-100 text-sm font-bold text-zinc-600 transition-colors hover:bg-zinc-900 hover:text-white"
              >
                &times;
              </button>
            </div>
          </div>

          {/* Drawer Body */}
          <div className="flex-1 space-y-5 overflow-y-auto p-6 text-xs">
            {/* Ownership & Metrics Strip */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3.5">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  Account Manager Owner
                </span>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl font-code text-xs font-bold ${ownerProfile.accentClass}`}>
                      {ownerProfile.initials}
                    </span>
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-zinc-950">{ownerProfile.name}</p>
                      <p className="truncate font-code text-[10.5px] text-zinc-500">{account.ownerEmail}</p>
                    </div>
                  </div>
                  {isSuperAdmin && (
                    <select
                      aria-label="Reassign Account Manager"
                      disabled={reassignBusy}
                      value={(account.ownerEmail || "").toLowerCase()}
                      onChange={(e) => void handleReassignChange(e.target.value)}
                      className="cursor-pointer rounded-lg border border-zinc-200 bg-white px-2 py-1 text-[11px] font-semibold text-zinc-800 disabled:opacity-50"
                    >
                      {amDirectory.map((am) => (
                        <option key={am.email} value={am.email}>
                          {am.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3.5">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Delivery Progress
                  </span>
                  <span className="font-code text-xs font-bold text-zinc-900">{pct}%</span>
                </div>
                <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-zinc-200">
                  <div className="h-full rounded-full bg-emerald-500 transition-all" style={{ width: `${pct}%` }} />
                </div>
                <div className="mt-2 flex items-center justify-between text-[11px] text-zinc-500">
                  <span>{linkedProjects.length} project(s)</span>
                  <span>{openCount} open · {completedCount} done</span>
                </div>
              </div>
            </div>

            {/* Services, Contact & Notes */}
            {((Array.isArray(account.services) && account.services.length > 0) || account.contactPhone || account.contactEmail || account.notes || (isSuperAdmin && linkedPortal)) && (
              <div className="space-y-3 rounded-xl border border-zinc-200/80 bg-white p-4">
                {Array.isArray(account.services) && account.services.length > 0 && (
                  <div>
                    <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      Services
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {account.services.map((srv) => (
                        <span
                          key={srv}
                          className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11px] font-medium text-zinc-700"
                        >
                          {srv}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {(account.contactName || account.contactPhone || account.contactEmail || (isSuperAdmin && linkedPortal)) && (
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-zinc-600">
                    {account.contactPhone && (
                      <span>
                        <strong className="text-zinc-900">Phone:</strong>{" "}
                        <span className="font-code">{account.contactPhone}</span>
                      </span>
                    )}
                    {account.contactEmail && (
                      <span>
                        <strong className="text-zinc-900">Email:</strong>{" "}
                        <span className="font-code">{account.contactEmail}</span>
                      </span>
                    )}
                    {isSuperAdmin && linkedPortal && (
                      <Link
                        href="/admin/client-portal"
                        className="font-semibold text-red-600 hover:underline"
                      >
                        Portal: {linkedPortal.clientName} ({linkedPortal.clientCode}) →
                      </Link>
                    )}
                  </div>
                )}

                {account.notes && (
                  <p className="whitespace-pre-wrap rounded-lg bg-zinc-50 p-3 text-xs leading-relaxed text-zinc-700">
                    {account.notes}
                  </p>
                )}
              </div>
            )}

            {/* Linked Projects */}
            <div>
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-500">
                  Linked Projects ({linkedProjects.length})
                </h3>
                {canManage && onCreateProjectInAccount ? (
                  <button
                    type="button"
                    onClick={() => onCreateProjectInAccount(account)}
                    className="cursor-pointer text-[11px] font-semibold text-red-600 hover:underline"
                  >
                    + New Project
                  </button>
                ) : isSuperAdmin ? (
                  <Link
                    href="/admin/projects?new=1"
                    className="text-[11px] font-semibold text-red-600 hover:underline"
                  >
                    + New Project
                  </Link>
                ) : null}
              </div>
              {linkedProjects.length === 0 ? (
                <div className="rounded-xl border border-dashed border-zinc-200 bg-zinc-50/50 p-4 text-center text-zinc-500">
                  No projects linked yet. {canManage ? "Click + New Project above or Edit to link existing projects." : ""}
                </div>
              ) : (
                <div className="space-y-2">
                  {linkedProjects.map((p) => {
                    const pTasks = tasks.filter((t) => t.projectId === p.id);
                    const pDone = pTasks.filter((t) => t.status === "completed").length;
                    const pPct = pTasks.length > 0 ? Math.round((pDone / pTasks.length) * 100) : 0;
                    const rowInner = (
                      <>
                        <div className="min-w-0">
                          <p className="truncate font-semibold text-zinc-950">{p.name}</p>
                          <p className="text-[11px] text-zinc-500">
                            {pDone}/{pTasks.length} directives done · {p.status || "active"}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <div className="h-1.5 w-16 overflow-hidden rounded-full bg-zinc-100">
                            <div className="h-full bg-emerald-500" style={{ width: `${pPct}%` }} />
                          </div>
                          <span className="font-code text-[11px] font-semibold text-zinc-700">{pPct}%</span>
                        </div>
                      </>
                    );
                    return onOpenProject ? (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => onOpenProject(p.id)}
                        className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl border border-zinc-200/80 bg-white px-3.5 py-2.5 text-left transition-colors hover:border-zinc-300 hover:bg-zinc-50"
                      >
                        {rowInner}
                      </button>
                    ) : (
                      <Link
                        key={p.id}
                        href={`/admin/projects?project=${encodeURIComponent(p.id)}`}
                        className="flex items-center justify-between gap-3 rounded-xl border border-zinc-200/80 bg-white px-3.5 py-2.5 transition-colors hover:border-zinc-300 hover:bg-zinc-50"
                      >
                        {rowInner}
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Account Tasks + Quick Assign Task */}
            <div>
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-500">
                  Account Directives ({accountTasks.length})
                </h3>
                <button
                  type="button"
                  onClick={() => setShowQuickTask((v) => !v)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-red-600 px-3 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-red-700"
                >
                  <span>{showQuickTask ? "Cancel" : "+ Assign Task"}</span>
                </button>
              </div>

              {showQuickTask && (
                <form
                  onSubmit={(e) => void handleQuickCreateTask(e)}
                  className="mb-4 space-y-3 rounded-xl border border-red-200/80 bg-red-50/35 p-4"
                >
                  <p className="text-[11px] font-bold uppercase tracking-wider text-red-700">
                    Quick Assign Task for {account.name}
                  </p>
                  <input
                    type="text"
                    required
                    value={taskTitle}
                    onChange={(e) => setTaskTitle(e.target.value)}
                    placeholder="Task title (e.g. Design May reels cover pack)"
                    className="brutal-input text-xs"
                  />
                  <textarea
                    rows={2}
                    value={taskDesc}
                    onChange={(e) => setTaskDesc(e.target.value)}
                    placeholder="Brief instructions (optional)"
                    className="brutal-input resize-y text-xs"
                  />
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                    <select
                      value={taskProjectId}
                      onChange={(e) => setTaskProjectId(e.target.value)}
                      className="rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-xs text-zinc-900"
                    >
                      <option value="">No project (Account only)</option>
                      {linkedProjects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                    <select
                      value={taskDept}
                      onChange={(e) => setTaskDept(e.target.value)}
                      className="rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-xs capitalize text-zinc-900"
                    >
                      {DEPARTMENTS.map((d) => (
                        <option key={d.value} value={d.value}>
                          {d.label}
                        </option>
                      ))}
                    </select>
                    <select
                      value={taskPriority}
                      onChange={(e) => setTaskPriority(e.target.value)}
                      className="rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-xs text-zinc-900"
                    >
                      <option value="urgent">Urgent</option>
                      <option value="high">High</option>
                      <option value="medium">Normal</option>
                      <option value="low">Low</option>
                    </select>
                    <input
                      type="date"
                      value={taskDue}
                      onChange={(e) => setTaskDue(e.target.value)}
                      className="rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 font-code text-xs text-zinc-900"
                    />
                  </div>

                  <div>
                    <p className="mb-1.5 text-[11px] font-semibold text-zinc-700">
                      Assign Team Member(s) ({selectedWorkerIds.length})
                    </p>
                    <div className="grid max-h-28 grid-cols-2 gap-1.5 overflow-y-auto">
                      {approvedWorkers.map((w) => {
                        const checked = selectedWorkerIds.includes(w.id);
                        return (
                          <label
                            key={w.id}
                            className={`flex cursor-pointer items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] ${
                              checked
                                ? "border-red-300 bg-red-50 font-semibold text-red-900"
                                : "border-zinc-200 bg-white text-zinc-700"
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleWorker(w.id)}
                              className="accent-red-600"
                            />
                            <span className="truncate">
                              {w.firstName} {w.lastName}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={creatingTask}
                      className="brutal-btn"
                    >
                      {creatingTask ? "Assigning…" : "Create & Assign Task"}
                    </button>
                  </div>
                </form>
              )}

              {accountTasks.length === 0 ? (
                <div className="rounded-xl border border-dashed border-zinc-200 bg-zinc-50/50 p-5 text-center text-zinc-500">
                  No tasks linked to this account yet.
                </div>
              ) : (
                <div className="space-y-2">
                  {accountTasks.map((t) => {
                    const assigneeNames =
                      getAssigneeIds(t.assignedTo)
                        .map((id) => workerNameById.get(id) || id)
                        .join(", ") ||
                      t.assignedWorkerName ||
                      "Unassigned";
                    const stCfg = STATUS_CONFIG[t.status] ?? STATUS_CONFIG.assigned;
                    const taskInner = (
                      <>
                        <div className="flex items-start justify-between gap-2">
                          <p className="font-semibold text-zinc-950">{t.title}</p>
                          <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${stCfg.badge}`}>
                            {stCfg.label}
                          </span>
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-500">
                          <span>
                            To: <strong className="text-zinc-800">{assigneeNames}</strong>
                          </span>
                          <span>
                            Assigned by:{" "}
                            <strong className="text-sky-700">{getTaskAssignerLabel(t)}</strong>
                          </span>
                          {t.projectName && <span>Project: {t.projectName}</span>}
                        </div>
                      </>
                    );
                    return onOpenTask ? (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => onOpenTask(t.id)}
                        className="block w-full cursor-pointer rounded-xl border border-zinc-200/80 bg-white px-3.5 py-2.5 text-left transition-colors hover:border-zinc-300 hover:bg-zinc-50"
                      >
                        {taskInner}
                      </button>
                    ) : (
                      <Link
                        key={t.id}
                        href={`/admin/tasks?task=${encodeURIComponent(t.id)}`}
                        className="block rounded-xl border border-zinc-200/80 bg-white px-3.5 py-2.5 transition-colors hover:border-zinc-300 hover:bg-zinc-50"
                      >
                        {taskInner}
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </aside>
      </div>
    </ModalPortal>
  );
}
