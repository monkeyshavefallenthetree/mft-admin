"use client";

import { useEffect, useRef, useState, useMemo } from "react";
import {
  collection,
  query,
  orderBy,
  onSnapshot,
  doc,
  updateDoc,
  deleteDoc,
  addDoc,
  serverTimestamp,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import { subscribeTaskChat, sendTaskMessage, type ChatMessage } from "@/lib/taskChat";
import {
  sendChatNotificationToWorkers,
  sendExpoPushToWorkers,
  subscribeAdminChatNotifications,
  markTaskChatNotificationsReadForAdmin,
  type ChatNotification,
} from "@/lib/chatNotifications";
import { getAuth, onAuthStateChanged } from "firebase/auth";
import { DEPARTMENTS } from "@/lib/admin/constants";
import { toast, confirmDialog, promptDialog } from "@/lib/admin/feedback";
import { logActivity } from "@/lib/admin/activity";
import {
  buildTaskCreateAttribution,
  buildTaskReassignAttribution,
  didAssigneesChange,
  formatTaskAssignAlertCopy,
  getTaskAssignerKey,
  getTaskAssignerLabel,
  getTaskCreatorLabel,
  hasDistinctCreator,
  resolveTaskActor,
  resolveTaskAssigner,
  type TaskAssignmentHistoryEntry,
} from "@/lib/admin/taskAttribution";
import { summarizeTaskAssigners } from "@/lib/admin/workspace";
import { notifyAdmins } from "@/lib/adminNotifications";
import { useUrlState } from "@/lib/admin/useUrlState";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import LinkifiedText, { stripRichHtml } from "@/components/admin/ui/LinkifiedText";
import RichDescriptionEditor from "@/components/admin/ui/RichDescriptionEditor";
import ProjectBoardView from "@/components/admin/projects/ProjectBoardView";
import { ChartCard, BarCompare, DonutBreakdown } from "@/components/admin/ui/Charts";
import {
  BriefStrategyItem,
  STATUS_CONFIG,
  StatusCategory,
  SubtaskItem,
  TaskEditItem,
  TaskRow,
  TaskSubmissionItem,
  Worker as ProjectWorker,
  getAllowedTaskStatusesForRole,
  getTaskBriefItems,
  getUnresolvedSherifEdits,
  hasPendingSherifEdits,
  sanitizeBriefItem,
  sanitizeBriefItems,
  sanitizeHttpUrl,
  sanitizeSubmissions,
  sanitizeTaskEdits,
} from "@/components/admin/projects/types";
import { resolveAdminRole, type AdminRole } from "@/lib/admin/nav";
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
} from "@/components/admin/projects/TaskWorkflowSections";

interface Task {
  id: string;
  title: string;
  description: string;
  projectName?: string;
  projectId?: string;
  assignedTo?: string | string[];
  assignedWorkerIds?: string[];
  assignedWorkerName?: string;
  createdBy?: string | null;
  createdByEmail?: string | null;
  createdByName?: string | null;
  createdByRole?: string | null;
  assignedBy?: string | null;
  assignedByEmail?: string | null;
  assignedByName?: string | null;
  assignedByRole?: string | null;
  assignedAt?: { toDate?: () => Date } | Date | string | null;
  accountId?: string | null;
  accountName?: string | null;
  assignmentHistory?: TaskAssignmentHistoryEntry[];
  priority: string;
  status: string;
  startDate?: { toDate?: () => Date } | Date | string | null;
  dueDate?: { toDate?: () => Date } | Date | string | null;
  createdAt?: { toDate?: () => Date } | Date | string | null;
  updatedAt?: { toDate?: () => Date } | Date | string | null;
  rejectionReason?: string;
  department?: string;
  photo?: string | null;
  startedAt?: { toDate?: () => Date } | Date | string | null;
  finishedAt?: { toDate?: () => Date } | Date | string | null;
  finishedByUid?: string | null;
  finishedByName?: string | null;
  submittedForEditAt?: { toDate?: () => Date } | Date | string | null;
  sentToSherifReviewAt?: { toDate?: () => Date } | Date | string | null;
  sentToSherifByName?: string | null;
  submittedForApprovalAt?: { toDate?: () => Date } | Date | string | null;
  approvedAt?: { toDate?: () => Date } | Date | string | null;
  approvedBy?: string | null;
  sherifReviewedAt?: { toDate?: () => Date } | Date | string | null;
  sherifReviewedBy?: string | null;
  returnedBySherif?: boolean;
  briefItems?: BriefStrategyItem[];
  submissions?: TaskSubmissionItem[];
  edits?: TaskEditItem[];
  subtasks?: SubtaskItem[];
}

interface ProjectRow {
  id: string;
  name: string;
  accountId?: string | null;
  clientName?: string | null;
  accountManagerEmail?: string | null;
}

interface Worker {
  id: string;
  firstName: string;
  lastName: string;
  role: string;
  department?: string;
  status: string;
}

const STATUS_COLORS: Record<string, string> = {
  assigned: "bg-blue-50 text-blue-700 border-blue-300 font-bold",
  "in-progress": "bg-sky-50 text-sky-800 border-sky-300 font-bold",
  edit: "bg-violet-50 text-violet-800 border-violet-300 font-bold",
  "pending-approval": "bg-amber-100 text-amber-900 border-amber-400 font-bold",
  completed: "bg-emerald-50 text-emerald-700 border-emerald-300 font-bold",
};

const PRIORITY_COLORS: Record<string, string> = {
  low: "text-zinc-600 font-bold",
  medium: "text-blue-700 font-bold",
  high: "text-orange-700 font-bold",
  urgent: "text-red-700 font-bold",
};

