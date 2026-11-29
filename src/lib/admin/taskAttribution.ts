import {
  formatAdminDisplayName,
  getAccountManagerProfile,
  resolveAdminRole,
  type AdminRole,
} from "./nav";

export interface TaskAssignmentHistoryEntry {
  assignedBy?: string | null;
  assignedByEmail?: string | null;
  assignedByName?: string | null;
  assignedByRole?: string | null;
  assignedWorkerIds: string[];
  assignedWorkerName: string;
  /** ISO-8601 string — NEVER store Firestore serverTimestamp() inside arrays. */
  assignedAt: string;
}

export interface TaskAttributionFields {
  createdBy?: string | null;
  createdByEmail?: string | null;
  createdByName?: string | null;
  createdByRole?: string | null;
  assignedBy?: string | null;
  assignedByEmail?: string | null;
  assignedByName?: string | null;
  assignedByRole?: string | null;
  assignedAt?: unknown;
  assignedWorkerIds?: string[];
  accountId?: string | null;
  accountName?: string | null;
  assignmentHistory?: TaskAssignmentHistoryEntry[];
}

export interface TaskActor {
  uid: string | null;
  email: string | null;
  name: string;
  role: AdminRole | "worker";
}

export interface ActorLikeUser {
  uid?: string | null;
  email?: string | null;
  displayName?: string | null;
}

const MAX_ASSIGNMENT_HISTORY = 10;

