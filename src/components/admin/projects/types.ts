import type { AdminRole } from "@/lib/admin/nav";
import type { TaskAssignmentHistoryEntry } from "@/lib/admin/taskAttribution";

export interface Project {
  id: string;
  name: string;
  clientName?: string;
  description: string;
  projectTypes: string[];
  status: string;
  startDate?: string | null;
  endDate?: string | null;
  memberIds?: string[];
  accountId?: string | null;
  accountIds?: string[] | null;
  accountManagerEmail?: string | null;
  accountManagerEmails?: string[] | null;
  accountManagerName?: string | null;
  accountManagerNames?: string[] | null;
  createdByUid?: string | null;
  createdByEmail?: string | null;
  createdByName?: string | null;
  lastMessageAt?: { toDate?: () => Date } | Date | string | null;
  lastMessageText?: string;
  lastMessageSender?: string;
  createdAt?: { toDate?: () => Date } | Date | string | null;
  updatedAt?: { toDate?: () => Date } | Date | string | null;
}

export interface Worker {
  id: string;
  firstName: string;
  lastName: string;
  email?: string | null;
  role?: string;
  department?: string;
  status: string;
  expoPushToken?: string;
}

/**
 * Strictly validates external links so only `http://` or `https://` URLs are
 * stored or rendered (blocking `javascript:`, `data:`, `vbscript:`, etc.).
 */
export function sanitizeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export interface SubtaskItem {
  id: string;
  title: string;
  description?: string;
  link?: string;
  completed: boolean;
}

export interface BriefStrategyItem {
  id: string;
  title: string;
  link?: string;
  description?: string;
  createdByName?: string;
  createdAt?: string;
  completed?: boolean;
}

export interface TaskSubmissionItem {
  id: string;
  title: string;
  link?: string;
  description?: string;
  submittedByUid?: string;
  submittedByName?: string;
  /** ISO-8601 string — NEVER store Firestore serverTimestamp() inside arrays. */
  submittedAt: string;
}

export interface TaskEditItem {
  id: string;
  submissionId?: string;
  fileName: string;
  fileLink?: string;
  notes: string;
  byUid?: string;
  byEmail?: string;
  byName: string;
  byRole: AdminRole | "worker" | string;
  /** ISO-8601 string — NEVER store Firestore serverTimestamp() inside arrays. */
  createdAt: string;
  resolved?: boolean;
  resolvedAt?: string;
  resolvedByName?: string;
}

export function sanitizeSubtask(st: Partial<SubtaskItem> | null | undefined): SubtaskItem {
  const safe = st && typeof st === "object" ? st : {};
  const item: SubtaskItem = {
    id:
      typeof safe.id === "string" && safe.id.trim()
        ? safe.id
        : "st_" + Date.now() + "_" + Math.random().toString(36).substring(2, 7),
    title: typeof safe.title === "string" ? safe.title.trim() : "",
    completed: Boolean(safe.completed),
  };
  const desc = typeof safe.description === "string" ? safe.description.trim() : "";
  if (desc) {
    item.description = desc;
  }
  const link = sanitizeHttpUrl(safe.link);
  if (link) {
    item.link = link;
  }
  return item;
}

export function sanitizeSubtasks(list?: SubtaskItem[] | null): SubtaskItem[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((st) => st !== null && st !== undefined && typeof st === "object")
    .map(sanitizeSubtask)
    .filter((st) => st.title.length > 0);
}

export function sanitizeBriefItem(
  raw: Partial<BriefStrategyItem> | null | undefined,
): BriefStrategyItem {
  const safe = raw && typeof raw === "object" ? raw : {};
  const item: BriefStrategyItem = {
    id:
      typeof safe.id === "string" && safe.id.trim()
        ? safe.id.trim()
        : "brief_" + Date.now() + "_" + Math.random().toString(36).substring(2, 7),
    title: typeof safe.title === "string" ? safe.title.trim() : "",
  };
  const link = sanitizeHttpUrl(safe.link);
  if (link) item.link = link;
  const description = typeof safe.description === "string" ? safe.description.trim() : "";
  if (description) item.description = description;
  const createdByName = typeof safe.createdByName === "string" ? safe.createdByName.trim() : "";
  if (createdByName) item.createdByName = createdByName;
  const createdAt = typeof safe.createdAt === "string" ? safe.createdAt.trim() : "";
  if (createdAt) item.createdAt = createdAt;
  if (typeof safe.completed === "boolean") item.completed = safe.completed;
  return item;
}

