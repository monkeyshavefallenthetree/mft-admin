"use client";

import { getAuth } from "firebase/auth";
import { toast } from "@/lib/admin/feedback";
import { useState } from "react";
import {
  Project,
  TaskRow,
  Worker,
  STATUS_CONFIG,
  parseDate,
  getAssigneeIds,
  getAllowedTaskStatusesForRole,
  getTaskBriefItems,
  sanitizeBriefItem,
  sanitizeBriefItems,
  sanitizeHttpUrl,
  type BriefStrategyItem,
  type SubtaskItem,
} from "./types";
import type { WorkspaceAccount } from "@/lib/admin/workspace";
import { TASK_DEPARTMENTS } from "@/lib/admin/constants";
import { resolveAdminRole, type AdminRole } from "@/lib/admin/nav";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import LinkifiedText from "@/components/admin/ui/LinkifiedText";
import RichDescriptionEditor from "@/components/admin/ui/RichDescriptionEditor";

interface Props {
  initialTask?: TaskRow | null;
  projectId?: string;
  projectName?: string;
  callerRole?: AdminRole;
  selectableProjects?: Project[];
  selectableAccounts?: WorkspaceAccount[];
  initialAccountId?: string;
  prefillStatus?: string;
  prefillPriority?: string;
  prefillStartDate?: string;
  prefillDueDate?: string;
  workers: Worker[];
  onClose: () => void;
  onSubmit: (formData: {
    title: string;
    description: string;
    department: string;
    priority: string;
    status: string;
    startDate: string;
    dueDate: string;
    photo: string;
    workerIds: string[];
    notificationMessage: string;
    briefItems?: BriefStrategyItem[];
    subtasks?: SubtaskItem[];
    projectId?: string | null;
    accountId?: string | null;
  }) => Promise<void>;
}

