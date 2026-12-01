import {
  formatAdminDisplayName,
  getAccountManagerDirectory,
  getAccountManagerProfile,
  resolveAdminRole,
  type AdminRole,
} from "./nav";

export const LEGACY_ASSIGNER_KEY = "__legacy__";
export const LEGACY_ASSIGNER_LABEL = "Unrecorded (Legacy)";

export interface WorkerIdentityLike {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  role?: string | null;
}

export interface ResolvedTaskAssigner {
  key: string;
  label: string;
  email: string | null;
  role: string | null;
  isLegacy: boolean;
}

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

function strTrim(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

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
    const clean = strTrim(item);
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
  const email = strTrim(user?.email).toLowerCase() || null;
  const uid = strTrim(user?.uid) || null;
  const detectedAdminRole = resolveAdminRole(email, claims);
  const role: AdminRole | "worker" = explicitRole ?? detectedAdminRole ?? "worker";
  const displayName = strTrim(user?.displayName) || null;

  const name =
    role === "worker"
      ? displayName || formatAdminDisplayName(email, "Team Member")
      : getAccountManagerProfile(email, displayName, role).name;

  return { uid, email, name, role };
}

export type TaskAlertAction =
  | "assigned"
  | "reassigned"
  | "updated"
  | "status"
  | "approved"
  | "rejected"
  | "submitted_to_edit"
  | "sent_to_sherif"
  | "edits_by_sherif";

export interface FormatTaskAssignAlertCopyInput {
  actorName: string;
  taskTitle: string;
  projectName?: string | null;
  customMessage?: string | null;
  action: TaskAlertAction;
}

export interface TaskAssignAlertCopy {
  alertTitle: string;
  alertMessage: string;
  pushTitle: string;
  pushBody: string;
}

/**
 * Formats worker in-app alert & Expo/Web Push titles + bodies so the assigning
 * Account Manager / Admin name (`Doaa`, `Gloria`, `Sherif`) is ALWAYS explicitly visible,
 * even when a custom notification message is provided.
 */