export function sanitizeBriefItems(
  list?: Array<Partial<BriefStrategyItem>> | null,
): BriefStrategyItem[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((b) => b !== null && b !== undefined && typeof b === "object")
    .map(sanitizeBriefItem)
    .filter((b) => b.title.length > 0 || Boolean(b.link) || Boolean(b.description));
}

/**
 * Reads `task.briefItems` with automatic fallback to legacy `task.subtasks` so
 * existing Firestore tasks never lose their brief/deliverable items.
 */
export function getTaskBriefItems(
  task?: Pick<TaskRow, "briefItems" | "subtasks"> | null,
): BriefStrategyItem[] {
  if (!task) return [];
  const modern = sanitizeBriefItems(task.briefItems);
  if (modern.length > 0) return modern;
  const legacy = sanitizeSubtasks(task.subtasks);
  return legacy.map((st) => ({
    id: st.id,
    title: st.title,
    ...(st.link ? { link: st.link } : {}),
    ...(st.description ? { description: st.description } : {}),
    completed: st.completed,
  }));
}

export function sanitizeSubmission(
  raw: Partial<TaskSubmissionItem> | null | undefined,
): TaskSubmissionItem {
  const safe = raw && typeof raw === "object" ? raw : {};
  const item: TaskSubmissionItem = {
    id:
      typeof safe.id === "string" && safe.id.trim()
        ? safe.id.trim()
        : "sub_" + Date.now() + "_" + Math.random().toString(36).substring(2, 7),
    title: typeof safe.title === "string" ? safe.title.trim() : "",
    submittedAt:
      typeof safe.submittedAt === "string" && safe.submittedAt.trim()
        ? safe.submittedAt.trim()
        : new Date().toISOString(),
  };
  const link = sanitizeHttpUrl(safe.link);
  if (link) item.link = link;
  const description = typeof safe.description === "string" ? safe.description.trim() : "";
  if (description) item.description = description;
  const submittedByUid = typeof safe.submittedByUid === "string" ? safe.submittedByUid.trim() : "";
  if (submittedByUid) item.submittedByUid = submittedByUid;
  const submittedByName = typeof safe.submittedByName === "string" ? safe.submittedByName.trim() : "";
  if (submittedByName) item.submittedByName = submittedByName;
  return item;
}

export function sanitizeSubmissions(
  list?: Array<Partial<TaskSubmissionItem>> | null,
): TaskSubmissionItem[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((s) => s !== null && s !== undefined && typeof s === "object")
    .map(sanitizeSubmission)
    .filter((s) => s.title.length > 0 || Boolean(s.link));
}

