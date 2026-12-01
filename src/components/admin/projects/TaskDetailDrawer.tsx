"use client";

import { toast } from "@/lib/admin/feedback";
import { useEffect, useRef, useState } from "react";
import {
  TaskRow,
  Worker,
  STATUS_CONFIG,
  PRIORITY_CONFIG,
  getAllowedTaskStatusesForRole,
  getAssigneeIds,
  parseDate,
  sanitizeBriefItems,
  sanitizeSubmissions,
  sanitizeTaskEdits,
  type TaskSubmissionItem,
} from "./types";
import { subscribeTaskChat, sendTaskMessage, type ChatMessage } from "@/lib/taskChat";
import {
  sendChatNotificationToWorkers,
  sendExpoPushToWorkers,
  markTaskChatNotificationsReadForAdmin,
} from "@/lib/chatNotifications";
import { db } from "@/lib/firebase";
import { getAuth } from "firebase/auth";
import { TASK_DEPARTMENTS } from "@/lib/admin/constants";
import { resolveAdminRole, type AdminRole } from "@/lib/admin/nav";
import {
  formatTaskAssignAlertCopy,
  getTaskAssignerLabel,
  getTaskCreatorLabel,
  hasDistinctCreator,
  resolveTaskActor,
} from "@/lib/admin/taskAttribution";
import {
  approveTaskBySherif,
  returnTaskWithFileEdits,
  sendTaskToSherifReview,
} from "@/lib/admin/taskWorkflow";
import {
  TaskBriefStrategySection,
  TaskEditsSection,
  TaskStageActionBanner,
  TaskSubmissionsSection,
} from "./TaskWorkflowSections";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import LinkifiedText from "@/components/admin/ui/LinkifiedText";
import RichDescriptionEditor from "@/components/admin/ui/RichDescriptionEditor";

interface Props {
  task: TaskRow;
  workers: Worker[];
  projectName?: string;
  callerRole?: AdminRole;
  onClose: () => void;
  onUpdateTask: (updatedFields: Partial<TaskRow>, notificationMsg?: string) => Promise<void>;
  onApproveTask: (task: TaskRow) => Promise<void>;
  onRejectTask: (task: TaskRow) => Promise<void>;
  onDeleteTask: (taskId: string) => Promise<void>;
}