export default function TaskModalForm({
  initialTask,
  projectId,
  projectName,
  callerRole,
  selectableProjects,
  selectableAccounts,
  initialAccountId = "",
  prefillStatus = "assigned",
  prefillPriority = "medium",
  prefillStartDate = "",
  prefillDueDate = "",
  workers,
  onClose,
  onSubmit,
}: Props) {
  const effectiveRole: AdminRole =
    callerRole ?? resolveAdminRole(getAuth().currentUser?.email) ?? "ops_admin";
  const isSuper = effectiveRole === "super_admin";
  const allowedStatuses = getAllowedTaskStatusesForRole(effectiveRole);

  const initialStartDate = initialTask?.startDate
    ? (() => {
        const d = parseDate(initialTask.startDate);
        if (!d) return "";
        const pad = (n: number) => n.toString().padStart(2, "0");
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      })()
    : prefillStartDate;

  const initialDueDate = initialTask?.dueDate
    ? (() => {
        const d = parseDate(initialTask.dueDate);
        if (!d) return "";
        const pad = (n: number) => n.toString().padStart(2, "0");
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      })()
    : prefillDueDate;

  const safePrefillStatus =
    !isSuper && prefillStatus === "completed" ? "assigned" : prefillStatus;

  const [title, setTitle] = useState(initialTask?.title || "");
  const [description, setDescription] = useState(initialTask?.description || "");
  const [selectedProjectId, setSelectedProjectId] = useState(
    initialTask?.projectId || projectId || "",
  );
  const [selectedAccountId, setSelectedAccountId] = useState(
    initialTask?.accountId || initialAccountId || "",
  );
  const [department, setDepartment] = useState(initialTask?.department || "general");
  const [priority, setPriority] = useState(initialTask?.priority || prefillPriority);
  const [status, setStatus] = useState(initialTask?.status || safePrefillStatus);
  const [startDate, setStartDate] = useState(initialStartDate);
  const [dueDate, setDueDate] = useState(initialDueDate);
  const [photo, setPhoto] = useState(initialTask?.photo || "");
  const [workerIds, setWorkerIds] = useState<string[]>(
    initialTask ? getAssigneeIds(initialTask.assignedTo) : []
  );
  const [notificationMessage, setNotificationMessage] = useState("");
  const [briefItems, setBriefItems] = useState<BriefStrategyItem[]>(
    initialTask ? getTaskBriefItems(initialTask) : [],
  );
  const [newBriefTitle, setNewBriefTitle] = useState("");
  const [newBriefDesc, setNewBriefDesc] = useState("");
  const [newBriefLink, setNewBriefLink] = useState("");
  const [saving, setSaving] = useState(false);

  const approvedWorkers = workers.filter((w) => w.status === "approved");

  const handleAddBriefItem = () => {
    if (!newBriefTitle.trim()) return;
    if (newBriefLink.trim() && !sanitizeHttpUrl(newBriefLink)) {
      toast.warning("Invalid link URL", { description: "Links must start with http:// or https://" });
      return;
    }
    const item = sanitizeBriefItem({
      title: newBriefTitle,
      description: newBriefDesc,
      link: newBriefLink,
      createdAt: new Date().toISOString(),
    });
    setBriefItems((prev) => [...prev, item]);
    setNewBriefTitle("");
    setNewBriefDesc("");
    setNewBriefLink("");
  };

  const handleRemoveBriefItem = (id: string) => {
    setBriefItems((prev) => prev.filter((b) => b.id !== id));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      toast.warning("Task title is required");
      return;
    }
    if (workerIds.length === 0) {
      toast.warning("Assign at least one worker");
      return;
    }
    if (!isSuper && status === "completed" && initialTask?.status !== "completed") {
      toast.warning("Only Sherif can mark a task completed");
      return;
    }

    setSaving(true);
    try {
      const cleanBrief = sanitizeBriefItems(briefItems);
      await onSubmit({
        title: title.trim(),
        description: description.trim(),
        department,
        priority,
        status: !isSuper && status === "completed" && !initialTask ? "assigned" : status,
        startDate,
        dueDate,
        photo: photo.trim(),
        workerIds,
        notificationMessage: notificationMessage.trim(),
        briefItems: cleanBrief,
        ...(selectableProjects !== undefined ? { projectId: selectedProjectId || null } : {}),
        ...(selectableAccounts !== undefined ? { accountId: selectedAccountId || null } : {}),
      });
      onClose();
    } catch {
      toast.error("Failed to save task");
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalPortal onClose={onClose}>
      <div
        className="fixed inset-0 z-[120] bg-zinc-950/55 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto animate-fade-in"
        onClick={onClose}
      >
        <div
          className="ui-card shadow-2xl rounded-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-6 text-xs animate-scale-in"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="mb-5 pb-3.5 border-b border-zinc-100 flex items-center justify-between">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-red-600">
                Studio Task Directive
              </p>
              <h3 className="text-base font-bold text-zinc-950 mt-0.5">
                {initialTask ? "Edit Task Directive" : "Create Task Directive"}
              </h3>
              {projectName && (
                <p className="text-[11px] text-zinc-500 font-medium mt-0.5">
                  Project: {projectName}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close modal"
              className="w-7 h-7 rounded-lg bg-zinc-100 hover:bg-zinc-900 hover:text-white flex items-center justify-center text-sm font-bold cursor-pointer transition-colors"
            >
              &times;
            </button>
          </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="space-y-4">
          {(selectableProjects !== undefined || selectableAccounts !== undefined) && (
            <div className="grid grid-cols-1 gap-3 rounded-xl border border-zinc-200 bg-zinc-50/70 p-3 sm:grid-cols-2">
              {selectableProjects !== undefined && (
                <div>
                  <label className="block text-[10px] font-bold uppercase text-zinc-600 mb-1">
                    Project (Optional)
                  </label>
                  <select
                    value={selectedProjectId}
                    onChange={(e) => {
                      const nextPid = e.target.value;
                      setSelectedProjectId(nextPid);
                      const proj = selectableProjects.find((p) => p.id === nextPid);
                      if (proj?.accountId && selectableAccounts?.some((a) => a.id === proj.accountId)) {
                        setSelectedAccountId(proj.accountId);
                      }
                    }}
                    className="w-full px-2.5 py-2 bg-white border border-zinc-300 rounded text-xs text-zinc-950 cursor-pointer"
                  >
                    <option value="">No project (Standalone task)</option>
                    {selectableProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {selectableAccounts !== undefined && (
                <div>
                  <label className="block text-[10px] font-bold uppercase text-zinc-600 mb-1">
                    Workspace Account (Optional)
                  </label>
                  <select
                    value={selectedAccountId}
                    onChange={(e) => setSelectedAccountId(e.target.value)}
                    className="w-full px-2.5 py-2 bg-white border border-zinc-300 rounded text-xs text-zinc-950 cursor-pointer"
                  >
                    <option value="">No linked account</option>
                    {selectableAccounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          )}

          <div>
            <label className="block text-[10px] font-bold uppercase text-zinc-600 mb-1">
              Title *
            </label>
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Cut fallen branch at Site Alpha..."
              className="w-full px-3 py-2 bg-white border border-zinc-300 rounded text-sm text-zinc-950 focus:outline-none focus:border-red-600 font-mono"
            />
          </div>

          <div>
            <label className="block text-[10px] font-bold uppercase text-zinc-600 mb-1">
              Description (Headlines, Paragraphs &amp; Colors) *
            </label>
            <RichDescriptionEditor
              value={description}
              onChange={setDescription}
              placeholder="Full directive scope, safety requirements, equipment needed..."
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[10px] font-bold uppercase text-zinc-600 mb-1">
                Department *
              </label>
              <select
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
                className="w-full px-2.5 py-2 bg-white border border-zinc-300 rounded text-xs text-zinc-950 uppercase cursor-pointer"
              >
                {TASK_DEPARTMENTS.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[10px] font-bold uppercase text-zinc-600 mb-1">
                Priority
              </label>
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
                className="w-full px-2.5 py-2 bg-white border border-zinc-300 rounded text-xs text-zinc-950 uppercase cursor-pointer"
              >
                <option value="urgent">🔴 Urgent</option>
                <option value="high">🟠 High</option>
                <option value="medium">🔵 Normal / Medium</option>
                <option value="low">⚪ Low</option>
              </select>
            </div>
          </div>

          {initialTask && (
            <div>
              <label className="block text-[10px] font-bold uppercase text-zinc-600 mb-1">
                Status
              </label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value)}
                className="w-full px-2.5 py-2 bg-white border border-zinc-300 rounded text-xs text-zinc-950 uppercase cursor-pointer"
              >
                {allowedStatuses.map((st) => (
                  <option key={st} value={st}>
                    {STATUS_CONFIG[st]?.label || st}
                  </option>
                ))}
                {!isSuper && initialTask.status === "completed" && (
                  <option value="completed" disabled>
                    COMPLETED (SHERIF ONLY)
                  </option>
                )}
              </select>
            </div>
          )}

          {/* Assignees Selector */}
          <div>
            <label className="block text-[10px] font-bold uppercase text-zinc-600 mb-1">
              Assign Workers * ({workerIds.length} Selected)
            </label>
            <div className="max-h-36 overflow-y-auto border border-zinc-300 rounded bg-zinc-50 p-2 space-y-1">
              {approvedWorkers.length === 0 ? (
                <p className="text-xs text-zinc-400 italic">No approved workers available.</p>
              ) : (
                approvedWorkers.map((w) => {
                  const isAssigned = workerIds.includes(w.id);
                  return (
                    <label
                      key={w.id}
                      className={`flex items-center justify-between p-1.5 rounded text-xs uppercase cursor-pointer transition-colors ${
                        isAssigned
                          ? "bg-red-50 text-red-950 font-bold"
                          : "text-zinc-800 hover:bg-zinc-100"
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={isAssigned}
                          onChange={() => {
                            const set = new Set(workerIds);
                            if (set.has(w.id)) set.delete(w.id);
                            else set.add(w.id);
                            setWorkerIds(Array.from(set));
                          }}
                          className="accent-red-600"
                        />
                        <span>
                          {w.firstName} {w.lastName}
                        </span>
                      </div>
                      {w.role && (
                        <span className="text-[10px] text-zinc-500 font-mono">
                          {w.role}
                        </span>
                      )}
                    </label>
                  );
                })
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[10px] font-bold uppercase text-zinc-600 mb-1">
                Start Date
              </label>
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-white border border-zinc-300 rounded text-xs text-zinc-950 font-mono"
              />
              <div className="flex flex-wrap items-center gap-1 mt-1">
                {[
                  { label: "Today", offset: 0 },
                  { label: "Tmrw", offset: 1 },
                  { label: "+3d", offset: 3 },
                ].map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => {
                      const d = new Date();
                      d.setDate(d.getDate() + p.offset);
                      const pad = (n: number) => n.toString().padStart(2, "0");
                      setStartDate(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
                    }}
                    className="px-1.5 py-0.5 rounded bg-zinc-100 hover:bg-zinc-200 text-[9px] font-bold text-zinc-700 cursor-pointer"
                  >
                    {p.label}
                  </button>
                ))}
                {startDate && (
                  <button
                    type="button"
                    onClick={() => setStartDate("")}
                    className="px-1.5 py-0.5 rounded text-[9px] font-bold text-zinc-400 hover:text-red-600 cursor-pointer"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            <div>
              <label className="block text-[10px] font-bold uppercase text-zinc-600 mb-1">
                Due Date
              </label>
              <input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-white border border-zinc-300 rounded text-xs text-zinc-950 font-mono"
              />
              <div className="flex flex-wrap items-center gap-1 mt-1">
                {[
                  { label: "Today", offset: 0 },
                  { label: "Tmrw", offset: 1 },
                  { label: "+3d", offset: 3 },
                  { label: "+1w", offset: 7 },
                ].map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => {
                      const d = new Date();
                      d.setDate(d.getDate() + p.offset);
                      const pad = (n: number) => n.toString().padStart(2, "0");
                      setDueDate(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
                    }}
                    className="px-1.5 py-0.5 rounded bg-zinc-100 hover:bg-zinc-200 text-[9px] font-bold text-zinc-700 cursor-pointer"
                  >
                    {p.label}
                  </button>
                ))}
                {dueDate && (
                  <button
                    type="button"
                    onClick={() => setDueDate("")}
                    className="px-1.5 py-0.5 rounded text-[9px] font-bold text-zinc-400 hover:text-red-600 cursor-pointer"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>
          </div>

          {startDate && dueDate && startDate > dueDate && (
            <p className="text-[11px] font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded px-2.5 py-1.5">
              ⚠️ Start date ({startDate}) is after the due date ({dueDate}).
            </p>
          )}

          <div>
            <label className="block text-[10px] font-bold uppercase text-zinc-600 mb-1">
              Photo URL (Optional)
            </label>
            <input
              type="text"
              value={photo}
              onChange={(e) => setPhoto(e.target.value)}
              placeholder="https://..."
              className="w-full px-2.5 py-1.5 bg-white border border-zinc-300 rounded text-xs text-zinc-950 font-mono"
            />
          </div>

          {/* Brief & Strategy Builder (Replaces Subtasks) */}
          <div className="border border-zinc-200 rounded-lg p-3 bg-zinc-50 space-y-2.5">
            <div className="flex items-center justify-between">
              <label className="block text-[10px] font-bold uppercase text-zinc-600">
                🧭 Brief &amp; Strategy ({briefItems.length})
              </label>
              <span className="text-[10px] font-mono text-zinc-400">
                Title, link &amp; description
              </span>
            </div>

            <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
              {briefItems.map((item) => {
                const safeLink = sanitizeHttpUrl(item.link);
                return (
                  <div
                    key={item.id}
                    className="p-2 bg-white border border-zinc-200 rounded text-xs flex items-start justify-between gap-2"
                  >
                    <div className="flex-1 min-w-0">
                      <span className="font-semibold block truncate text-zinc-900">
                        {item.title}
                      </span>
                      {item.description && (
                        <p className="text-[11px] whitespace-pre-wrap text-zinc-500">
                          <LinkifiedText text={item.description} />
                        </p>
                      )}
                      {safeLink && (
                        <a
                          href={safeLink}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          className="inline-flex items-center gap-1 text-[10px] text-blue-600 hover:underline mt-0.5 truncate"
                        >
                          <span>🔗</span>
                          <span className="truncate">{safeLink.replace(/^https?:\/\//i, "")}</span>
                        </a>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRemoveBriefItem(item.id)}
                      className="text-zinc-400 hover:text-red-600 px-1 cursor-pointer text-sm font-bold shrink-0"
                      title="Remove brief item"
                    >
                      &times;
                    </button>
                  </div>
                );
              })}
              {briefItems.length === 0 && (
                <p className="text-xs text-zinc-400 italic py-0.5">No Brief &amp; Strategy items added yet.</p>
              )}
            </div>

            <div className="bg-white border border-zinc-200 rounded p-2.5 space-y-2">
              <input
                type="text"
                value={newBriefTitle}
                onChange={(e) => setNewBriefTitle(e.target.value)}
                placeholder="+ Brief / Strategy title (required)..."
                className="w-full text-xs px-2 py-1.5 border border-zinc-300 rounded focus:border-red-600 focus:outline-none"
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <input
                  type="url"
                  value={newBriefLink}
                  onChange={(e) => setNewBriefLink(e.target.value)}
                  placeholder="https://... (Figma, Drive, Doc link)"
                  className="text-[11px] px-2 py-1 border border-zinc-200 rounded focus:border-red-600 focus:outline-none text-blue-700"
                />
                <input
                  type="text"
                  value={newBriefDesc}
                  onChange={(e) => setNewBriefDesc(e.target.value)}
                  placeholder="Description / creative direction..."
                  className="text-[11px] px-2 py-1 border border-zinc-200 rounded focus:border-red-600 focus:outline-none text-zinc-700"
                />
              </div>
              <div className="flex justify-end pt-0.5">
                <button
                  type="button"
                  onClick={handleAddBriefItem}
                  disabled={!newBriefTitle.trim()}
                  className="px-2.5 py-1 bg-zinc-900 hover:bg-black text-white text-[11px] font-bold uppercase rounded disabled:opacity-40 cursor-pointer transition-colors"
                >
                  + Add Brief Item
                </button>
              </div>
            </div>
          </div>

          <div>
            <label className="block text-[10px] font-bold uppercase text-zinc-600 mb-1">
              Custom Push Notification Alert to Worker Mobile (Optional)
            </label>
            <input
              type="text"
              value={notificationMessage}
              onChange={(e) => setNotificationMessage(e.target.value)}
              placeholder="Immediate notification alert..."
              className="w-full px-3 py-1.5 bg-white border border-zinc-300 rounded text-xs text-zinc-950 font-mono"
            />
          </div>

          {/* Action Buttons */}
          <div className="flex gap-2.5 pt-3 border-t border-zinc-100">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="flex-1 brutal-btn-outline py-2.5"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="flex-1 py-2.5 bg-red-600 hover:bg-red-700 text-white font-semibold rounded-xl transition-colors cursor-pointer shadow-2xs disabled:opacity-50"
            >
              {saving ? "Saving..." : initialTask ? "Save Changes" : "Create Directive"}
            </button>
          </div>
        </form>
      </div>
    </div>
  </ModalPortal>
  );
}