export function sanitizeTaskEdit(
  raw: Partial<TaskEditItem> | null | undefined,
): TaskEditItem {
  const safe = raw && typeof raw === "object" ? raw : {};
  const item: TaskEditItem = {
    id:
      typeof safe.id === "string" && safe.id.trim()
        ? safe.id.trim()
        : "edit_" + Date.now() + "_" + Math.random().toString(36).substring(2, 7),
    fileName: typeof safe.fileName === "string" && safe.fileName.trim() ? safe.fileName.trim() : "General Deliverable",
    notes: typeof safe.notes === "string" ? safe.notes.trim() : "",
    byName: typeof safe.byName === "string" && safe.byName.trim() ? safe.byName.trim() : "Admin",
    byRole: typeof safe.byRole === "string" && safe.byRole.trim() ? safe.byRole.trim() : "ops_admin",
    createdAt:
      typeof safe.createdAt === "string" && safe.createdAt.trim()
        ? safe.createdAt.trim()
        : new Date().toISOString(),
    resolved: Boolean(safe.resolved),
  };
  const submissionId = typeof safe.submissionId === "string" ? safe.submissionId.trim() : "";
  if (submissionId) item.submissionId = submissionId;
  const fileLink = sanitizeHttpUrl(safe.fileLink);
  if (fileLink) item.fileLink = fileLink;
  const byUid = typeof safe.byUid === "string" ? safe.byUid.trim() : "";
  if (byUid) item.byUid = byUid;
  const byEmail = typeof safe.byEmail === "string" ? safe.byEmail.trim().toLowerCase() : "";
  if (byEmail) item.byEmail = byEmail;
  const resolvedAt = typeof safe.resolvedAt === "string" ? safe.resolvedAt.trim() : "";
  if (resolvedAt) item.resolvedAt = resolvedAt;
  const resolvedByName = typeof safe.resolvedByName === "string" ? safe.resolvedByName.trim() : "";
  if (resolvedByName) item.resolvedByName = resolvedByName;
  return item;
}

export function sanitizeTaskEdits(
  list?: Array<Partial<TaskEditItem>> | null,
): TaskEditItem[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((e) => e !== null && e !== undefined && typeof e === "object")
    .map(sanitizeTaskEdit)
    .filter((e) => e.notes.length > 0);
}

export function isSherifEdit(edit: Pick<TaskEditItem, "byRole" | "byEmail" | "byName">): boolean {
  if (edit.byRole === "super_admin") return true;
  if (typeof edit.byEmail === "string" && edit.byEmail.trim().toLowerCase() === "admin@mft.com") return true;
  if (typeof edit.byName === "string" && edit.byName.trim().toLowerCase().includes("sherif")) return true;
  return false;
}

export function getUnresolvedSherifEdits(
  task?: Pick<TaskRow, "edits"> | null,
): TaskEditItem[] {
  if (!task) return [];
  return sanitizeTaskEdits(task.edits).filter((e) => !e.resolved && isSherifEdit(e));
}

export function getTaskEditsForSubmission(
  task: Pick<TaskRow, "edits"> | null | undefined,
  submission: Pick<TaskSubmissionItem, "id" | "title">,
): TaskEditItem[] {
  if (!task) return [];
  const edits = sanitizeTaskEdits(task.edits);
  const subTitleLower = submission.title.trim().toLowerCase();
  return edits.filter(
    (e) =>
      (e.submissionId && e.submissionId === submission.id) ||
      (!e.submissionId && subTitleLower && e.fileName.trim().toLowerCase() === subTitleLower),
  );
}

export function hasPendingSherifEdits(
  task?: Pick<TaskRow, "status" | "returnedBySherif" | "edits"> | null,
): boolean {
  if (!task || task.status === "completed") return false;
  if (getUnresolvedSherifEdits(task).length > 0) return true;
  return task.status === "edit" && Boolean(task.returnedBySherif);
}

export interface TaskRow {
  id: string;
  projectId?: string;
  projectName?: string;
  title: string;
  description: string;
  department?: string;
  assignedTo: string | string[];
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
  photo?: string | null;
  startedAt?: { toDate?: () => Date } | Date | string | null;
  finishedAt?: { toDate?: () => Date } | Date | string | null;
  finishedByUid?: string | null;
  finishedByName?: string | null;
  submittedForEditAt?: { toDate?: () => Date } | Date | string | null;
  sentToSherifReviewAt?: { toDate?: () => Date } | Date | string | null;
  sentToSherifByName?: string | null;
  lastSherifReminderAt?: { toDate?: () => Date } | Date | string | null;
  submittedForApprovalAt?: { toDate?: () => Date } | Date | string | null;
  approvedAt?: { toDate?: () => Date } | Date | string | null;
  approvedBy?: string | null;
  approvedByEmail?: string | null;
  rejectedAt?: { toDate?: () => Date } | Date | string | null;
  rejectedBy?: string | null;
  rejectedByEmail?: string | null;
  rejectionReason?: string | null;
  returnedBySherif?: boolean;
  sherifReviewedAt?: { toDate?: () => Date } | Date | string | null;
  sherifReviewedBy?: string | null;
  briefItems?: BriefStrategyItem[];
  submissions?: TaskSubmissionItem[];
  edits?: TaskEditItem[];
  subtasks?: SubtaskItem[];
  tags?: string[];
}