export default function TaskDetailDrawer({
  task,
  workers,
  projectName,
  callerRole,
  onClose,
  onUpdateTask,
  onDeleteTask,
}: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [isEditingDesc, setIsEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState(task.description);
  const [activeTab, setActiveTab] = useState<"chat" | "assignees" | "details">("chat");
  const [leftTab, setLeftTab] = useState<"brief" | "deliverables" | "proof">("brief");
  const [zoomedImage, setZoomedImage] = useState<string | null>(null);
  const [pushAlertInput, setPushAlertInput] = useState("");
  const [isSendingAlert, setIsSendingAlert] = useState(false);
  const [workflowBusy, setWorkflowBusy] = useState(false);
  const [editTargetSubmission, setEditTargetSubmission] = useState<TaskSubmissionItem | null>(null);

  const effectiveRole: AdminRole =
    callerRole ?? resolveAdminRole(getAuth().currentUser?.email) ?? "ops_admin";
  const isSuper = effectiveRole === "super_admin";
  const allowedStatuses = getAllowedTaskStatusesForRole(effectiveRole);

  const chatBottomRef = useRef<HTMLDivElement>(null);

  // Sync state when task changes
  useEffect(() => {
    setTitleDraft(task.title);
    setDescDraft(task.description);
  }, [task]);

  // Subscribe to Live Task Chat
  useEffect(() => {
    markTaskChatNotificationsReadForAdmin(db, task.id).catch(() => {});
    const unsub = subscribeTaskChat(db, task.id, (msgs) => {
      setMessages(msgs);
      markTaskChatNotificationsReadForAdmin(db, task.id).catch(() => {});
      setTimeout(() => {
        chatBottomRef.current?.scrollIntoView({ behavior: "smooth" });
      }, 50);
    });
    return () => unsub();
  }, [task.id]);

  const handleSendChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatInput.trim()) return;
    setChatBusy(true);
    try {
      const admin = getAuth().currentUser;
      const tokenRes = admin ? await admin.getIdTokenResult().catch(() => null) : null;
      const callerRole = resolveAdminRole(admin?.email, tokenRes?.claims);
      const actor = resolveTaskActor(admin);
      const senderUid = admin?.uid ?? "admin";
      const senderName = actor.name;

      await sendTaskMessage(db, task.id, {
        text: chatInput,
        senderUid,
        senderName,
        senderRole: "admin",
      });

      const recipientUids = getAssigneeIds(task.assignedTo);
      const ownerCandidateEmails = [task.assignedByEmail, task.createdByEmail]
        .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
        .map((e) => e.trim().toLowerCase());
      void sendChatNotificationToWorkers(db, {
        recipientUids,
        taskId: task.id,
        taskTitle: task.title || "Task",
        senderUid,
        senderName,
        messageText: chatInput,
        senderIsOpsAdmin: callerRole === "ops_admin",
        targetAdminEmails: ownerCandidateEmails.length > 0 ? ownerCandidateEmails : undefined,
      }).catch(() => {});
      setChatInput("");
    } finally {
      setChatBusy(false);
    }
  };

  const handleSaveTitle = async () => {
    if (!titleDraft.trim() || titleDraft === task.title) {
      setIsEditingTitle(false);
      return;
    }
    await onUpdateTask({ title: titleDraft.trim() });
    setIsEditingTitle(false);
  };

  const handleSaveDesc = async () => {
    if (descDraft === task.description) {
      setIsEditingDesc(false);
      return;
    }
    await onUpdateTask({ description: descDraft.trim() });
    setIsEditingDesc(false);
  };

  const handleToggleAssignee = async (workerId: string) => {
    const currentIds = getAssigneeIds(task.assignedTo);
    const set = new Set(currentIds);
    if (set.has(workerId)) set.delete(workerId);
    else set.add(workerId);

    const nextIds = Array.from(set);
    const assignedWorkerNames = nextIds
      .map((id) => {
        const w = workers.find((x) => x.id === id);
        return w ? `${w.firstName || ""} ${w.lastName || ""}`.trim() || w.email || w.id : id;
      })
      .join(", ");

    await onUpdateTask({
      assignedTo: nextIds.length === 1 ? nextIds[0] : nextIds,
      assignedWorkerName: assignedWorkerNames || "Unassigned",
    });
  };

  const handleSendCustomAlert = async () => {
    if (!pushAlertInput.trim()) return;
    setIsSendingAlert(true);
    try {
      const recipientUids = getAssigneeIds(task.assignedTo);
      if (recipientUids.length > 0) {
        const actor = resolveTaskActor(getAuth().currentUser);
        const copy = formatTaskAssignAlertCopy({
          actorName: actor.name,
          taskTitle: task.title,
          projectName,
          customMessage: pushAlertInput.trim(),
          action: "updated",
        });
        await sendExpoPushToWorkers(db, {
          recipientUids,
          title: copy.pushTitle,
          body: copy.pushBody,
          taskId: task.id,
          taskTitle: task.title,
        });
        toast.success("Push alert sent", { description: "Assigned workers were notified." });
        setPushAlertInput("");
      }
    } catch {
      toast.error("Failed to send alert");
    } finally {
      setIsSendingAlert(false);
    }
  };

  const handleWorkflowStatusChange = async (nextStatus: string) => {
    if (nextStatus === "completed" && !isSuper) {
      toast.warning("Only Sherif can mark a task completed", {
        description: "Send this task to Review by Sherif first.",
      });
      return;
    }
    if (nextStatus === "pending-approval" && task.status !== "pending-approval") {
      setWorkflowBusy(true);
      try {
        await sendTaskToSherifReview(db, {
          task,
          workers,
          projectName,
          currentUser: getAuth().currentUser,
          callerRole: effectiveRole,
        });
        toast.success("Sent to Review by Sherif");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to send to Sherif");
      } finally {
        setWorkflowBusy(false);
      }
      return;
    }
    if (nextStatus === "completed" && isSuper) {
      setWorkflowBusy(true);
      try {
        await approveTaskBySherif(db, {
          task,
          workers,
          projectName,
          currentUser: getAuth().currentUser,
          callerRole: effectiveRole,
        });
        toast.success("Approved & marked completed by Sherif");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to approve task");
      } finally {
        setWorkflowBusy(false);
      }
      return;
    }
    await onUpdateTask({ status: nextStatus });
  };

  const assignedIds = getAssigneeIds(task.assignedTo);
  const approvedWorkers = (Array.isArray(workers) ? workers : []).filter((w) => w && w.status === "approved");

  return (
    <ModalPortal onClose={onClose}>
      <div
        className="fixed inset-0 z-[120] bg-zinc-950/55 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6 overflow-y-auto animate-fade-in"
        onClick={onClose}
      >
        <div
          className="ui-card shadow-2xl rounded-2xl w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden text-zinc-950 font-sans animate-scale-in"
          onClick={(e) => e.stopPropagation()}
        >
        {/* Drawer Top Header Bar */}
        <div className="px-6 py-3.5 bg-zinc-50/80 border-b border-zinc-100 flex items-center justify-between gap-4 flex-wrap">
          {/* Breadcrumb & Task Status Dropdown */}
          <div className="flex items-center gap-2.5 flex-wrap">
            <span className="font-code text-xs font-semibold text-zinc-500">
              {projectName || "Project"} · #{task.id.slice(-6)}
            </span>

            {/* Role-Gated 5-Stage Status Dropdown */}
            <select
              value={task.status}
              disabled={workflowBusy}
              onChange={(e) => void handleWorkflowStatusChange(e.target.value)}
              className={`px-2.5 py-1 rounded-full text-[11px] font-semibold uppercase tracking-wider border cursor-pointer ${
                STATUS_CONFIG[task.status]?.badge || "bg-zinc-100 text-zinc-800 border-zinc-200"
              }`}
            >
              {allowedStatuses.map((st) => (
                <option key={st} value={st}>
                  {STATUS_CONFIG[st]?.label || st}
                </option>
              ))}
              {!isSuper && task.status === "completed" && (
                <option value="completed" disabled>
                  COMPLETED (SHERIF)
                </option>
              )}
            </select>

            {/* Priority Selector */}
            <select
              value={task.priority}
              onChange={(e) => onUpdateTask({ priority: e.target.value })}
              className={`px-2.5 py-1 rounded-full text-[11px] font-semibold uppercase tracking-wider border cursor-pointer ${
                PRIORITY_CONFIG[task.priority]?.badge || "bg-zinc-100 text-zinc-800 border-zinc-200"
              }`}
            >
              <option value="urgent">🔴 Urgent</option>
              <option value="high">🟠 High</option>
              <option value="medium">🔵 Normal</option>
              <option value="low">⚪ Low</option>
            </select>

            {/* Department Selector */}
            <select
              value={task.department || "general"}
              onChange={(e) => onUpdateTask({ department: e.target.value })}
              className="px-2.5 py-1 rounded-full text-[11px] font-semibold capitalize bg-zinc-100 border border-zinc-200 text-zinc-700 cursor-pointer"
            >
              {TASK_DEPARTMENTS.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </div>

          {/* Close & Delete */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onDeleteTask(task.id)}
              className="px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-50 border border-red-200 rounded-lg cursor-pointer transition-colors"
            >
              Delete
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close drawer"
              className="w-7 h-7 rounded-lg bg-zinc-100 hover:bg-zinc-900 hover:text-white flex items-center justify-center text-sm font-bold transition-colors cursor-pointer"
            >
              &times;
            </button>
          </div>
        </div>

        {/* Drawer Body (Dual Column) */}
        <div className="flex-1 overflow-hidden grid grid-cols-1 lg:grid-cols-12">
          {/* Left Column: Directive Content & Proof (7 Cols) */}
          <div className="lg:col-span-7 p-6 overflow-y-auto space-y-5 border-b lg:border-b-0 lg:border-r border-zinc-100">
            {/* Title */}
            <div>
              {isEditingTitle ? (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleSaveTitle();
                      if (e.key === "Escape") setIsEditingTitle(false);
                    }}
                    autoFocus
                    className="w-full text-xl font-bold tracking-tight px-2.5 py-1 border-2 border-red-600 rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={handleSaveTitle}
                    className="px-3 py-1 bg-red-600 text-white font-bold text-xs rounded-lg cursor-pointer"
                  >
                    Save
                  </button>
                </div>
              ) : (
                <div
                  className="group flex items-start justify-between gap-2 cursor-pointer"
                  onClick={() => setIsEditingTitle(true)}
                >
                  <h2 className="text-xl font-bold tracking-tight text-zinc-950">
                    {task.title}
                  </h2>
                  <span className="opacity-0 group-hover:opacity-100 text-xs text-red-600 font-semibold mt-1">
                    Edit
                  </span>
                </div>
              )}
              <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
                <span className="inline-flex items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-2 py-0.5 font-semibold text-sky-800">
                  Assigned by: {getTaskAssignerLabel(task)}
                </span>
                {hasDistinctCreator(task) && (
                  <span className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-medium text-zinc-600">
                    Created by: {getTaskCreatorLabel(task)}
                  </span>
                )}
                {task.accountName && (
                  <span className="inline-flex items-center gap-1 rounded-lg border border-violet-200 bg-violet-50 px-2 py-0.5 font-semibold text-violet-700">
                    Account: {task.accountName}
                  </span>
                )}
              </div>
            </div>

            {/* 5-Stage Pipeline + Role-Aware Workflow & Edits by Sherif Banner */}
            <TaskStageActionBanner
              task={task}
              role={effectiveRole}
              busy={workflowBusy}
              onSendToSherif={async () => {
                setWorkflowBusy(true);
                try {
                  await sendTaskToSherifReview(db, {
                    task,
                    workers,
                    projectName,
                    currentUser: getAuth().currentUser,
                    callerRole: effectiveRole,
                  });
                  toast.success("Sent to Review by Sherif");
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : "Failed to send to Sherif");
                } finally {
                  setWorkflowBusy(false);
                }
              }}
              onReturnToInProgress={async () => {
                await onUpdateTask({ status: "in-progress" });
                toast.info("Returned to Worker (In Progress)");
              }}
              onApproveComplete={async () => {
                setWorkflowBusy(true);
                try {
                  await approveTaskBySherif(db, {
                    task,
                    workers,
                    projectName,
                    currentUser: getAuth().currentUser,
                    callerRole: effectiveRole,
                  });
                  toast.success("Approved & marked completed by Sherif");
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : "Failed to approve task");
                } finally {
                  setWorkflowBusy(false);
                }
              }}
              onSubmitSherifEdits={async (draftEdits) => {
                setWorkflowBusy(true);
                try {
                  await returnTaskWithFileEdits(db, {
                    task,
                    workers,
                    projectName,
                    currentUser: getAuth().currentUser,
                    callerRole: effectiveRole,
                    newEdits: draftEdits,
                    targetStatus: "edit",
                  });
                  toast.info("Returned to AM Edit with Edits by Sherif");
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : "Failed to send edits");
                } finally {
                  setWorkflowBusy(false);
                }
              }}
            />

            {/* 3 Crisp Sub-Tabs (replaces 7-section vertical scroll wall) */}
            {(() => {
              const subsCount = sanitizeSubmissions(task.submissions).length;
              const editsCount = sanitizeTaskEdits(task.edits).length;
              const delivCount = subsCount + editsCount;
              const leftTabs: Array<{ id: "brief" | "deliverables" | "proof"; label: string; count?: number }> = [
                { id: "brief", label: "Brief & Overview" },
                { id: "deliverables", label: "Submissions & Edits", count: delivCount },
                { id: "proof", label: "Proof & Push", count: task.photo ? 1 : 0 },
              ];
              return (
                <div
                  role="tablist"
                  aria-label="Task content sections"
                  className="flex items-center gap-1 border-b border-zinc-200/80 pb-1"
                >
                  {leftTabs.map((t, idx) => {
                    const selected = leftTab === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        tabIndex={selected ? 0 : -1}
                        onClick={() => setLeftTab(t.id)}
                        onKeyDown={(e) => {
                          if (e.key === "ArrowRight") {
                            e.preventDefault();
                            setLeftTab(leftTabs[(idx + 1) % leftTabs.length]!.id);
                          } else if (e.key === "ArrowLeft") {
                            e.preventDefault();
                            setLeftTab(leftTabs[(idx - 1 + leftTabs.length) % leftTabs.length]!.id);
                          }
                        }}
                        className={`mft-tab-btn inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                          selected
                            ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950"
                            : "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-950"
                        }`}
                      >
                        <span>{t.label}</span>
                        {t.count !== undefined && t.count > 0 && (
                          <span
                            className={`rounded-full px-1.5 py-[1px] font-code text-[9.5px] font-bold ${
                              selected ? "bg-red-600 text-white" : "bg-zinc-200/80 text-zinc-700"
                            }`}
                          >
                            {t.count}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })()}

            {leftTab === "brief" && (
              <div role="tabpanel" className="space-y-5">
                {/* Description Section */}
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-[10px] font-bold font-mono uppercase tracking-widest text-zinc-500">
                      Directive Description
                    </label>
                    {!isEditingDesc && (
                      <button
                        type="button"
                        onClick={() => setIsEditingDesc(true)}
                        className="text-[10px] font-bold uppercase text-red-600 hover:underline cursor-pointer"
                      >
                        Edit Description
                      </button>
                    )}
                  </div>

                  {isEditingDesc ? (
                    <div className="space-y-2">
                      <RichDescriptionEditor
                        value={descDraft}
                        onChange={setDescDraft}
                        placeholder="Write directive description with headlines, paragraphs, and colors..."
                      />
                      <div className="flex items-center gap-2 justify-end">
                        <button
                          type="button"
                          onClick={() => setIsEditingDesc(false)}
                          className="px-3 py-1 border border-zinc-300 rounded text-xs font-bold uppercase cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={handleSaveDesc}
                          className="px-3 py-1 bg-red-600 text-white rounded text-xs font-bold uppercase cursor-pointer"
                        >
                          Save Description
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div
                      onClick={() => setIsEditingDesc(true)}
                      className="p-3.5 bg-zinc-50 border border-zinc-200 rounded-xl text-xs text-zinc-800 leading-relaxed whitespace-pre-wrap cursor-pointer hover:bg-zinc-100/70 transition-colors"
                    >
                      {task.description ? (
                        <LinkifiedText text={task.description} />
                      ) : (
                        <span className="italic text-zinc-400">Click to add directive description...</span>
                      )}
                    </div>
                  )}
                </div>

                {/* Brief & Strategy (Replaces Legacy Subtasks) */}
                <TaskBriefStrategySection
                  task={task}
                  onSaveBriefItems={async (nextBriefItems, clearLegacy) => {
                    await onUpdateTask({
                      briefItems: sanitizeBriefItems(nextBriefItems),
                      ...(clearLegacy ? { subtasks: [] } : {}),
                    });
                  }}
                />
              </div>
            )}

            {leftTab === "deliverables" && (
              <div role="tabpanel" className="space-y-5">
                {/* Task Submissions (Deliverable Files & Links + Per-File Edit Badges) */}
                <TaskSubmissionsSection
                  task={task}
                  onSaveSubmissions={async (nextSubmissions) => {
                    await onUpdateTask({ submissions: sanitizeSubmissions(nextSubmissions) });
                  }}
                  onQuickAddEditForFile={(sub) => setEditTargetSubmission(sub)}
                />

                {/* File-Specific Edits ("Edits by Sherif" & Account Manager Edits) */}
                <TaskEditsSection
                  task={task}
                  role={effectiveRole}
                  preselectedSubmission={editTargetSubmission}
                  onClearPreselected={() => setEditTargetSubmission(null)}
                  onSaveEdits={async (nextEdits) => {
                    await onUpdateTask({ edits: sanitizeTaskEdits(nextEdits) });
                  }}
                  onAddFileEditWithNotify={async (draftEdit) => {
                    await returnTaskWithFileEdits(db, {
                      task,
                      workers,
                      projectName,
                      currentUser: getAuth().currentUser,
                      callerRole: effectiveRole,
                      newEdits: [draftEdit],
                      targetStatus: task.status === "in-progress" ? "in-progress" : "edit",
                    });
                  }}
                />
              </div>
            )}

            {leftTab === "proof" && (
              <div role="tabpanel" className="space-y-5">
                {/* Proof / Attached Photo Gallery */}
                {task.photo ? (
                  <div>
                    <label className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 block mb-2">
                      Proof of Work / Inspection Media
                    </label>
                    <div className="relative group rounded-xl overflow-hidden border border-zinc-200 shadow-sm max-w-md">
                      <img
                        src={task.photo}
                        alt="Task submission proof"
                        className="w-full max-h-64 object-cover cursor-pointer group-hover:scale-102 transition-transform"
                        onClick={() => setZoomedImage(task.photo || null)}
                      />
                      <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
                        <span className="px-3 py-1 bg-white text-zinc-950 font-semibold text-xs rounded-lg shadow">
                          🔍 Click to Zoom Full Screen
                        </span>
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="rounded-xl border border-dashed border-zinc-200 bg-zinc-50/70 px-4 py-3 text-xs text-zinc-500">
                    No proof photo attached to this task yet.
                  </p>
                )}

                {/* Quick Dispatch Worker Mobile Alert */}
                <div className="p-3.5 bg-zinc-50/70 border border-zinc-200/80 rounded-xl space-y-2">
                  <label className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 block">
                    Dispatch Mobile Push Alert to Assigned Workers
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={pushAlertInput}
                      onChange={(e) => setPushAlertInput(e.target.value)}
                      placeholder="Notification text sent to worker device..."
                      className="flex-1 text-xs px-3 py-1.5 bg-white border border-zinc-200 rounded-lg focus:outline-none focus:border-zinc-900"
                    />
                    <button
                      type="button"
                      onClick={handleSendCustomAlert}
                      disabled={isSendingAlert || !pushAlertInput.trim()}
                      className="px-3 py-1.5 bg-zinc-900 hover:bg-zinc-800 text-white text-xs font-semibold rounded-lg disabled:opacity-40 cursor-pointer"
                    >
                      {isSendingAlert ? "..." : "Send Alert"}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Right Column: Metadata & Comms Chat (5 Cols) */}
          <div className="lg:col-span-5 bg-zinc-50/60 flex flex-col h-full overflow-hidden">
            {/* Accessible Tabs (modern-web-guidance: tabs) */}
            <div
              role="tablist"
              aria-label="Directive details and communications"
              className="px-4 pt-2.5 border-b border-zinc-200/80 flex items-center gap-1 bg-zinc-100/60"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "chat"}
                onClick={() => setActiveTab("chat")}
                className={`mft-tab-btn px-3 py-2 text-xs font-semibold transition-all cursor-pointer flex items-center gap-1.5 ${
                  activeTab === "chat"
                    ? "text-red-600"
                    : "text-zinc-500 hover:text-zinc-900"
                }`}
              >
                <span>💬 Live Comms</span>
                {messages.length > 0 && (
                  <span className="text-[10px] px-1.5 py-0.2 bg-zinc-200/80 text-zinc-700 rounded-full font-code font-semibold">
                    {messages.length}
                  </span>
                )}
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "assignees"}
                onClick={() => setActiveTab("assignees")}
                className={`mft-tab-btn px-3 py-2 text-xs font-semibold transition-all cursor-pointer flex items-center gap-1.5 ${
                  activeTab === "assignees"
                    ? "text-red-600"
                    : "text-zinc-500 hover:text-zinc-900"
                }`}
              >
                <span>👤 Assignees ({assignedIds.length})</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "details"}
                onClick={() => setActiveTab("details")}
                className={`mft-tab-btn px-3 py-2 text-xs font-semibold transition-all cursor-pointer ${
                  activeTab === "details"
                    ? "text-red-600"
                    : "text-zinc-500 hover:text-zinc-900"
                }`}
              >
                <span>📅 Schedule</span>
              </button>
            </div>

            {/* Tab 1: Live Chat Comms Stream */}
            {activeTab === "chat" && (
              <div className="flex-1 flex flex-col justify-between overflow-hidden p-4">
                {/* Messages List */}
                <div className="flex-1 overflow-y-auto space-y-2.5 pr-1 max-h-[380px]">
                  {messages.length === 0 ? (
                    <div className="py-12 text-center text-xs text-zinc-400 font-mono italic">
                      No communication records yet. Send a direct message to assigned workers below.
                    </div>
                  ) : (
                    messages.map((m) => {
                      const isAdmin = m.senderRole === "admin";
                      const timeStr = m.createdAt?.toDate?.()?.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

                      return (
                        <div
                          key={m.id}
                          className={`flex flex-col ${isAdmin ? "items-end" : "items-start"}`}
                        >
                          <div
                            className={`max-w-[85%] px-3 py-2 rounded-lg text-xs leading-relaxed font-mono shadow-xs border ${
                              isAdmin
                                ? "bg-red-600 text-white border-red-700"
                                : "bg-white text-zinc-950 border-zinc-300"
                            }`}
                          >
                            {m.text}
                          </div>
                          <span className="text-[9px] text-zinc-400 font-mono mt-0.5 uppercase">
                            {isAdmin ? "Admin (You)" : m.senderName} · {timeStr || "Just now"}
                          </span>
                        </div>
                      );
                    })
                  )}
                  <div ref={chatBottomRef} />
                </div>

                {/* Input Bar */}
                <form onSubmit={handleSendChat} className="mt-3 pt-3 border-t border-zinc-200 flex gap-2">
                  <input
                    type="text"
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    placeholder="Message assigned workers..."
                    disabled={chatBusy}
                    className="flex-1 text-xs px-3 py-2 bg-white border border-zinc-300 rounded font-mono focus:outline-none focus:border-red-600"
                  />
                  <button
                    type="submit"
                    disabled={chatBusy || !chatInput.trim()}
                    className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-bold uppercase rounded disabled:opacity-40 cursor-pointer shadow-xs"
                  >
                    {chatBusy ? "..." : "Send"}
                  </button>
                </form>
              </div>
            )}

            {/* Tab 2: Assignees Manager */}
            {activeTab === "assignees" && (
              <div className="p-4 space-y-3 overflow-y-auto flex-1">
                <p className="text-[10px] font-mono font-bold uppercase text-zinc-500">
                  Select Workers to Assign
                </p>
                <div className="space-y-1.5 max-h-[380px] overflow-y-auto">
                  {approvedWorkers.map((w) => {
                    const isAssigned = assignedIds.includes(w.id);
                    return (
                      <label
                        key={w.id}
                        className={`flex items-center justify-between p-2.5 rounded border cursor-pointer transition-colors ${
                          isAssigned
                            ? "bg-red-50 border-red-300 text-red-950 font-bold"
                            : "bg-white border-zinc-200 text-zinc-800 hover:bg-zinc-100"
                        }`}
                      >
                        <div className="flex items-center gap-2.5">
                          <input
                            type="checkbox"
                            checked={isAssigned}
                            onChange={() => handleToggleAssignee(w.id)}
                            className="accent-red-600 w-4 h-4 cursor-pointer"
                          />
                          <div>
                            <p className="text-xs uppercase">{w.firstName} {w.lastName}</p>
                            {w.role && <p className="text-[10px] text-zinc-500 font-mono">{w.role}</p>}
                          </div>
                        </div>
                        {isAssigned && (
                          <span className="text-[9px] font-bold text-red-700 uppercase bg-red-100 px-1.5 py-0.2 rounded">
                            Assigned
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Tab 3: Timeline & Schedule Details */}
            {activeTab === "details" && (
              <div className="p-4 space-y-4 overflow-y-auto flex-1 text-xs font-mono">
                {/* Start Date Picker */}
                <div>
                  <label className="text-[10px] font-bold uppercase text-zinc-500 block mb-1">
                    Directive Start Date
                  </label>
                  <input
                    type="date"
                    value={
                      task.startDate
                        ? (() => {
                            const d = parseDate(task.startDate);
                            if (!d) return "";
                            const pad = (n: number) => n.toString().padStart(2, "0");
                            return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
                          })()
                        : ""
                    }
                    onChange={(e) => {
                      onUpdateTask({
                        startDate: e.target.value ? new Date(e.target.value) : null,
                      });
                    }}
                    className="w-full p-2 bg-white border border-zinc-300 rounded font-mono text-xs"
                  />
                </div>

                {/* Due Date Picker */}
                <div>
                  <label className="text-[10px] font-bold uppercase text-zinc-500 block mb-1">
                    Directive Due Date
                  </label>
                  <input
                    type="date"
                    value={
                      task.dueDate
                        ? (() => {
                            const d = parseDate(task.dueDate);
                            if (!d) return "";
                            const pad = (n: number) => n.toString().padStart(2, "0");
                            return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
                          })()
                        : ""
                    }
                    onChange={(e) => {
                      onUpdateTask({
                        dueDate: e.target.value ? new Date(e.target.value) : null,
                      });
                    }}
                    className="w-full p-2 bg-white border border-zinc-300 rounded font-mono text-xs"
                  />
                </div>

                {/* Timestamps */}
                <div className="space-y-2 pt-2 border-t border-zinc-200">
                  <div>
                    <span className="text-zinc-500 block text-[10px] uppercase">Created At</span>
                    <span className="text-zinc-800 font-bold">
                      {parseDate(task.createdAt)?.toLocaleString() || "—"}
                    </span>
                  </div>

                  {task.startedAt && (
                    <div>
                      <span className="text-zinc-500 block text-[10px] uppercase">Work Started</span>
                      <span className="text-zinc-800 font-bold">
                        {parseDate(task.startedAt)?.toLocaleString() || "—"}
                      </span>
                    </div>
                  )}

                  {task.submittedForApprovalAt && (
                    <div>
                      <span className="text-amber-800 block text-[10px] uppercase font-bold">Submitted For Review</span>
                      <span className="text-amber-950 font-bold">
                        {parseDate(task.submittedForApprovalAt)?.toLocaleString() || "—"}
                      </span>
                    </div>
                  )}

                  {task.approvedAt && (
                    <div>
                      <span className="text-emerald-800 block text-[10px] uppercase font-bold">Approved By Admin</span>
                      <span className="text-emerald-950 font-bold">
                        {parseDate(task.approvedAt)?.toLocaleString()} ({task.approvedBy || "Admin"})
                      </span>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Full Screen Image Zoom Modal */}
      {zoomedImage && (
        <div
          className="fixed inset-0 z-60 bg-black/90 flex items-center justify-center p-4 backdrop-blur-md"
          onClick={() => setZoomedImage(null)}
        >
          <div className="relative max-w-4xl max-h-[90vh]">
            <img src={zoomedImage} alt="Zoomed proof" className="max-w-full max-h-[90vh] object-contain rounded" />
            <button
              type="button"
              onClick={() => setZoomedImage(null)}
              className="absolute -top-3 -right-3 w-8 h-8 rounded-full bg-white text-black font-bold text-lg flex items-center justify-center shadow-lg cursor-pointer"
            >
              &times;
            </button>
          </div>
        </div>
      )}
    </div>
  </ModalPortal>
  );
}