export function normalizeAssigneeIds(
  assignedTo: string | string[] | null | undefined,
): string[] {
  const raw = Array.isArray(assignedTo)
    ? assignedTo
    : typeof assignedTo === "string"
      ? [assignedTo]
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = typeof item === "string" ? item.trim() : "";
    if (!clean || clean === "unassigned" || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function didAssigneesChange(
  prev: string | string[] | null | undefined,
  next: string | string[] | null | undefined,
): boolean {
  const a = normalizeAssigneeIds(prev).sort();
  const b = normalizeAssigneeIds(next).sort();
  if (a.length !== b.length) return true;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return true;
  }
  return false;
}

export function resolveTaskActor(
  user?: ActorLikeUser | null,
  explicitRole?: AdminRole | "worker" | null,
  claims?: Record<string, unknown> | null,
): TaskActor {
  const email = (user?.email ?? "").trim().toLowerCase() || null;
  const uid = (user?.uid ?? "").trim() || null;
  const detectedAdminRole = resolveAdminRole(email, claims);
  const role: AdminRole | "worker" = explicitRole ?? detectedAdminRole ?? "worker";
  const displayName = (user?.displayName ?? "").trim() || null;

  const name =
    role === "worker"
      ? displayName || formatAdminDisplayName(email, "Team Member")
      : getAccountManagerProfile(email, displayName, role).name;

  return { uid, email, name, role };
}

export function buildTaskCreateAttribution(params: {
  actor: TaskActor;
  assignedTo: string | string[] | null | undefined;
  assignedWorkerName: string;
  accountId?: string | null;
  accountName?: string | null;
  assignedAtValue?: unknown;
  nowIso?: string;
}): TaskAttributionFields {
  const workerIds = normalizeAssigneeIds(params.assignedTo);
  const iso = params.nowIso ?? new Date().toISOString();
  const assignedAt = params.assignedAtValue !== undefined ? params.assignedAtValue : iso;
  const workerLabel = (params.assignedWorkerName || "").trim() || (workerIds.length ? "Assigned" : "Unassigned");

  const history: TaskAssignmentHistoryEntry[] =
    workerIds.length > 0
      ? [
          {
            assignedBy: params.actor.uid,
            assignedByEmail: params.actor.email,
            assignedByName: params.actor.name,
            assignedByRole: params.actor.role,
            assignedWorkerIds: workerIds,
            assignedWorkerName: workerLabel,
            assignedAt: iso,
          },
        ]
      : [];

  return {
    createdBy: params.actor.uid,
    createdByEmail: params.actor.email,
    createdByName: params.actor.name,
    createdByRole: params.actor.role,
    assignedBy: params.actor.uid,
    assignedByEmail: params.actor.email,
    assignedByName: params.actor.name,
    assignedByRole: params.actor.role,
    assignedAt,
    assignedWorkerIds: workerIds,
    accountId: params.accountId ?? null,
    accountName: params.accountName ?? null,
    assignmentHistory: history,
  };
}

export function buildTaskReassignAttribution(params: {
  actor: TaskActor;
  prevAssignedTo?: string | string[] | null;
  nextAssignedTo: string | string[] | null | undefined;
  assignedWorkerName: string;
  prevHistory?: TaskAssignmentHistoryEntry[] | null;
  forceStamp?: boolean;
  assignedAtValue?: unknown;
  nowIso?: string;
}): Partial<TaskAttributionFields> {
  const nextIds = normalizeAssigneeIds(params.nextAssignedTo);
  const changed = params.forceStamp === true || didAssigneesChange(params.prevAssignedTo, nextIds);
  if (!changed) {
    return { assignedWorkerIds: nextIds };
  }

  const iso = params.nowIso ?? new Date().toISOString();
  const assignedAt = params.assignedAtValue !== undefined ? params.assignedAtValue : iso;
  const existing = Array.isArray(params.prevHistory) ? params.prevHistory : [];
  const nextEntry: TaskAssignmentHistoryEntry = {
    assignedBy: params.actor.uid,
    assignedByEmail: params.actor.email,
    assignedByName: params.actor.name,
    assignedByRole: params.actor.role,
    assignedWorkerIds: nextIds,
    assignedWorkerName: (params.assignedWorkerName || "").trim() || (nextIds.length ? "Assigned" : "Unassigned"),
    assignedAt: iso,
  };
  const assignmentHistory = [...existing, nextEntry].slice(-MAX_ASSIGNMENT_HISTORY);

  return {
    assignedBy: params.actor.uid,
    assignedByEmail: params.actor.email,
    assignedByName: params.actor.name,
    assignedByRole: params.actor.role,
    assignedAt,
    assignedWorkerIds: nextIds,
    assignmentHistory,
  };
}

export function getTaskAssignerLabel(
  task: Partial<TaskAttributionFields> | null | undefined,
  fallback = "Legacy / Unrecorded",
): string {
  if (!task) return fallback;
  const byName = (task.assignedByName ?? "").trim();
  if (byName) return byName;
  const byEmail = (task.assignedByEmail ?? "").trim().toLowerCase();
  if (byEmail) return formatAdminDisplayName(byEmail);
  const createdName = (task.createdByName ?? "").trim();
  if (createdName) return createdName;
  const createdEmail = (task.createdByEmail ?? "").trim().toLowerCase();
  if (createdEmail) return formatAdminDisplayName(createdEmail);
  return fallback;
}

export function getTaskCreatorLabel(
  task: Partial<TaskAttributionFields> | null | undefined,
): string | null {
  if (!task) return null;
  const createdName = (task.createdByName ?? "").trim();
  if (createdName) return createdName;
  const createdEmail = (task.createdByEmail ?? "").trim().toLowerCase();
  if (createdEmail) return formatAdminDisplayName(createdEmail);
  return null;
}

export function hasDistinctCreator(
  task: Partial<TaskAttributionFields> | null | undefined,
): boolean {
  if (!task) return false;
  const creator = getTaskCreatorLabel(task);
  if (!creator) return false;
  const assigner = getTaskAssignerLabel(task, "");
  if (!assigner) return false;
  const cEmail = (task.createdByEmail ?? "").trim().toLowerCase();
  const aEmail = (task.assignedByEmail ?? "").trim().toLowerCase();
  if (cEmail && aEmail) return cEmail !== aEmail;
  return creator.toLowerCase() !== assigner.toLowerCase();
}

export function getTaskAssignerKey(
  task: Partial<TaskAttributionFields> | null | undefined,
): string {
  if (!task) return "legacy";
  const aEmail = (task.assignedByEmail ?? "").trim().toLowerCase();
  if (aEmail) return aEmail;
  const cEmail = (task.createdByEmail ?? "").trim().toLowerCase();
  if (cEmail) return cEmail;
  const aName = (task.assignedByName ?? "").trim().toLowerCase();
  if (aName) return `name:${aName}`;
  const cName = (task.createdByName ?? "").trim().toLowerCase();
  if (cName) return `name:${cName}`;
  return "legacy";
}