export type ProjectViewMode = "list" | "board" | "calendar" | "chat" | "vault" | "overview";
export type HubViewMode = "grid" | "table";

export type StatusCategory =
  | "assigned"
  | "in-progress"
  | "edit"
  | "pending-approval"
  | "completed";

export const TASK_STAGE_ORDER: readonly StatusCategory[] = [
  "assigned",
  "in-progress",
  "edit",
  "pending-approval",
  "completed",
] as const;

export function canRoleMarkTaskCompleted(role: AdminRole): boolean {
  return role === "super_admin";
}

export function getAllowedTaskStatusesForRole(role: AdminRole): StatusCategory[] {
  if (role === "super_admin") {
    return ["assigned", "in-progress", "edit", "pending-approval", "completed"];
  }
  if (role === "ops_admin") {
    return ["assigned", "in-progress", "edit", "pending-approval"];
  }
  return [];
}

export const STATUS_CONFIG: Record<
  string,
  { label: string; shortLabel: string; dot: string; badge: string; border: string; bg: string; text: string }
> = {
  assigned: {
    label: "ASSIGNED",
    shortLabel: "Assigned",
    dot: "#3b82f6",
    badge: "bg-blue-50 text-blue-700 border-blue-300",
    border: "border-blue-500",
    bg: "bg-blue-50/50",
    text: "text-blue-700",
  },
  "in-progress": {
    label: "IN PROGRESS",
    shortLabel: "In Progress",
    dot: "#0ea5e9",
    badge: "bg-sky-50 text-sky-800 border-sky-300",
    border: "border-sky-500",
    bg: "bg-sky-50/50",
    text: "text-sky-800",
  },
  edit: {
    label: "AM EDIT",
    shortLabel: "AM Edit",
    dot: "#8b5cf6",
    badge: "bg-violet-50 text-violet-800 border-violet-300 font-semibold",
    border: "border-violet-500",
    bg: "bg-violet-50/60",
    text: "text-violet-800",
  },
  "pending-approval": {
    label: "REVIEW BY SHERIF",
    shortLabel: "Sherif Review",
    dot: "#d97706",
    badge: "bg-amber-100 text-amber-900 border-amber-400 font-bold",
    border: "border-amber-500",
    bg: "bg-amber-50/70",
    text: "text-amber-900",
  },
  completed: {
    label: "COMPLETED",
    shortLabel: "Done",
    dot: "#10b981",
    badge: "bg-emerald-50 text-emerald-700 border-emerald-300",
    border: "border-emerald-500",
    bg: "bg-emerald-50/50",
    text: "text-emerald-700",
  },
};

export const PRIORITY_CONFIG: Record<
  string,
  { label: string; iconColor: string; badge: string; text: string }
> = {
  urgent: {
    label: "Urgent",
    iconColor: "text-red-600",
    badge: "bg-red-50 text-red-700 border-red-300 font-bold",
    text: "text-red-700",
  },
  high: {
    label: "High",
    iconColor: "text-orange-600",
    badge: "bg-orange-50 text-orange-700 border-orange-300 font-bold",
    text: "text-orange-700",
  },
  medium: {
    label: "Normal",
    iconColor: "text-blue-600",
    badge: "bg-blue-50 text-blue-700 border-blue-300 font-medium",
    text: "text-blue-700",
  },
  low: {
    label: "Low",
    iconColor: "text-zinc-400",
    badge: "bg-zinc-50 text-zinc-600 border-zinc-200 font-normal",
    text: "text-zinc-600",
  },
};