function formatRole(role: string) {
  if (!role) return "Worker";
  return role
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function assignedWorkerIds(assignedTo: string | string[] | undefined | null): string[] {
  if (!assignedTo) return [];
  if (Array.isArray(assignedTo)) return assignedTo.filter(Boolean);
  if (typeof assignedTo === "string") return [assignedTo];
  return [];
}

function formatLocalDateInput(val: unknown): string {
  if (!val) return "";
  let d: Date | null = null;
  if (val && typeof (val as { toDate?: () => Date }).toDate === "function") {
    d = (val as { toDate: () => Date }).toDate();
  } else if (val instanceof Date) {
    d = val;
  } else if (typeof val === "string") {
    d = new Date(val);
  }
  if (!d || isNaN(d.getTime())) return "";
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

type ModalMode = "create" | "edit" | null;
type StatusFilter = "all" | "assigned" | "in-progress" | "edit" | "pending-approval" | "completed";

export default function AdminTasksPage() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [detailTask, setDetailTask] = useState<Task | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const chatBottomRef = useRef<HTMLDivElement>(null);
  const [chatNotifications, setChatNotifications] = useState<ChatNotification[]>([]);
  const [deepLinkTaskId, setDeepLinkTaskId] = useUrlState("task", "");
  const [callerRole, setCallerRole] = useState<AdminRole>("super_admin");
  const [workflowBusy, setWorkflowBusy] = useState(false);
  const [editTargetSubmission, setEditTargetSubmission] = useState<TaskSubmissionItem | null>(null);

  // Filters & Search (mirrored to the URL so views are shareable)
  const [statusFilterRaw, setStatusFilterRaw] = useUrlState("status", "all");
  const statusFilter = statusFilterRaw as StatusFilter;
  const setStatusFilter = (v: StatusFilter) => setStatusFilterRaw(v);
  const [searchQuery, setSearchQuery] = useUrlState("q", "");
  const [departmentFilter, setDepartmentFilter] = useState<string>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [priorityFilter, setPriorityFilter] = useState<string>("all");
  const [assignedByFilter, setAssignedByFilter] = useState<string>("all");
  const [showAnalytics, setShowAnalytics] = useState<boolean>(false);
  const [filtersOpen, setFiltersOpen] = useState<boolean>(false);
  const [archiveExpanded, setArchiveExpanded] = useState<boolean>(false);

  // View Mode: list vs board
  const [viewModeRaw, setViewModeRaw] = useUrlState("view", "list");
  const viewMode = (viewModeRaw === "board" ? "board" : "list") as "list" | "board";
  const setViewMode = (v: "list" | "board") => setViewModeRaw(v);

  // Modal State
  const [modalMode, setModalMode] = useState<ModalMode>(null);
  const [editId, setEditId] = useState("");
  const [workerSearch, setWorkerSearch] = useState("");
  const [saving, setSaving] = useState(false);

  const [formBriefTitle, setFormBriefTitle] = useState("");
  const [formBriefDesc, setFormBriefDesc] = useState("");
  const [formBriefLink, setFormBriefLink] = useState("");

  const [form, setForm] = useState({
    title: "",
    description: "",
    projectId: "",
    projectName: "",
    department: "general",
    assignedWorkerIds: [] as string[],
    priority: "medium",
    status: "assigned",
    startDate: "",
    dueDate: "",
    photo: "",
    notificationMessage: "",
    briefItems: [] as BriefStrategyItem[],
  });

  const isSuperAdmin = callerRole === "super_admin";
  const allowedStatuses = getAllowedTaskStatusesForRole(callerRole);

  useEffect(() => {
    const q = query(collection(db, "tasks"), orderBy("createdAt", "desc"));
    const unsub = onSnapshot(
      q,
      (snap) => {
        const items: Task[] = [];
        snap.forEach((d) => items.push({ id: d.id, ...d.data() } as Task));
        setTasks(items);
        setLoading(false);
      },
      (err) => {
        console.error("Error loading tasks:", err);
        setLoading(false);
      },
    );
    return () => unsub();
  }, []);

  useEffect(() => {
    const q = query(collection(db, "workers"));
    const unsub = onSnapshot(q, (snap) => {
      const items: Worker[] = [];
      snap.forEach((d) => items.push({ id: d.id, ...d.data() } as Worker));
      setWorkers(items);
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    return onSnapshot(collection(db, "projects"), (snap) => {
      const list: ProjectRow[] = [];
      snap.forEach((d) => {
        const data = d.data() as {
          name?: string;
          accountId?: string | null;
          clientName?: string | null;
          accountManagerEmail?: string | null;
        };
        list.push({
          id: d.id,
          name: data.name || d.id,
          accountId: data.accountId ?? null,
          clientName: data.clientName ?? null,
          accountManagerEmail: data.accountManagerEmail ?? null,
        });
      });
      list.sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
      setProjects(list);
    });
  }, []);

  // Keep detailTask updated in real-time when tasks change
  useEffect(() => {
    if (detailTask) {
      const fresh = tasks.find((t) => t.id === detailTask.id);
      if (fresh) setDetailTask(fresh);
    }
  }, [tasks]);

  // Open task detail modal when navigated via ?task=<id> from notification bell / toast / push
  useEffect(() => {
    if (!deepLinkTaskId || tasks.length === 0) return;
    const match = tasks.find((t) => t.id === deepLinkTaskId);
    if (match) {
      setDetailTask(match);
      setDeepLinkTaskId("");
    }
  }, [deepLinkTaskId, tasks, setDeepLinkTaskId]);

  const handleAddFormBriefItem = () => {
    if (!formBriefTitle.trim()) return;
    if (formBriefLink.trim() && !sanitizeHttpUrl(formBriefLink)) {
      toast.warning("Invalid link URL", { description: "Links must start with http:// or https://" });
      return;
    }
    const item = sanitizeBriefItem({
      title: formBriefTitle,
      description: formBriefDesc,
      link: formBriefLink,
      createdAt: new Date().toISOString(),
    });
    setForm((prev) => ({ ...prev, briefItems: [...prev.briefItems, item] }));
    setFormBriefTitle("");
    setFormBriefDesc("");
    setFormBriefLink("");
  };

  const handleRemoveFormBriefItem = (briefId: string) => {
    setForm((prev) => ({
      ...prev,
      briefItems: prev.briefItems.filter((b) => b.id !== briefId),
    }));
  };

  // Subscribe to admin chat notifications + resolve callerRole
  useEffect(() => {
    let chatUnsub: (() => void) | null = null;
    const authUnsub = onAuthStateChanged(getAuth(), (user) => {
      if (!user) return;
      void user.getIdTokenResult().then((res) => {
        const resolved = resolveAdminRole(user.email, res.claims);
        if (resolved) setCallerRole(resolved);
      }).catch(() => {});
      chatUnsub = subscribeAdminChatNotifications(db, (notifs) => {
        setChatNotifications(notifs);
      });
    });
    return () => {
      authUnsub();
      chatUnsub?.();
    };
  }, []);

  // Subscribe to task chat when detail modal opens
  useEffect(() => {
    if (!detailTask) {
      setChatMessages([]);
      return;
    }
    markTaskChatNotificationsReadForAdmin(db, detailTask.id).catch(() => {});
    const unsub = subscribeTaskChat(db, detailTask.id, (msgs) => {
      setChatMessages(msgs);
      markTaskChatNotificationsReadForAdmin(db, detailTask.id).catch(() => {});
      setTimeout(() => {
        chatBottomRef.current?.scrollIntoView({ behavior: "smooth" });
      }, 50);
    });
    return () => unsub();
  }, [detailTask]);

  const handleSendChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatInput.trim() || !detailTask) return;
    setChatBusy(true);
    try {
      const admin = getAuth().currentUser;
      const actor = resolveTaskActor(admin, callerRole);
      const senderUid = admin?.uid ?? "admin";
      const senderName = actor.name;
      await sendTaskMessage(db, detailTask.id, {
        text: chatInput,
        senderUid,
        senderName,
        senderRole: "admin",
      });
      const recipientUids = assignedWorkerIds(detailTask.assignedTo);
      const chatOwnerEmail = (
        (detailTask.projectId
          ? projects.find((p) => p.id === detailTask.projectId)?.accountManagerEmail
          : null) ||
        detailTask.assignedByEmail ||
        detailTask.createdByEmail ||
        ""
      )
        .trim()
        .toLowerCase();
      const chatActorEmail = (admin?.email || "").trim().toLowerCase();
      void sendChatNotificationToWorkers(db, {
        recipientUids,
        taskId: detailTask.id,
        taskTitle: detailTask.title || "Task",
        senderUid,
        senderName,
        messageText: chatInput,
        targetAdminEmails:
          chatOwnerEmail && chatOwnerEmail !== chatActorEmail ? [chatOwnerEmail] : undefined,
      }).catch(() => {});
      setChatInput("");
    } finally {
      setChatBusy(false);
    }
  };

  const getWorkerName = (id: string) => {
    const w = workers.find((w) => w.id === id);
    return w ? `${w.firstName} ${w.lastName}` : id || "Unassigned";
  };

  const formatAssignees = (assignedTo: string | string[] | undefined | null) => {
    const ids = assignedWorkerIds(assignedTo);
    if (ids.length === 0) return "Unassigned";
    return ids.map((id) => getWorkerName(id)).join(", ");
  };

  const approvedWorkers = useMemo(() => {
    return workers.filter((w) => w.status === "approved");
  }, [workers]);

  const filteredModalWorkers = useMemo(() => {
    const q = workerSearch.trim().toLowerCase();
    if (!q) return approvedWorkers;
    return approvedWorkers.filter((w) => {
      const name = `${w.firstName} ${w.lastName}`.toLowerCase();
      const role = (w.role || "").toLowerCase();
      const dept = (w.department || "").toLowerCase();
      return name.includes(q) || role.includes(q) || dept.includes(q);
    });
  }, [approvedWorkers, workerSearch]);

  const projectById = useMemo(() => {
    const m = new Map<string, string>();
    projects.forEach((p) => m.set(p.id, p.name));
    return m;
  }, [projects]);

  const openCreate = () => {
    setForm({
      title: "",
      description: "",
      projectId: "",
      projectName: "",
      department: "general",
      assignedWorkerIds: [],
      priority: "medium",
      status: "assigned",
      startDate: "",
      dueDate: "",
      photo: "",
      notificationMessage: "",
      briefItems: [],
    });
    setFormBriefTitle("");
    setFormBriefDesc("");
    setFormBriefLink("");
    setWorkerSearch("");
    setModalMode("create");
  };

  const openEdit = (task: Task) => {
    const startDateStr = formatLocalDateInput(task.startDate);
    const dueDateStr = formatLocalDateInput(task.dueDate);
    const assignedIds = assignedWorkerIds(task.assignedTo);
    setForm({
      title: task.title || "",
      description: task.description || "",
      projectId: task.projectId || "",
      projectName: task.projectName || (task.projectId ? projectById.get(task.projectId) || "" : ""),
      department: task.department || "general",
      assignedWorkerIds: assignedIds,
      priority: task.priority || "medium",
      status: task.status || "assigned",
      startDate: startDateStr,
      dueDate: dueDateStr,
      photo: task.photo || "",
      notificationMessage: "",
      briefItems: getTaskBriefItems(task),
    });
    setFormBriefTitle("");
    setFormBriefDesc("");
    setFormBriefLink("");
    setEditId(task.id);
    setWorkerSearch("");
    setModalMode("edit");
  };

  const toggleAssignee = (workerId: string) => {
    setForm((prev) => {
      const set = new Set(prev.assignedWorkerIds);
      if (set.has(workerId)) set.delete(workerId);
      else set.add(workerId);
      return { ...prev, assignedWorkerIds: [...set] };
    });
  };

  const selectAllApprovedWorkers = () => {
    setForm((prev) => ({
      ...prev,
      assignedWorkerIds: approvedWorkers.map((w) => w.id),
    }));
  };

  const clearAllAssignees = () => {
    setForm((prev) => ({
      ...prev,
      assignedWorkerIds: [],
    }));
  };

  const firestoreAssignedTo = (ids: string[]) => {
    if (ids.length === 0) return "";
    if (ids.length === 1) return ids[0];
    return ids;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.title.trim()) {
      toast.warning("Task title is required");
      return;
    }

    setSaving(true);
    try {
      const currentAdmin = getAuth().currentUser;
      const actor = resolveTaskActor(currentAdmin);
      const actorName = actor.name;
      const matchedProject = form.projectId ? projects.find((p) => p.id === form.projectId) ?? null : null;
      const projName = form.projectId ? projectById.get(form.projectId) || form.projectName : form.projectName;
      const assignedTo = firestoreAssignedTo(form.assignedWorkerIds);
      const assignedWorkerNamesList = form.assignedWorkerIds.map((id) => getWorkerName(id));
      const assignedWorkerNames = assignedWorkerNamesList.join(", ");

      const scopedTaskNotifyTarget = (
        ownerEmail?: string | null,
      ): { targetRoles: ("super_admin" | "ops_admin")[]; targetEmails?: string[] } => {
        const clean = (ownerEmail || "").trim().toLowerCase();
        const actorLower = (actor.email || "").trim().toLowerCase();
        if (clean && clean !== actorLower) {
          return { targetRoles: ["super_admin", "ops_admin"], targetEmails: [clean] };
        }
        return { targetRoles: ["super_admin"] };
      };

      if (modalMode === "create") {
        const attribution = buildTaskCreateAttribution({
          actor,
          assignedTo,
          assignedWorkerName: assignedWorkerNames || "Unassigned",
          accountId: matchedProject?.accountId ?? null,
          accountName: matchedProject?.clientName ?? null,
          assignedAtValue: serverTimestamp(),
        });
        const cleanBrief = sanitizeBriefItems(form.briefItems);
        const safeInitialStatus =
          !isSuperAdmin && form.status === "completed" ? "assigned" : form.status || "assigned";
        const payload: Record<string, unknown> = {
          title: form.title.trim(),
          description: form.description.trim(),
          projectName: projName || "",
          department: form.department || "general",
          photo: form.photo.trim() || null,
          assignedTo,
          assignedWorkerName: assignedWorkerNames || "Unassigned",
          priority: form.priority,
          status: safeInitialStatus,
          startDate: form.startDate ? new Date(form.startDate) : null,
          dueDate: form.dueDate ? new Date(form.dueDate) : null,
          briefItems: cleanBrief,
          ...attribution,
          ...(safeInitialStatus === "pending-approval"
            ? { sentToSherifReviewAt: serverTimestamp(), sentToSherifByName: actorName }
            : {}),
          createdAt: serverTimestamp(),
        };
        if (form.projectId) {
          payload.projectId = form.projectId;
        }
        const taskRef = await addDoc(collection(db, "tasks"), payload);

        const copy = formatTaskAssignAlertCopy({
          actorName,
          taskTitle: form.title.trim(),
          projectName: projName || null,
          customMessage: form.notificationMessage.trim() || null,
          action: "assigned",
        });

        for (const workerId of form.assignedWorkerIds) {
          await addDoc(collection(db, "alerts"), {
            recipients: [workerId],
            title: copy.alertTitle,
            message: copy.alertMessage,
            type: "task_assigned",
            taskId: taskRef.id,
            projectId: form.projectId || null,
            projectName: projName || null,
            taskStage: safeInitialStatus,
            assignedByName: actorName,
            assignedByEmail: actor.email,
            assignedByRole: actor.role,
            workerNames: assignedWorkerNamesList,
            priority: form.priority || "medium",
            isRead: false,
            createdAt: serverTimestamp(),
            sentAt: serverTimestamp(),
            sentBy: actorName,
          });
        }

        if (form.assignedWorkerIds.length > 0) {
          void sendExpoPushToWorkers(db, {
            recipientUids: form.assignedWorkerIds,
            title: copy.pushTitle,
            body: copy.pushBody,
            taskId: taskRef.id,
            taskTitle: form.title,
          }).catch(() => {});
        }
        void notifyAdmins(db, {
          ...scopedTaskNotifyTarget(matchedProject?.accountManagerEmail),
          category: "task",
          eventType: "task_created",
          taskStage: safeInitialStatus as StatusCategory,
          title: `📋 Task Assigned by ${actorName}: ${form.title.trim()}`,
          body: `${actorName} assigned "${form.title.trim()}" to ${assignedWorkerNames || "Unassigned"}${projName ? ` (${projName})` : ""}.`,
          href: `/admin/tasks?task=${encodeURIComponent(taskRef.id)}`,
          actorUid: currentAdmin?.uid,
          actorName,
          assignedByName: actorName,
          assignedByEmail: actor.email,
          workerNames: assignedWorkerNamesList,
          taskId: taskRef.id,
          projectId: form.projectId || undefined,
        });
        toast.success("Task created", { description: assignedWorkerNames ? `Assigned to ${assignedWorkerNames}` : form.title.trim() });
        void logActivity({ action: "created", entity: "task", entityId: taskRef.id, label: form.title.trim(), detail: projName || undefined });
      } else if (modalMode === "edit" && editId) {
        const existingTask = tasks.find((t) => t.id === editId);
        if (!isSuperAdmin && form.status === "completed" && existingTask?.status !== "completed") {
          toast.warning("Only Sherif can mark a task completed");
          setSaving(false);
          return;
        }
        const reassignAttribution = buildTaskReassignAttribution({
          actor,
          prevAssignedTo: existingTask?.assignedTo,
          nextAssignedTo: assignedTo,
          assignedWorkerName: assignedWorkerNames || "Unassigned",
          prevHistory: existingTask?.assignmentHistory,
          assignedAtValue: serverTimestamp(),
        });
        const cleanBrief = sanitizeBriefItems(form.briefItems);
        const updateData: Record<string, unknown> = {
          title: form.title.trim(),
          description: form.description.trim(),
          projectName: projName || "",
          department: form.department || "general",
          photo: form.photo.trim() || null,
          assignedTo,
          assignedWorkerName: assignedWorkerNames || "Unassigned",
          priority: form.priority,
          status: form.status,
          startDate: form.startDate ? new Date(form.startDate) : null,
          dueDate: form.dueDate ? new Date(form.dueDate) : null,
          briefItems: cleanBrief,
          ...(cleanBrief.length === 0 ? { subtasks: [] } : {}),
          ...(form.status === "pending-approval" && existingTask?.status !== "pending-approval"
            ? { sentToSherifReviewAt: serverTimestamp(), sentToSherifByName: actorName, returnedBySherif: false }
            : {}),
          ...reassignAttribution,
          updatedAt: serverTimestamp(),
        };
        if (form.projectId) {
          updateData.projectId = form.projectId;
          if (matchedProject?.accountId !== undefined) updateData.accountId = matchedProject.accountId;
          if (matchedProject?.clientName) updateData.accountName = matchedProject.clientName;
        } else {
          updateData.projectId = null;
        }
        await updateDoc(doc(db, "tasks", editId), updateData);

        const assigneesChanged = didAssigneesChange(existingTask?.assignedTo, assignedTo);
        const existingAssigner = existingTask ? resolveTaskAssigner(existingTask) : null;
        const effectiveAssignerName = assigneesChanged
          ? actorName
          : existingAssigner && !existingAssigner.isLegacy
            ? existingAssigner.label
            : actorName;
        const effectiveAssignerEmail = assigneesChanged
          ? actor.email
          : existingAssigner?.email || actor.email;
        const copy = formatTaskAssignAlertCopy({
          actorName,
          taskTitle: form.title.trim(),
          projectName: projName || null,
          customMessage: form.notificationMessage.trim() || null,
          action: assigneesChanged ? "reassigned" : "updated",
        });

        for (const workerId of form.assignedWorkerIds) {
          await addDoc(collection(db, "alerts"), {
            recipients: [workerId],
            title: copy.alertTitle,
            message: copy.alertMessage,
            type: assigneesChanged ? "task_assigned" : "task",
            taskId: editId,
            projectId: form.projectId || null,
            projectName: projName || null,
            assignedByName: effectiveAssignerName,
            assignedByEmail: effectiveAssignerEmail,
            assignedByRole: assigneesChanged ? actor.role : (existingAssigner?.role ?? actor.role),
            priority: form.priority || "medium",
            isRead: false,
            createdAt: serverTimestamp(),
            sentAt: serverTimestamp(),
            sentBy: actorName,
          });
        }

        if (form.assignedWorkerIds.length > 0) {
          void sendExpoPushToWorkers(db, {
            recipientUids: form.assignedWorkerIds,
            title: copy.pushTitle,
            body: copy.pushBody,
            taskId: editId,
            taskTitle: form.title,
          }).catch(() => {});
        }
        void notifyAdmins(db, {
          ...scopedTaskNotifyTarget(matchedProject?.accountManagerEmail ?? existingTask?.assignedByEmail),
          category: "task",
          eventType: assigneesChanged ? "task_assigned" : "task_updated",
          title: assigneesChanged
            ? `📋 Task Assigned by ${actorName}: ${form.title.trim()}`
            : `✏️ Task Updated by ${actorName}: ${form.title.trim()}`,
          body: assigneesChanged
            ? `${actorName} assigned "${form.title.trim()}" to ${assignedWorkerNames || "Unassigned"}.`
            : `${actorName} updated task "${form.title.trim()}" (assigned to ${assignedWorkerNames || "Unassigned"}).`,
          href: `/admin/tasks?task=${encodeURIComponent(editId)}`,
          actorUid: currentAdmin?.uid,
          actorName,
          assignedByName: effectiveAssignerName,
          assignedByEmail: effectiveAssignerEmail,
          taskId: editId,
          projectId: form.projectId || undefined,
        });
        toast.success("Task updated");
        void logActivity({ action: "updated", entity: "task", entityId: editId, label: form.title.trim() });
      }
      setModalMode(null);
    } catch (err) {
      console.error("Failed to save task:", err);
      toast.error("Failed to save task", { description: "Please try again." });
    } finally {
      setSaving(false);
    }
  };

  const deleteTask = async (id: string) => {
    const t = tasks.find((x) => x.id === id);
    const ok = await confirmDialog({
      title: `Delete ${t?.title ? `"${t.title}"` : "this task"}?`,
      message: "This action cannot be undone.",
      tone: "danger",
      confirmLabel: "Delete task",
    });
    if (!ok) return;
    try {
      await deleteDoc(doc(db, "tasks", id));
      if (detailTask?.id === id) setDetailTask(null);
      toast.success("Task deleted");
      void logActivity({ action: "deleted", entity: "task", entityId: id, label: t?.title || id });
    } catch {
      toast.error("Could not delete task");
    }
  };

  const approveTask = async (id: string) => {
    const task = tasks.find((t) => t.id === id);
    if (!task) return;
    if (!isSuperAdmin) {
      toast.warning("Only Sherif can approve and mark a task completed");
      return;
    }
    try {
      const approveProjName =
        (task.projectId ? projectById.get(task.projectId) : null) || task.projectName || null;
      await approveTaskBySherif(db, {
        task: task as unknown as TaskRow,
        workers: workers as unknown as ProjectWorker[],
        projectName: approveProjName,
        currentUser: getAuth().currentUser,
        callerRole: "super_admin",
      });
      toast.success("Task approved & completed by Sherif", { description: task.title });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to approve task");
    }
  };

  const rejectTask = async (id: string) => {
    const task = tasks.find((t) => t.id === id);
    if (!task) return;
    const reason = await promptDialog({
      title: isSuperAdmin
        ? `Edits by Sherif on "${task.title}"`
        : `Request edits on "${task.title}"`,
      message: isSuperAdmin
        ? "Task returns to AM Edit with Edits by Sherif and notifies both Worker & Account Manager."
        : "Enter file edit notes to log on this task.",
      placeholder: "Which file and what edits are needed?",
      multiline: true,
      confirmLabel: isSuperAdmin ? "Send Edits by Sherif" : "Send Edits",
    });
    if (reason === null) return;
    try {
      const rejectProjName =
        (task.projectId ? projectById.get(task.projectId) : null) || task.projectName || null;
      await returnTaskWithFileEdits(db, {
        task: task as unknown as TaskRow,
        workers: workers as unknown as ProjectWorker[],
        projectName: rejectProjName,
        currentUser: getAuth().currentUser,
        callerRole,
        newEdits: [
          {
            fileName: task.submissions?.[0]?.title || "General Deliverable",
            fileLink: task.submissions?.[0]?.link,
            notes: reason.trim() || "Needs revision",
          },
        ],
        targetStatus: "edit",
      });
      toast.warning(isSuperAdmin ? "Returned to AM Edit (Edits by Sherif)" : "Edits requested", {
        description: task.title,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to return task");
    }
  };

  const quickUpdateStatus = async (taskId: string, newStatus: string) => {
    const t = tasks.find((x) => x.id === taskId);
    if (!t || t.status === newStatus) return;

    if (newStatus === "completed") {
      if (!isSuperAdmin) {
        toast.warning("Only Sherif can mark a task completed");
        return;
      }
      await approveTask(taskId);
      return;
    }
    if (newStatus === "pending-approval") {
      const statusProjName =
        (t.projectId ? projectById.get(t.projectId) : null) || t.projectName || null;
      await sendTaskToSherifReview(db, {
        task: t as unknown as TaskRow,
        workers: workers as unknown as ProjectWorker[],
        projectName: statusProjName,
        currentUser: getAuth().currentUser,
        callerRole,
      });
      toast.success("Sent to Review by Sherif", { description: t.title });
      return;
    }
    await updateDoc(doc(db, "tasks", taskId), {
      status: newStatus,
      updatedAt: serverTimestamp(),
      ...(newStatus === "in-progress" && !t.startedAt ? { startedAt: serverTimestamp() } : {}),
    });
    const currentAdmin = getAuth().currentUser;
    const actor = resolveTaskActor(currentAdmin);
    const actorName = actor.name;
    const statusAssigner = resolveTaskAssigner(t);
    const statusLabel = STATUS_CONFIG[newStatus]?.label || newStatus.replace(/-/g, " ");
    const statusProjName =
      (t.projectId ? projectById.get(t.projectId) : null) || t.projectName || null;
    const statusCopy = formatTaskAssignAlertCopy({
      actorName,
      taskTitle: t.title,
      projectName: statusProjName,
      customMessage: `moved to ${statusLabel}`,
      action: "status",
    });
    const ids = assignedWorkerIds(t.assignedTo);
    if (ids.length > 0) {
      void sendExpoPushToWorkers(db, {
        recipientUids: ids,
        title: statusCopy.pushTitle,
        body: statusCopy.pushBody,
        taskId,
        taskTitle: t.title,
      }).catch(() => {});
    }
    const statusOwner =
      (t.projectId ? projects.find((p) => p.id === t.projectId)?.accountManagerEmail : null) ??
      t.assignedByEmail ??
      null;
    const cleanStatusOwner = (statusOwner || "").trim().toLowerCase();
    void notifyAdmins(db, {
      ...(cleanStatusOwner && cleanStatusOwner !== (actor.email || "").trim().toLowerCase()
        ? { targetRoles: ["super_admin", "ops_admin"] as ("super_admin" | "ops_admin")[], targetEmails: [cleanStatusOwner] }
        : { targetRoles: ["super_admin"] as ("super_admin" | "ops_admin")[] }),
      category: "task",
      eventType: "task_status_changed",
      taskStage: newStatus as StatusCategory,
      title: `🔄 Task Status · ${actorName}: ${t.title}`,
      body: `${actorName} moved "${t.title}" to ${statusLabel}.`,
      href: `/admin/tasks?task=${encodeURIComponent(taskId)}`,
      actorUid: currentAdmin?.uid,
      actorName,
      assignedByName: statusAssigner.isLegacy ? null : statusAssigner.label,
      assignedByEmail: statusAssigner.email,
      taskId,
      projectId: t.projectId,
    });
    toast.success(`Task moved to ${statusLabel}`, { description: t.title });
    void logActivity({ action: "updated", entity: "task", entityId: taskId, label: t.title, detail: `Moved to ${newStatus}` });
  };

  const quickAddTask = (prefill: { status: string }) => {
    setForm({
      title: "",
      description: "",
      projectId: "",
      projectName: "",
      department: "general",
      assignedWorkerIds: [],
      priority: "medium",
      status: !isSuperAdmin && prefill.status === "completed" ? "assigned" : prefill.status || "assigned",
      startDate: "",
      dueDate: "",
      photo: "",
      notificationMessage: "",
      briefItems: [],
    });
    setFormBriefTitle("");
    setFormBriefDesc("");
    setFormBriefLink("");
    setWorkerSearch("");
    setModalMode("create");
  };

  const unreadTaskIdSet = useMemo(() => {
    return new Set(chatNotifications.map((n) => n.taskId).filter(Boolean));
  }, [chatNotifications]);

  const formatTaskDate = (d: unknown) => {
    if (!d) return "No due date";
    if (typeof (d as { toDate?: () => Date }).toDate === "function") {
      return (d as { toDate: () => Date }).toDate().toLocaleDateString();
    }
    if (d instanceof Date) return d.toLocaleDateString();
    if (typeof d === "string") return new Date(d).toLocaleDateString();
    return "No due date";
  };

  // Analytics Computations
  const departmentVelocityData = useMemo(() => {
    const map = new Map<string, { dept: string; Completed: number; Active: number; Review: number; total: number }>();
    for (const t of tasks) {
      const dept = (t.department || "general").replace(/-/g, " ");
      if (!map.has(dept)) {
        map.set(dept, { dept, Completed: 0, Active: 0, Review: 0, total: 0 });
      }
      const entry = map.get(dept)!;
      entry.total += 1;
      if (t.status === "completed") entry.Completed += 1;
      else if (t.status === "pending-approval") entry.Review += 1;
      else entry.Active += 1;
    }
    return Array.from(map.values())
      .sort((a, b) => b.total - a.total)
      .slice(0, 7);
  }, [tasks]);

  const priorityBreakdownSlices = useMemo(() => {
    return [
      { key: "urgent", label: "Urgent", value: tasks.filter((t) => t.priority === "urgent").length, color: "#ef4444" },
      { key: "high", label: "High", value: tasks.filter((t) => t.priority === "high").length, color: "#f97316" },
      { key: "medium", label: "Medium", value: tasks.filter((t) => t.priority === "medium").length, color: "#3b82f6" },
      { key: "low", label: "Low", value: tasks.filter((t) => t.priority === "low").length, color: "#9ca3af" },
    ];
  }, [tasks]);

  const assignerOptions = useMemo(() => summarizeTaskAssigners(tasks), [tasks]);

  // Filtered Tasks
  const filteredTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tasks.filter((t) => {
      if (statusFilter !== "all" && t.status !== statusFilter) return false;
      if (departmentFilter !== "all" && (t.department || "general") !== departmentFilter) return false;
      if (priorityFilter !== "all" && t.priority !== priorityFilter) return false;
      if (assignedByFilter !== "all" && getTaskAssignerKey(t) !== assignedByFilter) return false;
      if (projectFilter !== "all") {
        if (projectFilter === "unlinked" && (t.projectId || t.projectName)) return false;
        if (projectFilter !== "unlinked" && t.projectId !== projectFilter) return false;
      }

      if (!q) return true;
      const titleMatch = (t.title || "").toLowerCase().includes(q);
      const descMatch = stripRichHtml(t.description || "").toLowerCase().includes(q);
      const projMatch = (t.projectName || "").toLowerCase().includes(q);
      const acctMatch = (t.accountName || "").toLowerCase().includes(q);
      const deptMatch = (t.department || "").toLowerCase().includes(q);
      const assigneeMatch = formatAssignees(t.assignedTo).toLowerCase().includes(q);
      const assignerMatch = getTaskAssignerLabel(t, "").toLowerCase().includes(q);

      return titleMatch || descMatch || projMatch || acctMatch || deptMatch || assigneeMatch || assignerMatch;
    });
  }, [tasks, statusFilter, departmentFilter, priorityFilter, projectFilter, assignedByFilter, searchQuery, workers]);

  const hasExtraFilters =
    departmentFilter !== "all" ||
    priorityFilter !== "all" ||
    projectFilter !== "all" ||
    assignedByFilter !== "all" ||
    Boolean(searchQuery);

  if (loading) {
    return (
      <div className="space-y-4 py-6">
        <div className="h-16 w-full rounded-2xl mft-skeleton" />
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          {[1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="h-24 rounded-2xl mft-skeleton" />
          ))}
        </div>
        <div className="h-64 w-full rounded-2xl mft-skeleton" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Slim Page Header */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h2 className="text-2xl font-bold tracking-tight text-zinc-950">
              Task Operations &amp; Directives
            </h2>
            {chatNotifications.length > 0 && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 bg-red-50 border border-red-200 rounded-full text-red-700 text-xs font-semibold">
                <span className="h-1.5 w-1.5 rounded-full bg-red-600" />
                {chatNotifications.length} unread {chatNotifications.length === 1 ? "message" : "messages"}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-zinc-500">
            Track assigned directives, review worker submissions, and manage cross-department execution.
          </p>
        </div>

        <div className="flex items-center gap-2.5 flex-wrap">
          <button
            type="button"
            onClick={() => setShowAnalytics((v) => !v)}
            className="brutal-btn-outline"
          >
            <svg className="h-3.5 w-3.5 text-zinc-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
            </svg>
            <span>{showAnalytics ? "Hide Analytics" : "Directive Insights"}</span>
          </button>

          {/* View Mode Toggle: List vs Board */}
          <div className="inline-flex items-center rounded-xl border border-zinc-200 bg-zinc-100/80 p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("list")}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer ${
                viewMode === "list"
                  ? "bg-white text-zinc-950 shadow-2xs"
                  : "text-zinc-500 hover:text-zinc-900"
              }`}
              title="Switch to List View"
            >
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h7" />
              </svg>
              <span>List</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode("board")}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer ${
                viewMode === "board"
                  ? "bg-white text-zinc-950 shadow-2xs"
                  : "text-zinc-500 hover:text-zinc-900"
              }`}
              title="Switch to Kanban Board View"
            >
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 17V7m0 10a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2h2a2 2 0 012 2m0 10a2 2 0 002 2h2a2 2 0 002-2M9 7a2 2 0 012-2h2a2 2 0 012 2m0 10V7m0 10a2 2 0 002 2h2a2 2 0 002-2V7a2 2 0 00-2-2h-2a2 2 0 00-2 2" />
              </svg>
              <span>Board</span>
            </button>
          </div>

          <button
            type="button"
            id="btn-create-task"
            onClick={openCreate}
            className="inline-flex items-center gap-2 rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-sm shadow-red-600/20 hover:bg-red-700 transition-all cursor-pointer"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.25}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
            </svg>
            <span>Create &amp; Assign Task</span>
          </button>
        </div>
      </div>

      {/* Slim Interactive 5-Stage Status Strip */}
      <div className="mft-compact-strip justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: "all" as const, label: "Active", value: tasks.filter((t) => t.status !== "completed").length, activeCls: "bg-zinc-900 text-white border-zinc-900" },
            { id: "assigned" as const, label: "Assigned", value: tasks.filter((t) => t.status === "assigned").length, activeCls: "bg-blue-600 text-white border-blue-600" },
            { id: "in-progress" as const, label: "In Progress", value: tasks.filter((t) => t.status === "in-progress").length, activeCls: "bg-sky-600 text-white border-sky-600" },
            { id: "edit" as const, label: "AM Edit", value: tasks.filter((t) => t.status === "edit").length, activeCls: "bg-violet-600 text-white border-violet-600" },
            { id: "pending-approval" as const, label: "Review by Sherif", value: tasks.filter((t) => t.status === "pending-approval").length, activeCls: "bg-amber-600 text-white border-amber-600" },
            { id: "completed" as const, label: "Archive", value: tasks.filter((t) => t.status === "completed").length, activeCls: "bg-emerald-600 text-white border-emerald-600" },
          ].map((s) => {
            const isSelected = statusFilter === s.id;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => setStatusFilter(s.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-semibold transition-all cursor-pointer ${
                  isSelected
                    ? s.activeCls
                    : "border-zinc-200/80 bg-zinc-50/80 text-zinc-700 hover:bg-zinc-100"
                }`}
              >
                <span>{s.label}</span>
                <span
                  className={`rounded-full px-1.5 py-[1px] font-code text-[10px] font-bold ${
                    isSelected ? "bg-white/20 text-white" : "bg-zinc-200/80 text-zinc-700"
                  }`}
                >
                  {s.value}
                </span>
              </button>
            );
          })}
        </div>
        <span className="font-code text-[11px] font-semibold text-zinc-400">
          {tasks.length} total
        </span>
      </div>

      {/* Collapsible Executive Analytics Row */}
      {showAnalytics && tasks.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 animate-fade-in">
          <ChartCard
            className="lg:col-span-7"
            title="Departmental Directive Velocity"
            subtitle="Task load and completion status across operational departments"
          >
            <BarCompare
              data={departmentVelocityData}
              xKey="dept"
              series={[
                { key: "Completed", label: "Completed", color: "#10b981" },
                { key: "Active", label: "Active", color: "#3b82f6" },
                { key: "Review", label: "Pending Review", color: "#f59e0b" },
              ]}
              height={200}
              description="Departmental velocity chart"
            />
          </ChartCard>

          <ChartCard
            className="lg:col-span-5"
            title="Directive Priority Distribution"
            subtitle="Breakdown by urgency level across all tasks"
          >
            <DonutBreakdown
              slices={priorityBreakdownSlices}
              centerLabel="Directives"
              centerValue={String(tasks.length)}
              size={165}
              description="Punctuality breakdown chart"
            />
          </ChartCard>
        </div>
      )}

      {/* Compact Search + Project + Filters Popover Bar */}
      {(() => {
        const secondaryFilterCount =
          (departmentFilter !== "all" ? 1 : 0) +
          (priorityFilter !== "all" ? 1 : 0) +
          (assignedByFilter !== "all" ? 1 : 0);
        return (
          <div className="ui-card relative p-3 flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
              <div className="relative flex-1 min-w-[200px] max-w-md">
                <svg className="w-4 h-4 text-zinc-400 absolute left-3 top-2 pointer-events-none" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search tasks, worker, project..."
                  aria-label="Search tasks"
                  className="w-full pl-9 pr-8 py-1.5 bg-zinc-50/70 border border-zinc-200 rounded-xl text-xs text-zinc-900 focus:outline-none focus:border-zinc-900 focus:bg-white transition-all"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    aria-label="Clear search"
                    className="absolute right-2.5 top-1.5 text-zinc-400 hover:text-zinc-900 text-sm font-bold cursor-pointer"
                  >
                    &times;
                  </button>
                )}
              </div>

              <select
                value={projectFilter}
                onChange={(e) => setProjectFilter(e.target.value)}
                aria-label="Filter by project"
                className="px-2.5 py-1.5 bg-zinc-50/70 border border-zinc-200 rounded-xl text-xs font-medium text-zinc-700 focus:outline-none focus:border-zinc-900 cursor-pointer"
              >
                <option value="all">All Projects</option>
                <option value="unlinked">Stand-alone (No Project)</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>

              <div className="relative">
                <button
                  type="button"
                  onClick={() => setFiltersOpen((v) => !v)}
                  aria-expanded={filtersOpen}
                  className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                    filtersOpen || secondaryFilterCount > 0
                      ? "border-zinc-900 bg-zinc-900 text-white"
                      : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
                  }`}
                >
                  <span>Filters</span>
                  {secondaryFilterCount > 0 && (
                    <span className="rounded-full bg-red-500 px-1.5 py-[1px] font-code text-[10px] font-bold text-white">
                      {secondaryFilterCount}
                    </span>
                  )}
                </button>

                {filtersOpen && (
                  <div className="absolute left-0 mt-2 w-72 rounded-2xl border border-zinc-200 bg-white p-3.5 shadow-xl z-40 space-y-2.5 animate-scale-in">
                    <div>
                      <label className="mb-1 block text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
                        Department
                      </label>
                      <select
                        value={departmentFilter}
                        onChange={(e) => setDepartmentFilter(e.target.value)}
                        aria-label="Filter by department"
                        className="w-full px-2.5 py-1.5 bg-zinc-50 border border-zinc-200 rounded-xl text-xs font-medium text-zinc-700 capitalize cursor-pointer"
                      >
                        <option value="all">All Departments</option>
                        {DEPARTMENTS.map((d) => (
                          <option key={d.value} value={d.value}>
                            {d.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
                        Priority
                      </label>
                      <select
                        value={priorityFilter}
                        onChange={(e) => setPriorityFilter(e.target.value)}
                        aria-label="Filter by priority"
                        className="w-full px-2.5 py-1.5 bg-zinc-50 border border-zinc-200 rounded-xl text-xs font-medium text-zinc-700 cursor-pointer"
                      >
                        <option value="all">All Priorities</option>
                        <option value="urgent">🔴 Urgent</option>
                        <option value="high">🟠 High</option>
                        <option value="medium">🔵 Medium</option>
                        <option value="low">⚪ Low</option>
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
                        Assigned By
                      </label>
                      <select
                        value={assignedByFilter}
                        onChange={(e) => setAssignedByFilter(e.target.value)}
                        aria-label="Filter by assigner"
                        className="w-full px-2.5 py-1.5 bg-zinc-50 border border-zinc-200 rounded-xl text-xs font-medium text-zinc-700 cursor-pointer"
                      >
                        <option value="all">Assigned By: Anyone</option>
                        {assignerOptions.map((a) => (
                          <option key={a.key} value={a.key}>
                            By {a.name} ({a.count})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex items-center justify-between pt-1 border-t border-zinc-100">
                      <button
                        type="button"
                        onClick={() => {
                          setDepartmentFilter("all");
                          setPriorityFilter("all");
                          setAssignedByFilter("all");
                        }}
                        className="text-xs font-semibold text-red-600 hover:underline cursor-pointer"
                      >
                        Clear
                      </button>
                      <button
                        type="button"
                        onClick={() => setFiltersOpen(false)}
                        className="rounded-lg bg-zinc-900 px-3 py-1 text-xs font-semibold text-white cursor-pointer"
                      >
                        Done
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {hasExtraFilters && (
                <button
                  type="button"
                  onClick={() => {
                    setDepartmentFilter("all");
                    setPriorityFilter("all");
                    setProjectFilter("all");
                    setAssignedByFilter("all");
                    setSearchQuery("");
                  }}
                  className="text-xs font-semibold text-red-600 hover:underline cursor-pointer px-1.5"
                >
                  Reset
                </button>
              )}
            </div>

            <div className="font-code text-xs text-zinc-500 font-semibold">
              {filteredTasks.length} of {tasks.length}
            </div>
          </div>
        );
      })()}

      {/* Task Content: Board vs List */}
      {viewMode === "board" ? (
        <div className="space-y-4">
          {statusFilter !== "all" && (
            <div className="flex items-center justify-between p-3.5 bg-amber-50/70 border border-amber-200 rounded-xl text-xs">
              <span className="text-amber-900 font-semibold">
                Board is currently filtered to status: <span className="uppercase underline">{statusFilter.replace(/-/g, " ")}</span>
              </span>
              <button
                type="button"
                onClick={() => setStatusFilter("all")}
                className="px-3 py-1 bg-amber-200/80 hover:bg-amber-300 text-amber-950 font-semibold rounded-lg cursor-pointer transition-colors"
              >
                Show All Columns
              </button>
            </div>
          )}

          <ProjectBoardView
            tasks={filteredTasks as unknown as TaskRow[]}
            workers={workers as unknown as ProjectWorker[]}
            unreadTaskIdSet={unreadTaskIdSet}
            callerRole={callerRole}
            onSelectTask={(task) => setDetailTask(task as unknown as Task)}
            onOpenEditTask={(task) => openEdit(task as unknown as Task)}
            onDeleteTask={(taskId) => deleteTask(taskId)}
            onApproveTask={(task) => approveTask(task.id)}
            onRejectTask={(task) => rejectTask(task.id)}
            onQuickUpdateStatus={(taskId, newStatus) => quickUpdateStatus(taskId, newStatus)}
            onQuickAddTask={(prefill) => quickAddTask(prefill)}
          />
        </div>
      ) : filteredTasks.length === 0 ? (
        <div className="ui-card text-center py-16 p-6">
          <p className="text-base font-bold text-zinc-900">No tasks match your criteria</p>
          <p className="text-xs mt-1 text-zinc-500">
            {tasks.length === 0
              ? "Create and assign your first task using '+ Create & Assign Task'"
              : "Try clearing your search or filter tabs to view all directives"}
          </p>
          {tasks.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setStatusFilter("all");
                setDepartmentFilter("all");
                setPriorityFilter("all");
                setProjectFilter("all");
                setAssignedByFilter("all");
                setSearchQuery("");
              }}
              className="mt-4 brutal-btn"
            >
              Reset All Filters
            </button>
          )}
        </div>
      ) : (() => {
        const splitArchive = statusFilter === "all";
        const mainTasks = splitArchive
          ? filteredTasks.filter((t) => t.status !== "completed")
          : filteredTasks;
        const archivedTasks = splitArchive
          ? filteredTasks.filter((t) => t.status === "completed")
          : [];

        const renderDirectiveCard = (task: Task) => {
          const projLabel =
            task.projectName || (task.projectId ? projectById.get(task.projectId) || task.projectId : "");
          const unreadForTask = chatNotifications.filter((n) => n.taskId === task.id).length;
          const briefCount = getTaskBriefItems(task).length;
          const subCount = sanitizeSubmissions(task.submissions).length;
          const sherifEditsCount = getUnresolvedSherifEdits(task).length;

          return (
            <div
              key={task.id}
              className="ui-card ui-card-hover p-4 transition-all"
            >
              <div className="flex flex-col sm:flex-row justify-between gap-2.5 mb-2.5">
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {projLabel && (
                      <span className="text-[11px] font-semibold text-red-700 bg-red-50 border border-red-200/80 px-2 py-0.5 rounded-lg">
                        📁 {projLabel}
                      </span>
                    )}
                    {(task.priority === "urgent" || task.priority === "high") && (
                      <span
                        className={`text-[10px] font-semibold uppercase tracking-wider px-2 py-0.5 rounded-full border ${
                          task.priority === "urgent"
                            ? "bg-red-50 text-red-700 border-red-200"
                            : "bg-orange-50 text-orange-700 border-orange-200"
                        }`}
                      >
                        {task.priority}
                      </span>
                    )}
                    {hasPendingSherifEdits(task) && (
                      <span className="text-[11px] font-bold text-red-700 bg-red-50 border border-red-300 px-2 py-0.5 rounded-lg">
                        ✏️ Edits by Sherif{sherifEditsCount > 0 ? ` (${sherifEditsCount})` : ""}
                      </span>
                    )}
                    {(briefCount > 0 || subCount > 0 || task.photo) && (
                      <span className="font-code text-[10.5px] text-zinc-500">
                        {[
                          briefCount > 0 ? `🧭 ${briefCount}` : "",
                          subCount > 0 ? `📦 ${subCount}` : "",
                          task.photo ? "📷 1" : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    )}
                  </div>

                  <h3 className="text-sm font-bold text-zinc-950 pt-0.5">{task.title}</h3>
                  <p className="text-[11px] text-zinc-500 capitalize">
                    {[
                      task.department || "general",
                      task.accountName ? `Account: ${task.accountName}` : "",
                      `To: ${formatAssignees(task.assignedTo)}`,
                      `By: ${getTaskAssignerLabel(task)}`,
                      task.dueDate ? `Due: ${formatTaskDate(task.dueDate)}` : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>

                <span
                  className={`inline-flex items-center gap-1.5 self-start px-2.5 py-0.5 rounded-full text-[10.5px] font-semibold uppercase border shrink-0 ${
                    STATUS_COLORS[task.status] || STATUS_COLORS.assigned
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      task.status === "completed"
                        ? "bg-emerald-500"
                        : task.status === "pending-approval"
                        ? "bg-amber-500"
                        : task.status === "edit"
                        ? "bg-violet-500"
                        : "bg-blue-500"
                    }`}
                  />
                  {STATUS_CONFIG[task.status]?.label || task.status.replace(/-/g, " ")}
                </span>
              </div>

              {task.description && (
                <div className="text-xs text-zinc-600 leading-relaxed mb-3 line-clamp-2">
                  <LinkifiedText text={task.description} />
                </div>
              )}

              {/* Compact Action Toolbar */}
              <div className="flex flex-wrap items-center gap-2 pt-2.5 border-t border-zinc-100">
                <button
                  type="button"
                  onClick={() => openEdit(task)}
                  className="brutal-btn py-1.5 px-3 text-xs"
                >
                  <span>Edit</span>
                </button>

                <button
                  type="button"
                  onClick={() => setDetailTask(task)}
                  className="relative brutal-btn-outline py-1.5 px-3 text-xs"
                >
                  <span>Details &amp; Chat</span>
                  {unreadForTask > 0 && (
                    <span className="ml-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-600 font-code text-[10px] font-bold text-white px-1">
                      {unreadForTask}
                    </span>
                  )}
                </button>

                {task.status === "edit" && (
                  <button
                    type="button"
                    onClick={() => void quickUpdateStatus(task.id, "pending-approval")}
                    className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold rounded-xl transition-colors cursor-pointer"
                  >
                    Send to Review by Sherif →
                  </button>
                )}

                {task.status === "pending-approval" && isSuperAdmin && (
                  <>
                    <button
                      type="button"
                      onClick={() => void approveTask(task.id)}
                      className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold rounded-xl transition-colors cursor-pointer"
                    >
                      ✓ Accept &amp; Complete
                    </button>
                    <button
                      type="button"
                      onClick={() => setDetailTask(task)}
                      className="px-3 py-1.5 border border-red-200 bg-red-50 text-red-700 hover:bg-red-600 hover:text-white text-xs font-semibold rounded-xl transition-colors cursor-pointer"
                    >
                      ✏️ Return (Edits by Sherif)
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => void deleteTask(task.id)}
                  className="ml-auto px-2.5 py-1 text-zinc-400 hover:text-red-600 hover:bg-red-50 text-xs font-semibold rounded-lg transition-colors cursor-pointer"
                >
                  Delete
                </button>
              </div>
            </div>
          );
        };

        return (
          <div className="space-y-4">
            {mainTasks.length === 0 && archivedTasks.length > 0 ? (
              <div className="ui-card p-8 text-center">
                <p className="text-sm font-bold text-zinc-900">All active directives are clear</p>
                <p className="mt-1 text-xs text-zinc-500">
                  {archivedTasks.length} completed task{archivedTasks.length === 1 ? "" : "s"} stored cleanly in Completed Archive below.
                </p>
                <button
                  type="button"
                  onClick={() => setArchiveExpanded(true)}
                  className="mt-3 rounded-xl border border-zinc-200 bg-white px-3.5 py-1.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 cursor-pointer"
                >
                  Show Completed Archive ({archivedTasks.length})
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                {mainTasks.map(renderDirectiveCard)}
              </div>
            )}

            {/* Collapsible Completed Archive (collapsed by default in Active view) */}
            {splitArchive && archivedTasks.length > 0 && (
              <section className="mft-archive-bar p-3">
                <button
                  type="button"
                  onClick={() => setArchiveExpanded((v) => !v)}
                  aria-expanded={archiveExpanded}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 text-left text-xs font-bold text-zinc-600 hover:text-zinc-950"
                >
                  <span className="inline-flex items-center gap-2">
                    <span className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-zinc-200/80 text-[10px]">
                      {archiveExpanded ? "▾" : "▸"}
                    </span>
                    <span>✓ Completed Archive ({archivedTasks.length})</span>
                  </span>
                  <span className="font-normal text-[11px] text-zinc-400">
                    {archiveExpanded ? "Hide completed" : "Expand completed"}
                  </span>
                </button>
                {archiveExpanded && (
                  <div className="mt-3 divide-y divide-zinc-200/70 rounded-xl border border-zinc-200/80 bg-white">
                    {archivedTasks.map((t) => {
                      const projLabel =
                        t.projectName || (t.projectId ? projectById.get(t.projectId) || t.projectId : "");
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => setDetailTask(t)}
                          className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs transition-colors hover:bg-zinc-50"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="text-emerald-600 font-bold">✓</span>
                            <span className="truncate font-semibold text-zinc-700 line-through decoration-zinc-300">
                              {t.title}
                            </span>
                            {projLabel && (
                              <span className="rounded-md bg-zinc-100 px-2 py-0.5 text-[10px] font-medium text-zinc-500">
                                {projLabel}
                              </span>
                            )}
                          </div>
                          <span className="shrink-0 font-code text-[10.5px] text-zinc-400">
                            {formatAssignees(t.assignedTo)} · {formatTaskDate(t.approvedAt || t.dueDate || t.createdAt)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            )}
          </div>
        );
      })()}

      {/* Task Details Modal */}
      {detailTask && (
        <ModalPortal onClose={() => setDetailTask(null)}>
          <div
            className="fixed inset-0 z-[120] bg-zinc-950/55 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto animate-fade-in"
            onClick={() => setDetailTask(null)}
          >
            <div
              className="ui-card rounded-2xl w-full max-w-3xl max-h-[92vh] overflow-y-auto p-6 space-y-4 text-xs text-zinc-800 shadow-2xl animate-scale-in"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Header */}
              <div className="flex items-center justify-between pb-3.5 border-b border-zinc-100">
                <div>
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-red-600">
                    Directive Inspector
                  </p>
                  <h3 className="text-base font-bold text-zinc-950 mt-0.5">
                    Task Directives &amp; Chat
                  </h3>
                  <p className="font-code text-[11px] text-zinc-400">ID: {detailTask.id}</p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const t = detailTask;
                      setDetailTask(null);
                      openEdit(t);
                    }}
                    className="brutal-btn py-1.5 px-3"
                  >
                    ✏️ Edit Task
                  </button>
                  <button
                    type="button"
                    onClick={() => setDetailTask(null)}
                    aria-label="Close modal"
                    className="w-7 h-7 rounded-lg bg-zinc-100 hover:bg-zinc-900 hover:text-white flex items-center justify-center text-sm font-bold cursor-pointer transition-colors"
                  >
                    &times;
                  </button>
                </div>
              </div>

              {/* Structured details */}
              <div className="space-y-2.5 text-xs">
                <div>
                  <span className="text-zinc-400 font-semibold uppercase text-[10px] tracking-wider block">Title</span>
                  <strong className="text-zinc-950 text-sm">{detailTask.title}</strong>
                </div>
                <div>
                  <span className="text-zinc-400 font-semibold uppercase text-[10px] tracking-wider block mb-1">Description</span>
                  <div className="text-zinc-700 bg-zinc-50/80 p-3 border border-zinc-200/80 rounded-xl whitespace-pre-wrap leading-relaxed">
                    <LinkifiedText text={detailTask.description} />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2.5 pt-1">
                  <div className="p-2.5 rounded-xl bg-zinc-50/70 border border-zinc-100">
                    <span className="text-zinc-400 font-semibold uppercase text-[10px]">Project</span>
                    <strong className="text-zinc-900 block mt-0.5">
                      {detailTask.projectName ||
                        (detailTask.projectId ? projectById.get(detailTask.projectId) || detailTask.projectId : "Stand-alone")}
                    </strong>
                  </div>
                  <div className="p-2.5 rounded-xl bg-zinc-50/70 border border-zinc-100">
                    <span className="text-zinc-400 font-semibold uppercase text-[10px]">Department</span>
                    <strong className="text-zinc-900 capitalize block mt-0.5">{detailTask.department || "general"}</strong>
                  </div>
                  <div className="p-2.5 rounded-xl bg-zinc-50/70 border border-zinc-100">
                    <span className="text-zinc-400 font-semibold uppercase text-[10px]">Priority</span>
                    <span className={`font-semibold block uppercase mt-0.5 ${PRIORITY_COLORS[detailTask.priority] || ""}`}>
                      {detailTask.priority}
                    </span>
                  </div>
                  <div className="p-2.5 rounded-xl bg-zinc-50/70 border border-zinc-100">
                    <span className="text-zinc-400 font-semibold uppercase text-[10px]">Status</span>
                    <span className="font-semibold text-zinc-900 uppercase block mt-0.5">
                      {STATUS_CONFIG[detailTask.status]?.label || detailTask.status.replace(/-/g, " ")}
                    </span>
                  </div>
                  <div className="col-span-2 p-2.5 rounded-xl bg-zinc-50/70 border border-zinc-100">
                    <span className="text-zinc-400 font-semibold uppercase text-[10px]">Assigned To</span>
                    <strong className="text-zinc-950 block mt-0.5">
                      {formatAssignees(detailTask.assignedTo)}
                    </strong>
                  </div>
                  <div className="p-2.5 rounded-xl bg-sky-50/60 border border-sky-100">
                    <span className="text-sky-700 font-semibold uppercase text-[10px]">Assigned By</span>
                    <strong className="text-sky-950 block mt-0.5">{getTaskAssignerLabel(detailTask)}</strong>
                    {hasDistinctCreator(detailTask) && (
                      <span className="text-[10px] text-zinc-500 block mt-0.5">
                        Created by {getTaskCreatorLabel(detailTask)}
                      </span>
                    )}
                  </div>
                  <div className="p-2.5 rounded-xl bg-zinc-50/70 border border-zinc-100">
                    <span className="text-zinc-400 font-semibold uppercase text-[10px]">Workspace Account</span>
                    <strong className="text-zinc-900 block mt-0.5">
                      {detailTask.accountName || "—"}
                    </strong>
                  </div>
                  <div className="p-2.5 rounded-xl bg-zinc-50/70 border border-zinc-100">
                    <span className="text-zinc-400 font-semibold uppercase text-[10px]">Start Date</span>
                    <strong className="font-code text-zinc-900 block mt-0.5">
                      {detailTask.startDate ? formatTaskDate(detailTask.startDate) : "—"}
                    </strong>
                  </div>
                  <div className="p-2.5 rounded-xl bg-zinc-50/70 border border-zinc-100">
                    <span className="text-zinc-400 font-semibold uppercase text-[10px]">Deadline</span>
                    <strong className="font-code text-zinc-900 block mt-0.5">{formatTaskDate(detailTask.dueDate)}</strong>
                  </div>
                </div>

                {detailTask.photo && (
                  <div className="pt-2">
                    <span className="text-zinc-500 font-semibold uppercase text-[10px] block mb-1.5">Attached Proof</span>
                    <a href={detailTask.photo} target="_blank" rel="noreferrer" className="block group">
                      <img
                        src={detailTask.photo}
                        alt="Task proof"
                        className="max-h-48 rounded-xl border border-zinc-200 object-cover group-hover:opacity-90"
                      />
                      <span className="text-xs text-red-600 hover:underline font-semibold mt-1 inline-block">
                        View full size ↗
                      </span>
                    </a>
                  </div>
                )}
                {detailTask.rejectionReason && (
                  <p className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700">
                    <span className="font-semibold">Last rejection reason:</span> {detailTask.rejectionReason}
                  </p>
                )}
              </div>

              {/* 5-Stage Visual Pipeline + Role-Aware Actions & Edits by Sherif Composer */}
              <TaskStageActionBanner
                task={detailTask as unknown as TaskRow}
                role={callerRole}
                busy={workflowBusy}
                onSendToSherif={async () => {
                  setWorkflowBusy(true);
                  try {
                    await sendTaskToSherifReview(db, {
                      task: detailTask as unknown as TaskRow,
                      workers: workers as unknown as ProjectWorker[],
                      projectName:
                        (detailTask.projectId ? projectById.get(detailTask.projectId) : null) ||
                        detailTask.projectName ||
                        null,
                      currentUser: getAuth().currentUser,
                      callerRole,
                    });
                    toast.success("Sent to Review by Sherif");
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : "Failed to send to Sherif");
                  } finally {
                    setWorkflowBusy(false);
                  }
                }}
                onReturnToInProgress={async () => {
                  await quickUpdateStatus(detailTask.id, "in-progress");
                }}
                onApproveComplete={async () => {
                  setWorkflowBusy(true);
                  try {
                    await approveTask(detailTask.id);
                  } finally {
                    setWorkflowBusy(false);
                  }
                }}
                onSubmitSherifEdits={async (draftEdits) => {
                  setWorkflowBusy(true);
                  try {
                    await returnTaskWithFileEdits(db, {
                      task: detailTask as unknown as TaskRow,
                      workers: workers as unknown as ProjectWorker[],
                      projectName:
                        (detailTask.projectId ? projectById.get(detailTask.projectId) : null) ||
                        detailTask.projectName ||
                        null,
                      currentUser: getAuth().currentUser,
                      callerRole,
                      newEdits: draftEdits,
                      targetStatus: "edit",
                    });
                    toast.warning("Returned to AM Edit with Edits by Sherif");
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : "Failed to send edits");
                  } finally {
                    setWorkflowBusy(false);
                  }
                }}
              />

              {/* Brief & Strategy (Replaces Subtasks) */}
              <TaskBriefStrategySection
                task={detailTask as unknown as TaskRow}
                onSaveBriefItems={async (nextBrief, clearLegacy) => {
                  await updateDoc(doc(db, "tasks", detailTask.id), {
                    briefItems: sanitizeBriefItems(nextBrief),
                    ...(clearLegacy ? { subtasks: [] } : {}),
                    updatedAt: serverTimestamp(),
                  });
                }}
              />

              {/* Task Submissions */}
              <TaskSubmissionsSection
                task={detailTask as unknown as TaskRow}
                onSaveSubmissions={async (nextSubmissions) => {
                  await updateDoc(doc(db, "tasks", detailTask.id), {
                    submissions: sanitizeSubmissions(nextSubmissions),
                    updatedAt: serverTimestamp(),
                  });
                }}
                onQuickAddEditForFile={(sub) => setEditTargetSubmission(sub)}
              />

              {/* File-Specific Edits ("Edits by Sherif" & AM Edits) */}
              <TaskEditsSection
                task={detailTask as unknown as TaskRow}
                role={callerRole}
                preselectedSubmission={editTargetSubmission}
                onClearPreselected={() => setEditTargetSubmission(null)}
                onSaveEdits={async (nextEdits) => {
                  await updateDoc(doc(db, "tasks", detailTask.id), {
                    edits: sanitizeTaskEdits(nextEdits),
                    updatedAt: serverTimestamp(),
                  });
                }}
                onAddFileEditWithNotify={async (draftEdit) => {
                  await returnTaskWithFileEdits(db, {
                    task: detailTask as unknown as TaskRow,
                    workers: workers as unknown as ProjectWorker[],
                    projectName:
                      (detailTask.projectId ? projectById.get(detailTask.projectId) : null) ||
                      detailTask.projectName ||
                      null,
                    currentUser: getAuth().currentUser,
                    callerRole,
                    newEdits: [draftEdit],
                    targetStatus: detailTask.status === "in-progress" ? "in-progress" : "edit",
                  });
                }}
              />

              {/* Task Chat */}
              <div className="pt-3 border-t border-zinc-100">
                <h4 className="text-xs font-bold text-zinc-950 mb-2 flex items-center gap-1.5">
                  <span>💬</span> Realtime Task Channel
                </h4>
                <div className="flex flex-col gap-2 max-h-48 overflow-y-auto mb-3 p-3 bg-zinc-50/70 rounded-xl border border-zinc-200/80">
                  {chatMessages.length === 0 && (
                    <p className="text-xs text-zinc-400 py-2 text-center">No messages yet in this task.</p>
                  )}
                  {chatMessages.map((m) => {
                    const isAdmin = m.senderRole === "admin";
                    const ts = m.createdAt?.toDate
                      ? m.createdAt.toDate().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                      : "—";
                    return (
                      <div key={m.id} className={`flex flex-col gap-0.5 ${isAdmin ? "items-end" : "items-start"}`}>
                        <div
                          className={`max-w-[85%] rounded-2xl px-3.5 py-2 text-xs leading-snug ${
                            isAdmin
                              ? "bg-red-600 text-white rounded-br-xs"
                              : "bg-white border border-zinc-200 text-zinc-900 rounded-bl-xs"
                          }`}
                        >
                          {m.text}
                        </div>
                        <p className="text-[10px] text-zinc-400">
                          {isAdmin ? "You (Admin)" : m.senderName} · {ts}
                        </p>
                      </div>
                    );
                  })}
                  <div ref={chatBottomRef} />
                </div>
                <form onSubmit={(e) => void handleSendChat(e)} className="flex gap-2">
                  <input
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    placeholder="Type message to worker..."
                    disabled={chatBusy}
                    className="flex-1 px-3 py-2 bg-zinc-50 border border-zinc-200 rounded-xl text-xs text-zinc-900 focus:outline-none focus:border-zinc-900 focus:bg-white"
                  />
                  <button
                    type="submit"
                    disabled={chatBusy || !chatInput.trim()}
                    className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-semibold rounded-xl disabled:opacity-40 cursor-pointer"
                  >
                    Send
                  </button>
                </form>
              </div>

              {/* Bottom Modal Actions */}
              <div className="flex gap-2.5 pt-3 border-t border-zinc-100">
                <button
                  type="button"
                  onClick={() => setDetailTask(null)}
                  className="flex-1 brutal-btn-outline py-2.5"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const t = detailTask;
                    setDetailTask(null);
                    openEdit(t);
                  }}
                  className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold cursor-pointer"
                >
                  ✏️ Edit Directive
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Create / Edit Task Modal */}
      {modalMode && (
        <ModalPortal onClose={() => setModalMode(null)}>
          <div
            className="fixed inset-0 z-[120] bg-zinc-950/55 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto animate-fade-in"
            onClick={() => setModalMode(null)}
          >
            <div
              className="ui-card rounded-2xl w-full max-w-xl max-h-[90vh] overflow-y-auto p-6 md:p-7 shadow-2xl text-zinc-950 animate-scale-in"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between mb-5 pb-3.5 border-b border-zinc-100">
                <div>
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-red-600">
                    Studio Directive Configuration
                  </p>
                  <h3 className="text-lg font-bold text-zinc-950 mt-0.5">
                    {modalMode === "create" ? "Create & Assign Task" : "Edit Task & Directives"}
                  </h3>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    {modalMode === "create"
                      ? "Dispatch a new task to worker(s) with project linking and deadlines"
                      : `Editing Task ID: ${editId}`}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setModalMode(null)}
                  aria-label="Close modal"
                  className="w-7 h-7 rounded-lg bg-zinc-100 hover:bg-zinc-900 hover:text-white flex items-center justify-center text-sm font-bold cursor-pointer transition-colors"
                >
                  &times;
                </button>
              </div>

              <form onSubmit={handleSubmit} className="space-y-4 text-xs">
                <div>
                  <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                    Task Title *
                  </label>
                  <input
                    required
                    value={form.title}
                    onChange={(e) => setForm({ ...form, title: e.target.value })}
                    placeholder="e.g. Design Instagram Campaign Post"
                    className="brutal-input text-xs"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                    Description &amp; Guidelines (Headlines, Paragraphs &amp; Colors) *
                  </label>
                  <RichDescriptionEditor
                    value={form.description}
                    onChange={(val) => setForm({ ...form, description: val })}
                    placeholder="Provide detailed instructions, deliverables, requirements..."
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                      Link to Project (Optional)
                    </label>
                    <select
                      value={form.projectId}
                      onChange={(e) => {
                        const id = e.target.value;
                        setForm({
                          ...form,
                          projectId: id,
                          projectName: id ? projectById.get(id) || "" : form.projectName,
                        });
                      }}
                      className="w-full px-3 py-2 bg-white border border-zinc-200 rounded-xl text-xs font-medium text-zinc-900 focus:outline-none focus:border-zinc-900"
                    >
                      <option value="">No Project (Stand-alone Directive)</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                      Department
                    </label>
                    <select
                      value={form.department}
                      onChange={(e) => setForm({ ...form, department: e.target.value })}
                      className="w-full px-3 py-2 bg-white border border-zinc-200 rounded-xl text-xs font-medium text-zinc-900 focus:outline-none focus:border-zinc-900"
                    >
                      {DEPARTMENTS.map((d) => (
                        <option key={d.value} value={d.value}>
                          {d.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] font-semibold text-zinc-700">
                      Assigned Workers ({form.assignedWorkerIds.length} Selected)
                    </label>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={selectAllApprovedWorkers}
                        className="text-[11px] text-red-600 hover:underline font-semibold cursor-pointer"
                      >
                        Select All
                      </button>
                      <span className="text-zinc-300">|</span>
                      <button
                        type="button"
                        onClick={clearAllAssignees}
                        className="text-[11px] text-zinc-500 hover:underline font-semibold cursor-pointer"
                      >
                        Clear
                      </button>
                    </div>
                  </div>

                  <div className="border border-zinc-200 rounded-xl p-3 bg-zinc-50/70 space-y-2">
                    <input
                      type="search"
                      value={workerSearch}
                      onChange={(e) => setWorkerSearch(e.target.value)}
                      placeholder="Search worker by name or role..."
                      className="w-full px-3 py-1.5 bg-white border border-zinc-200 rounded-lg text-xs text-zinc-900 focus:outline-none focus:border-zinc-900"
                    />

                    <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1">
                      {filteredModalWorkers.length === 0 ? (
                        <p className="text-zinc-500 text-xs py-2 text-center">No approved workers found.</p>
                      ) : (
                        filteredModalWorkers.map((w) => {
                          const isAssigned = form.assignedWorkerIds.includes(w.id);
                          return (
                            <label
                              key={w.id}
                              className={`flex items-center justify-between gap-2 p-2 rounded-lg border transition-colors cursor-pointer ${
                                isAssigned
                                  ? "bg-red-50 border-red-300 text-red-950 font-semibold"
                                  : "bg-white border-zinc-200 text-zinc-900 hover:bg-zinc-50"
                              }`}
                            >
                              <div className="flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={isAssigned}
                                  onChange={() => toggleAssignee(w.id)}
                                  className="rounded accent-red-600"
                                />
                                <span className="text-xs">
                                  {w.firstName} {w.lastName}
                                </span>
                              </div>
                              <div className="flex items-center gap-1.5 text-[10px]">
                                <span className="px-2 py-0.5 bg-zinc-100 border border-zinc-200 rounded-md font-medium">
                                  {formatRole(w.role)}
                                </span>
                              </div>
                            </label>
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {modalMode === "edit" ? (
                    <div>
                      <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                        Status
                      </label>
                      <select
                        value={form.status}
                        onChange={(e) => setForm({ ...form, status: e.target.value })}
                        className="w-full px-3 py-2 bg-white border border-zinc-200 rounded-xl text-xs font-medium text-zinc-900"
                      >
                        {allowedStatuses.map((st) => (
                          <option key={st} value={st}>
                            {STATUS_CONFIG[st]?.label || st}
                          </option>
                        ))}
                        {!isSuperAdmin && form.status === "completed" && (
                          <option value="completed" disabled>
                            COMPLETED (SHERIF ONLY)
                          </option>
                        )}
                      </select>
                    </div>
                  ) : (
                    <div>
                      <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                        Initial Status
                      </label>
                      <input
                        disabled
                        value="Assigned"
                        className="w-full px-3 py-2 bg-zinc-100 border border-zinc-200 rounded-xl text-xs font-medium text-zinc-500"
                      />
                    </div>
                  )}

                  <div>
                    <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                      Priority
                    </label>
                    <select
                      value={form.priority}
                      onChange={(e) => setForm({ ...form, priority: e.target.value })}
                      className="w-full px-3 py-2 bg-white border border-zinc-200 rounded-xl text-xs font-medium text-zinc-900"
                    >
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                      <option value="urgent">Urgent / Critical</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                      Start Date
                    </label>
                    <input
                      type="date"
                      value={form.startDate}
                      onChange={(e) => setForm({ ...form, startDate: e.target.value })}
                      className="w-full px-3 py-2 bg-white border border-zinc-200 rounded-xl text-xs font-code text-zinc-900"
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
                            setForm({ ...form, startDate: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` });
                          }}
                          className="px-2 py-0.5 rounded-md bg-zinc-100 hover:bg-zinc-200 text-[10px] font-semibold text-zinc-700 cursor-pointer"
                        >
                          {p.label}
                        </button>
                      ))}
                      {form.startDate && (
                        <button
                          type="button"
                          onClick={() => setForm({ ...form, startDate: "" })}
                          className="px-2 py-0.5 rounded-md text-[10px] font-semibold text-zinc-400 hover:text-red-600 cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                      Deadline (Due Date)
                    </label>
                    <input
                      type="date"
                      value={form.dueDate}
                      onChange={(e) => setForm({ ...form, dueDate: e.target.value })}
                      className="w-full px-3 py-2 bg-white border border-zinc-200 rounded-xl text-xs font-code text-zinc-900"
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
                            setForm({ ...form, dueDate: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` });
                          }}
                          className="px-2 py-0.5 rounded-md bg-zinc-100 hover:bg-zinc-200 text-[10px] font-semibold text-zinc-700 cursor-pointer"
                        >
                          {p.label}
                        </button>
                      ))}
                      {form.dueDate && (
                        <button
                          type="button"
                          onClick={() => setForm({ ...form, dueDate: "" })}
                          className="px-2 py-0.5 rounded-md text-[10px] font-semibold text-zinc-400 hover:text-red-600 cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {form.startDate && form.dueDate && form.startDate > form.dueDate && (
                  <p className="text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                    ⚠️ Start date ({form.startDate}) is after the deadline ({form.dueDate}).
                  </p>
                )}

                <div>
                  <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                    Photo / Attachment Proof URL (Optional)
                  </label>
                  <input
                    value={form.photo}
                    onChange={(e) => setForm({ ...form, photo: e.target.value })}
                    placeholder="https://firebasestorage.googleapis.com/..."
                    className="brutal-input text-xs"
                  />
                </div>

                {/* Brief & Strategy Builder (Replaces Subtasks) */}
                <div className="border border-zinc-200 rounded-xl p-3.5 bg-zinc-50/70 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <label className="block text-[11px] font-semibold text-zinc-800">
                      🧭 Brief &amp; Strategy ({form.briefItems.length})
                    </label>
                    <span className="text-[10px] text-zinc-400">
                      Title, link &amp; description
                    </span>
                  </div>

                  <div className="space-y-1.5 max-h-36 overflow-y-auto pr-1">
                    {form.briefItems.map((item) => {
                      const safeLink = sanitizeHttpUrl(item.link);
                      return (
                        <div
                          key={item.id}
                          className="p-2 bg-white border border-zinc-200 rounded-lg text-xs flex items-start justify-between gap-2"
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
                            onClick={() => handleRemoveFormBriefItem(item.id)}
                            className="text-zinc-400 hover:text-red-600 px-1 cursor-pointer text-sm font-bold shrink-0"
                            title="Remove brief item"
                          >
                            &times;
                          </button>
                        </div>
                      );
                    })}
                    {form.briefItems.length === 0 && (
                      <p className="text-xs text-zinc-400 py-0.5">No Brief &amp; Strategy items added yet.</p>
                    )}
                  </div>

                  <div className="bg-white border border-zinc-200 rounded-xl p-2.5 space-y-2">
                    <input
                      type="text"
                      value={formBriefTitle}
                      onChange={(e) => setFormBriefTitle(e.target.value)}
                      placeholder="+ Brief / Strategy title (required)..."
                      className="w-full text-xs px-2.5 py-1.5 border border-zinc-200 rounded-lg focus:border-zinc-900 focus:outline-none"
                    />
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="url"
                        value={formBriefLink}
                        onChange={(e) => setFormBriefLink(e.target.value)}
                        placeholder="https://... (Figma, Drive, Doc link)"
                        className="text-[11px] px-2.5 py-1 border border-zinc-200 rounded-lg focus:border-zinc-900 focus:outline-none text-blue-700"
                      />
                      <input
                        type="text"
                        value={formBriefDesc}
                        onChange={(e) => setFormBriefDesc(e.target.value)}
                        placeholder="Description / creative direction..."
                        className="text-[11px] px-2.5 py-1 border border-zinc-200 rounded-lg focus:border-zinc-900 focus:outline-none text-zinc-700"
                      />
                    </div>
                    <div className="flex justify-end pt-0.5">
                      <button
                        type="button"
                        onClick={handleAddFormBriefItem}
                        disabled={!formBriefTitle.trim()}
                        className="px-2.5 py-1 bg-zinc-900 hover:bg-zinc-800 text-white text-[11px] font-semibold rounded-lg disabled:opacity-40 cursor-pointer transition-colors"
                      >
                        + Add Brief Item
                      </button>
                    </div>
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                    Custom Mobile Push Notification Message (Optional)
                  </label>
                  <textarea
                    value={form.notificationMessage}
                    onChange={(e) => setForm({ ...form, notificationMessage: e.target.value })}
                    rows={2}
                    placeholder={
                      modalMode === "create"
                        ? "Custom message to worker (defaults to 'You have been assigned to task: [Title]')"
                        : "Custom update alert message to worker (defaults to 'Task details updated: [Title]')"
                    }
                    className="brutal-input text-xs resize-y"
                  />
                </div>

                <div className="flex gap-2.5 justify-end pt-3 border-t border-zinc-100">
                  <button
                    type="button"
                    onClick={() => setModalMode(null)}
                    disabled={saving}
                    className="brutal-btn-outline px-4 py-2.5"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="px-5 py-2.5 bg-red-600 hover:bg-red-700 text-white rounded-xl text-xs font-semibold shadow-2xs cursor-pointer disabled:opacity-50"
                  >
                    {saving ? "Saving..." : modalMode === "create" ? "Dispatch Task" : "Save Changes"}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </ModalPortal>
      )}
    </div>
  );
}