export function formatTaskAssignAlertCopy(
  input: FormatTaskAssignAlertCopyInput,
): TaskAssignAlertCopy {
  const actor = strTrim(input.actorName) || "Admin";
  const title = strTrim(input.taskTitle) || "Task";
  const proj = strTrim(input.projectName);
  const custom = strTrim(input.customMessage);
  const projSuffix = proj ? ` (${proj})` : "";

  switch (input.action) {
    case "assigned": {
      const body = custom
        ? `${actor} assigned you "${title}"${projSuffix} — ${custom}`
        : `${actor} assigned you "${title}"${projSuffix}`;
      return {
        alertTitle: `New Task · Assigned by ${actor}`,
        alertMessage: body,
        pushTitle: `New Task · Assigned by ${actor}`,
        pushBody: body,
      };
    }
    case "reassigned": {
      const body = custom
        ? `${actor} assigned you "${title}"${projSuffix} — ${custom}`
        : `${actor} assigned you "${title}"${projSuffix}`;
      return {
        alertTitle: `Task Assigned by ${actor}`,
        alertMessage: body,
        pushTitle: `Task Assigned by ${actor}`,
        pushBody: body,
      };
    }
    case "updated": {
      const body = custom
        ? `${actor} updated "${title}"${projSuffix} — ${custom}`
        : `${actor} updated "${title}"${projSuffix}`;
      return {
        alertTitle: `Task Updated by ${actor}`,
        alertMessage: body,
        pushTitle: `Task Updated by ${actor}`,
        pushBody: body,
      };
    }
    case "status": {
      const body = custom
        ? `${actor} updated "${title}"${projSuffix} — ${custom}`
        : `${actor} updated status on "${title}"${projSuffix}`;
      return {
        alertTitle: `Task Status · ${actor}`,
        alertMessage: body,
        pushTitle: `Task Status · ${actor}`,
        pushBody: body,
      };
    }
    case "submitted_to_edit": {
      const body = custom
        ? `${actor} submitted "${title}"${projSuffix} for AM Edit — ${custom}`
        : `${actor} submitted "${title}"${projSuffix} for AM Edit`;
      return {
        alertTitle: `Submitted for AM Edit · ${actor}`,
        alertMessage: body,
        pushTitle: `Submitted for AM Edit · ${actor}`,
        pushBody: body,
      };
    }
    case "sent_to_sherif": {
      const body = custom
        ? `${actor} sent "${title}"${projSuffix} to Review by Sherif — ${custom}`
        : `${actor} sent "${title}"${projSuffix} to Review by Sherif`;
      return {
        alertTitle: `Review by Sherif · Sent by ${actor}`,
        alertMessage: body,
        pushTitle: `Review by Sherif · Sent by ${actor}`,
        pushBody: body,
      };
    }
    case "edits_by_sherif": {
      const body = custom
        ? `${actor} returned "${title}"${projSuffix} to Edit: ${custom}`
        : `${actor} returned "${title}"${projSuffix} to Edit with requested changes`;
      return {
        alertTitle: `Edits by ${actor}`,
        alertMessage: body,
        pushTitle: `Edits by ${actor}`,
        pushBody: body,
      };
    }
    case "approved": {
      const body = custom
        ? `${actor} approved & completed "${title}"${projSuffix} — ${custom}`
        : `${actor} approved & completed "${title}"${projSuffix}`;
      return {
        alertTitle: `Task Approved by ${actor}`,
        alertMessage: body,
        pushTitle: `Task Approved by ${actor}`,
        pushBody: body,
      };
    }
    case "rejected": {
      const body = custom
        ? `${actor} requested edits on "${title}"${projSuffix}: ${custom}`
        : `${actor} requested edits on "${title}"${projSuffix}`;
      return {
        alertTitle: `Edits Requested by ${actor}`,
        alertMessage: body,
        pushTitle: `Edits Requested by ${actor}`,
        pushBody: body,
      };
    }
  }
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
  const workerLabel = strTrim(params.assignedWorkerName) || (workerIds.length ? "Assigned" : "Unassigned");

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
  existingAssignedByEmail?: string | null;
  backfillIfMissing?: boolean;
  forceStamp?: boolean;
  assignedAtValue?: unknown;
  nowIso?: string;
}): Partial<TaskAttributionFields> {
  const nextIds = normalizeAssigneeIds(params.nextAssignedTo);
  const missingExistingAssigner =
    params.backfillIfMissing === true && !strTrim(params.existingAssignedByEmail);
  const changed =
    params.forceStamp === true ||
    missingExistingAssigner ||
    didAssigneesChange(params.prevAssignedTo, nextIds);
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
    assignedWorkerName: strTrim(params.assignedWorkerName) || (nextIds.length ? "Assigned" : "Unassigned"),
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

function workerFullName(w: WorkerIdentityLike | null | undefined): string {
  if (!w) return "";
  return `${strTrim(w.firstName)} ${strTrim(w.lastName)}`.trim();
}

function buildCanonicalAdminMaps() {
  const byEmail = new Map<string, { email: string; label: string; role: AdminRole }>();
  const byName = new Map<string, { email: string; label: string; role: AdminRole }>();

  const directory = getAccountManagerDirectory({ includeSuperAdmin: true });
  for (const prof of directory) {
    const email = prof.email.trim().toLowerCase();
    const entry = { email, label: prof.name, role: prof.role };
    byEmail.set(email, entry);
    byName.set(prof.name.trim().toLowerCase(), entry);
    const localPrefix = email.split("@")[0];
    if (localPrefix && !byName.has(localPrefix)) {
      byName.set(localPrefix, entry);
    }
  }
  const superEntry = byEmail.get("admin@mft.com");
  if (superEntry) {
    byName.set("sherif", superEntry);
    byName.set("admin", superEntry);
    byName.set("super admin", superEntry);
    byName.set("mft admin", superEntry);
  }
  const hrEntry = { email: "hr@mft.com", label: "HR Admin", role: "hr_admin" as AdminRole };
  byEmail.set("hr@mft.com", hrEntry);
  byName.set("hr admin", hrEntry);
  byName.set("hr", hrEntry);

  return { byEmail, byName };
}

/**
 * Canonically resolves who assigned (or created) a task, unifying emails, UIDs (matched against
 * `workers`), and known admin display names so workload cards and ledger pills never duplicate.
 */
export function resolveTaskAssigner(
  task: Partial<TaskAttributionFields> | null | undefined,
  workers?: WorkerIdentityLike[] | null,
): ResolvedTaskAssigner {
  if (!task) {
    return {
      key: LEGACY_ASSIGNER_KEY,
      label: LEGACY_ASSIGNER_LABEL,
      email: null,
      role: null,
      isLegacy: true,
    };
  }

  const { byEmail, byName } = buildCanonicalAdminMaps();
  const workerList = Array.isArray(workers) ? workers : [];

  const resolveByEmail = (
    rawEmail: string,
    fallbackName: string,
    fallbackRole: string | null,
  ): ResolvedTaskAssigner => {
    const email = rawEmail.trim().toLowerCase();
    const canon = byEmail.get(email);
    if (canon) {
      return {
        key: canon.email,
        label: canon.label,
        email: canon.email,
        role: canon.role,
        isLegacy: false,
      };
    }
    const detectedRole = resolveAdminRole(email);
    if (detectedRole) {
      const prof = getAccountManagerProfile(email, fallbackName || null, detectedRole);
      return {
        key: prof.email,
        label: prof.name,
        email: prof.email,
        role: detectedRole,
        isLegacy: false,
      };
    }
    const matchedWorker = workerList.find(
      (w) => strTrim(w?.email).toLowerCase() === email,
    );
    const label =
      (matchedWorker ? workerFullName(matchedWorker) : "") ||
      strTrim(fallbackName) ||
      formatAdminDisplayName(email);
    return {
      key: email,
      label,
      email,
      role: fallbackRole || (matchedWorker ? "worker" : "admin"),
      isLegacy: false,
    };
  };

  // 1. Primary: assignedByEmail
  const assignedByEmail = strTrim(task.assignedByEmail);
  if (assignedByEmail) {
    return resolveByEmail(
      assignedByEmail,
      strTrim(task.assignedByName),
      strTrim(task.assignedByRole) || null,
    );
  }

  // 2. Fallback: createdByEmail
  const createdByEmail = strTrim(task.createdByEmail);
  if (createdByEmail) {
    return resolveByEmail(
      createdByEmail,
      strTrim(task.createdByName),
      strTrim(task.createdByRole) || null,
    );
  }

  // 3. Fallback: assignedBy / createdBy UID matched against workers
  const uidCandidates = [
    {
      uid: strTrim(task.assignedBy),
      name: strTrim(task.assignedByName),
      role: strTrim(task.assignedByRole) || null,
    },
    {
      uid: strTrim(task.createdBy),
      name: strTrim(task.createdByName),
      role: strTrim(task.createdByRole) || null,
    },
  ];
  for (const cand of uidCandidates) {
    if (!cand.uid) continue;
    const matchedWorker = workerList.find((w) => w?.id === cand.uid);
    if (matchedWorker) {
      const wName = workerFullName(matchedWorker);
      const wEmail = strTrim(matchedWorker.email).toLowerCase();
      if (wEmail) {
        return resolveByEmail(wEmail, wName || cand.name, cand.role || "worker");
      }
      return {
        key: `uid:${matchedWorker.id}`,
        label: wName || cand.name || matchedWorker.id,
        email: null,
        role: cand.role || "worker",
        isLegacy: false,
      };
    }
  }

  // 4. Fallback: assignedByName / createdByName matched against canonical admins or workers
  const nameCandidates = [
    {
      name: strTrim(task.assignedByName),
      role: strTrim(task.assignedByRole) || null,
    },
    {
      name: strTrim(task.createdByName),
      role: strTrim(task.createdByRole) || null,
    },
  ];
  for (const cand of nameCandidates) {
    if (!cand.name) continue;
    const lower = cand.name.toLowerCase();
    const canon = byName.get(lower);
    if (canon) {
      return {
        key: canon.email,
        label: canon.label,
        email: canon.email,
        role: canon.role,
        isLegacy: false,
      };
    }
    const matchedWorker = workerList.find((w) => workerFullName(w).toLowerCase() === lower);
    if (matchedWorker) {
      const wName = workerFullName(matchedWorker);
      const wEmail = strTrim(matchedWorker.email).toLowerCase();
      if (wEmail) {
        return resolveByEmail(wEmail, wName || cand.name, cand.role || "worker");
      }
      return {
        key: `uid:${matchedWorker.id}`,
        label: wName || cand.name,
        email: null,
        role: cand.role || "worker",
        isLegacy: false,
      };
    }
    return {
      key: `name:${lower}`,
      label: cand.name,
      email: null,
      role: cand.role || "admin",
      isLegacy: false,
    };
  }

  return {
    key: LEGACY_ASSIGNER_KEY,
    label: LEGACY_ASSIGNER_LABEL,
    email: null,
    role: null,
    isLegacy: true,
  };
}

export function getTaskAssignerLabel(
  task: Partial<TaskAttributionFields> | null | undefined,
  fallback = LEGACY_ASSIGNER_LABEL,
  workers?: WorkerIdentityLike[] | null,
): string {
  const resolved = resolveTaskAssigner(task, workers);
  return resolved.isLegacy ? fallback : resolved.label;
}

export function getTaskCreatorLabel(
  task: Partial<TaskAttributionFields> | null | undefined,
  workers?: WorkerIdentityLike[] | null,
): string | null {
  if (!task) return null;
  const createdEmail = strTrim(task.createdByEmail).toLowerCase();
  if (createdEmail) {
    const resolved = resolveTaskAssigner({ createdByEmail: createdEmail, createdByName: task.createdByName }, workers);
    return resolved.isLegacy ? null : resolved.label;
  }
  const createdUid = strTrim(task.createdBy);
  if (createdUid && Array.isArray(workers)) {
    const w = workers.find((x) => x?.id === createdUid);
    if (w) {
      const full = workerFullName(w);
      if (full) return full;
    }
  }
  const createdName = strTrim(task.createdByName);
  if (createdName) return createdName;
  return null;
}

export function hasDistinctCreator(
  task: Partial<TaskAttributionFields> | null | undefined,
  workers?: WorkerIdentityLike[] | null,
): boolean {
  if (!task) return false;
  const creator = getTaskCreatorLabel(task, workers);
  if (!creator) return false;
  const assigner = getTaskAssignerLabel(task, "", workers);
  if (!assigner) return false;
  const cEmail = strTrim(task.createdByEmail).toLowerCase();
  const aEmail = strTrim(task.assignedByEmail).toLowerCase();
  if (cEmail && aEmail) return cEmail !== aEmail;
  return creator.toLowerCase() !== assigner.toLowerCase();
}

export function getTaskAssignerKey(
  task: Partial<TaskAttributionFields> | null | undefined,
  workers?: WorkerIdentityLike[] | null,
): string {
  return resolveTaskAssigner(task, workers).key;
}