export function getWorkerDisplayName(
  w: Partial<Worker> & { fullName?: string | null; name?: string | null },
  fallback = "Worker",
): string {
  const first = typeof w?.firstName === "string" ? w.firstName.trim() : "";
  const last = typeof w?.lastName === "string" ? w.lastName.trim() : "";
  const combined = `${first} ${last}`.trim();
  if (combined) return combined;
  if (typeof w?.fullName === "string" && w.fullName.trim()) return w.fullName.trim();
  if (typeof w?.name === "string" && w.name.trim()) return w.name.trim();
  if (typeof w?.email === "string" && w.email.trim()) return w.email.trim();
  return typeof w?.id === "string" && w.id.trim() ? w.id : fallback;
}

export function getWorkerSortKey(
  w: Partial<Worker> & { fullName?: string | null; name?: string | null },
): string {
  return getWorkerDisplayName(w, "");
}

export function getAssigneeIds(assignedTo: string | string[] | undefined | null): string[] {
  if (!assignedTo) return [];
  if (Array.isArray(assignedTo)) {
    return assignedTo.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  }
  if (typeof assignedTo === "string" && assignedTo.trim().length > 0) return [assignedTo];
  return [];
}

export function getProjectMemberIds(
  project: Project | null | undefined,
  projectTasks: TaskRow[] | null | undefined,
): string[] {
  const set = new Set<string>();
  if (Array.isArray(project?.memberIds)) {
    for (const id of project.memberIds) {
      if (typeof id === "string" && id.trim()) set.add(id);
    }
  }
  if (Array.isArray(projectTasks)) {
    for (const t of projectTasks) {
      for (const id of getAssigneeIds(t?.assignedTo)) {
        if (id) set.add(id);
      }
    }
  }
  return Array.from(set);
}

export function parseDate(val: unknown): Date | null {
  if (val == null || val === "") return null;
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val;
  }
  if (typeof val === "object") {
    const rec = val as {
      toDate?: () => Date;
      seconds?: unknown;
      nanoseconds?: unknown;
      _seconds?: unknown;
      _nanoseconds?: unknown;
    };
    if (typeof rec.toDate === "function") {
      try {
        const d = rec.toDate();
        return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
      } catch {
        return null;
      }
    }
    const rawSec =
      typeof rec.seconds === "number"
        ? rec.seconds
        : typeof rec._seconds === "number"
          ? rec._seconds
          : null;
    if (rawSec !== null && Number.isFinite(rawSec)) {
      const rawNs =
        typeof rec.nanoseconds === "number"
          ? rec.nanoseconds
          : typeof rec._nanoseconds === "number"
            ? rec._nanoseconds
            : 0;
      const d = new Date(rawSec * 1000 + Math.floor((Number.isFinite(rawNs) ? rawNs : 0) / 1_000_000));
      return Number.isNaN(d.getTime()) ? null : d;
    }
    return null;
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return null;
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof val === "string") {
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export function formatSmartDate(val: unknown): { label: string; isOverdue: boolean; isToday: boolean } {
  const d = parseDate(val);
  if (!d) return { label: "No date", isOverdue: false, isToday: false };

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diffDays = Math.round((target.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));

  if (diffDays < 0) {
    return {
      label: `${Math.abs(diffDays)}d overdue (${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })})`,
      isOverdue: true,
      isToday: false,
    };
  }
  if (diffDays === 0) {
    return { label: "Today", isOverdue: false, isToday: true };
  }
  if (diffDays === 1) {
    return { label: "Tomorrow", isOverdue: false, isToday: false };
  }
  if (diffDays <= 6) {
    return {
      label: `In ${diffDays} days (${d.toLocaleDateString("en-US", { weekday: "short" })})`,
      isOverdue: false,
      isToday: false,
    };
  }

  return {
    label: d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined }),
    isOverdue: false,
    isToday: false,
  };
}
