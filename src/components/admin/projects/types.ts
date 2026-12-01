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

export interface SubtaskItem {
  id: string;
  title: string;
  description?: string;
  link?: string;
  completed: boolean;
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
  const link = typeof safe.link === "string" ? safe.link.trim() : "";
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
  submittedForApprovalAt?: { toDate?: () => Date } | Date | string | null;
  approvedAt?: { toDate?: () => Date } | Date | string | null;
  approvedBy?: string | null;
  rejectedAt?: { toDate?: () => Date } | Date | string | null;
  rejectedBy?: string | null;
  rejectionReason?: string | null;
  subtasks?: SubtaskItem[];
  tags?: string[];
}

export type ProjectViewMode = "list" | "board" | "calendar" | "chat" | "overview";
export type HubViewMode = "grid" | "table";

export type StatusCategory = "assigned" | "in-progress" | "pending-approval" | "completed";

export const STATUS_CONFIG: Record<
  string,
  { label: string; dot: string; badge: string; border: string; bg: string; text: string }
> = {
  assigned: {
    label: "TO DO",
    dot: "#3b82f6",
    badge: "bg-blue-50 text-blue-700 border-blue-300",
    border: "border-blue-500",
    bg: "bg-blue-50/50",
    text: "text-blue-700",
  },
  "in-progress": {
    label: "IN PROGRESS",
    dot: "#f59e0b",
    badge: "bg-amber-50 text-amber-800 border-amber-300",
    border: "border-amber-500",
    bg: "bg-amber-50/50",
    text: "text-amber-800",
  },
  "pending-approval": {
    label: "PENDING REVIEW",
    dot: "#d97706",
    badge: "bg-amber-100 text-amber-900 border-amber-400 font-bold",
    border: "border-amber-500",
    bg: "bg-amber-50/70",
    text: "text-amber-900",
  },
  completed: {
    label: "COMPLETED",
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
