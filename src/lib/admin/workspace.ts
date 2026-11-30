import { cairoYmd } from "./cairoTime";
import {
  getAccountManagerDirectory,
  getAccountManagerProfile,
  type AccountManagerProfile,
} from "./nav";
import {
  LEGACY_ASSIGNER_KEY,
  resolveTaskAssigner,
  type TaskAttributionFields,
  type WorkerIdentityLike,
} from "./taskAttribution";

export type WorkspaceAccountStatus = "active" | "onboarding" | "paused" | "archived";
export type WorkspaceAccountPriority = "high" | "normal" | "low";

export const WORKSPACE_ACCOUNTS_COLLECTION = "workspaceAccounts";

export interface WorkspaceAccount {
  id: string;
  name: string;
  code?: string;
  industry?: string;
  status: WorkspaceAccountStatus;
  priority: WorkspaceAccountPriority;
  services?: string[];
  contactName?: string;
  contactPhone?: string;
  contactEmail?: string;
  notes?: string;
  ownerEmail: string;
  ownerUid?: string | null;
  ownerName: string;
  collaboratorEmails?: string[];
  linkedProjectIds?: string[];
  clientPortalId?: string | null;
  createdByUid?: string | null;
  createdByEmail: string;
  createdByName: string;
  createdAt?: { toDate?: () => Date } | Date | string | null;
  updatedAt?: { toDate?: () => Date } | Date | string | null;
}

export interface WorkspaceAccountFormInput {
  name: string;
  code?: string;
  industry?: string;
  status: WorkspaceAccountStatus;
  priority: WorkspaceAccountPriority;
  services?: string[];
  contactName?: string;
  contactPhone?: string;
  contactEmail?: string;
  notes?: string;
  ownerEmail?: string;
  collaboratorEmails?: string[];
  linkedProjectIds?: string[];
  clientPortalId?: string | null;
}

export interface WorkspaceProjectLike {
  id: string;
  name: string;
  clientName?: string | null;
  status?: string;
  accountId?: string | null;
  accountManagerEmail?: string | null;
  accountManagerName?: string | null;
}

export interface WorkspaceTaskLike extends TaskAttributionFields {
  id: string;
  title?: string;
  projectId?: string | null;
  projectName?: string | null;
  status?: string;
  priority?: string;
  dueDate?: { toDate?: () => Date } | Date | string | null;
  assignedTo?: string | string[];
  assignedWorkerName?: string;
}

export interface ProjectOwnershipSyncResult {
  toLink: Array<{
    projectId: string;
    patch: {
      accountId: string;
      accountManagerEmail: string;
      accountManagerName: string;
    };
  }>;
  toUnlink: Array<{
    projectId: string;
    patch: {
      accountId: null;
      accountManagerEmail: null;
      accountManagerName: null;
    };
  }>;
}

export interface AccountManagerWorkload {
  profile: AccountManagerProfile;
  ownedAccounts: WorkspaceAccount[];
  activeAccountsCount: number;
  linkedProjectsCount: number;
  tasksAssignedByCount: number;
  openTasksCount: number;
  pendingReviewCount: number;
  overdueTasksCount: number;
  completedTasksCount: number;
}

export interface UnassignedClientSuggestion {
  clientName: string;
  projectIds: string[];
  projectNames: string[];
  openTasksCount: number;
  projects: Array<{
    id: string;
    name: string;
    clientName: string;
    openTasksCount: number;
  }>;
}

export interface TaskAssignerSummary {
  key: string;
  email: string | null;
  name: string;
  role: string;
  isLegacy?: boolean;
  count: number;
  openCount: number;
  pendingReviewCount: number;
  completedCount: number;
}

function cleanStr(v: string | null | undefined): string {
  return (v ?? "").trim();
}

function uniqueStrings(list: string[] | null | undefined, lowercase = false): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const clean = lowercase ? cleanStr(item).toLowerCase() : cleanStr(item);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function normalizeWorkspaceAccountInput(
  input: WorkspaceAccountFormInput,
  actor: { uid?: string | null; email?: string | null; name?: string | null; isSuperAdmin: boolean },
): Omit<WorkspaceAccount, "id" | "createdAt" | "updatedAt"> {
  const actorEmail = cleanStr(actor.email).toLowerCase();
  const requestedOwner = cleanStr(input.ownerEmail).toLowerCase();
  // Only Super Admin may assign an account to another AM; AMs always own accounts they create.
  const ownerEmail = actor.isSuperAdmin && requestedOwner ? requestedOwner : actorEmail;
  const ownerProfile = getAccountManagerProfile(ownerEmail);
  const creatorProfile = getAccountManagerProfile(actorEmail, actor.name);

  const status: WorkspaceAccountStatus =
    input.status === "onboarding" || input.status === "paused" || input.status === "archived"
      ? input.status
      : "active";
  const priority: WorkspaceAccountPriority =
    input.priority === "high" || input.priority === "low" ? input.priority : "normal";

  const collaborators = uniqueStrings(input.collaboratorEmails, true).filter((e) => e !== ownerEmail);

  return {
    name: cleanStr(input.name),
    code: cleanStr(input.code),
    industry: cleanStr(input.industry),
    status,
    priority,
    services: uniqueStrings(input.services),
    contactName: cleanStr(input.contactName),
    contactPhone: cleanStr(input.contactPhone),
    contactEmail: cleanStr(input.contactEmail).toLowerCase(),
    notes: cleanStr(input.notes),
    ownerEmail,
    ownerUid: ownerEmail === actorEmail ? (actor.uid ?? null) : null,
    ownerName: ownerProfile.name,
    collaboratorEmails: collaborators,
    linkedProjectIds: uniqueStrings(input.linkedProjectIds),
    clientPortalId: cleanStr(input.clientPortalId) || null,
    createdByUid: actor.uid ?? null,
    createdByEmail: actorEmail,
    createdByName: creatorProfile.name,
  };
}

export function buildProjectOwnershipSync(params: {
  accountId: string;
  ownerEmail: string;
  ownerName?: string | null;
  prevProjectIds?: string[] | null;
  nextProjectIds?: string[] | null;
}): ProjectOwnershipSyncResult {
  const cleanEmail = cleanStr(params.ownerEmail).toLowerCase();
  const ownerName = cleanStr(params.ownerName) || getAccountManagerProfile(cleanEmail).name;
  const prevSet = new Set(uniqueStrings(params.prevProjectIds));
  const nextIds = uniqueStrings(params.nextProjectIds);
  const nextSet = new Set(nextIds);

  const toLink = nextIds.map((projectId) => ({
    projectId,
    patch: {
      accountId: params.accountId,
      accountManagerEmail: cleanEmail,
      accountManagerName: ownerName,
    },
  }));

  const toUnlink: ProjectOwnershipSyncResult["toUnlink"] = [];
  for (const oldId of prevSet) {
    if (!nextSet.has(oldId)) {
      toUnlink.push({
        projectId: oldId,
        patch: {
          accountId: null,
          accountManagerEmail: null,
          accountManagerName: null,
        },
      });
    }
  }

  return { toLink, toUnlink };
}

export function buildProjectReassignSync(params: {
  accountId: string;
  linkedProjectIds?: string[] | null;
  projectsWithAccountId?: WorkspaceProjectLike[];
  newOwnerEmail: string;
  newOwnerName?: string | null;
}) {
  const cleanEmail = cleanStr(params.newOwnerEmail).toLowerCase();
  const ownerName = cleanStr(params.newOwnerName) || getAccountManagerProfile(cleanEmail).name;
  const idSet = new Set<string>(uniqueStrings(params.linkedProjectIds));
  for (const p of params.projectsWithAccountId ?? []) {
    if (p.accountId === params.accountId) idSet.add(p.id);
  }
  return Array.from(idSet).map((projectId) => ({
    projectId,
    patch: {
      accountId: params.accountId,
      accountManagerEmail: cleanEmail,
      accountManagerName: ownerName,
    },
  }));
}

export function findStaleAccountProjectLinks(params: {
  targetAccountId: string;
  nextProjectIds: string[];
  allAccounts: WorkspaceAccount[];
}): Array<{ accountId: string; ownerEmail: string; projectIdsToRemove: string[] }> {
  const claimed = new Set(uniqueStrings(params.nextProjectIds));
  if (claimed.size === 0) return [];
  const out: Array<{ accountId: string; ownerEmail: string; projectIdsToRemove: string[] }> = [];
  for (const acc of params.allAccounts) {
    if (acc.id === params.targetAccountId) continue;
    const overlapping = uniqueStrings(acc.linkedProjectIds).filter((pid) => claimed.has(pid));
    if (overlapping.length > 0) {
      out.push({
        accountId: acc.id,
        ownerEmail: cleanStr(acc.ownerEmail).toLowerCase(),
        projectIdsToRemove: overlapping,
      });
    }
  }
  return out;
}

export function getProjectsForAccount<P extends WorkspaceProjectLike>(
  account: WorkspaceAccount,
  projects: P[],
): P[] {
  const linked = new Set(account.linkedProjectIds ?? []);
  return projects.filter((p) => linked.has(p.id) || p.accountId === account.id);
}

export function getTasksForAccount<T extends WorkspaceTaskLike>(
  account: WorkspaceAccount,
  projects: WorkspaceProjectLike[],
  tasks: T[],
): T[] {
  const projectIds = new Set(getProjectsForAccount(account, projects).map((p) => p.id));
  return tasks.filter(
    (t) => t.accountId === account.id || (Boolean(t.projectId) && projectIds.has(String(t.projectId))),
  );
}

export function taskDueYmd(raw: WorkspaceTaskLike["dueDate"]): string | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const d = new Date(trimmed);
    return Number.isNaN(d.getTime()) ? null : cairoYmd(d);
  }
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : cairoYmd(raw);
  }
  if (typeof raw === "object" && typeof raw.toDate === "function") {
    const d = raw.toDate();
    return Number.isNaN(d.getTime()) ? null : cairoYmd(d);
  }
  return null;
}

export function isTaskOverdueYmd(task: WorkspaceTaskLike, todayYmd: string): boolean {
  if (task.status === "completed") return false;
  const due = taskDueYmd(task.dueDate);
  return Boolean(due && due < todayYmd);
}

function hasReadableLabel(v: string | null | undefined): boolean {
  const s = cleanStr(v);
  return s.length > 0 && /[A-Za-z0-9\u0600-\u06FF]/.test(s);
}

export function resolveDisplayClientLabel(
  clientName: string | null | undefined,
  projectName: string | null | undefined,
): string {
  if (hasReadableLabel(clientName)) return cleanStr(clientName);
  if (hasReadableLabel(projectName)) return cleanStr(projectName);
  return cleanStr(projectName) || cleanStr(clientName) || "Untitled Project";
}

export function computeAmWorkloads(params: {
  accounts: WorkspaceAccount[];
  projects: WorkspaceProjectLike[];
  tasks: WorkspaceTaskLike[];
  todayYmd: string;
  workers?: WorkerIdentityLike[] | null;
}): {
  workloads: AccountManagerWorkload[];
  unassignedProjects: WorkspaceProjectLike[];
} {
  const baseDirectory = getAccountManagerDirectory({ includeSuperAdmin: true });
  const profileByEmail = new Map<string, AccountManagerProfile>();
  for (const prof of baseDirectory) {
    profileByEmail.set(prof.email, prof);
  }
  // Include any legacy/extra ownerEmail found in Firestore docs
  for (const acc of params.accounts) {
    const email = cleanStr(acc.ownerEmail).toLowerCase();
    if (email && !profileByEmail.has(email)) {
      profileByEmail.set(email, getAccountManagerProfile(email, acc.ownerName));
    }
  }

  const allLinkedProjectIds = new Set<string>();
  for (const acc of params.accounts) {
    for (const pid of acc.linkedProjectIds ?? []) allLinkedProjectIds.add(pid);
  }

  const unassignedProjects = params.projects.filter(
    (p) => !p.accountId && !cleanStr(p.accountManagerEmail) && !allLinkedProjectIds.has(p.id),
  );

  // Pre-resolve canonical task assigners once across all tasks
  const resolvedByTaskId = new Map<string, ReturnType<typeof resolveTaskAssigner>>();
  for (const t of params.tasks) {
    resolvedByTaskId.set(t.id, resolveTaskAssigner(t, params.workers));
  }

  const workloads: AccountManagerWorkload[] = [];
  for (const profile of profileByEmail.values()) {
    const ownedAccounts = params.accounts.filter(
      (a) => cleanStr(a.ownerEmail).toLowerCase() === profile.email,
    );
    const activeAccountsCount = ownedAccounts.filter((a) => a.status !== "archived").length;

    const projectIdSet = new Set<string>();
    for (const acc of ownedAccounts) {
      for (const p of getProjectsForAccount(acc, params.projects)) projectIdSet.add(p.id);
    }
    for (const p of params.projects) {
      if (cleanStr(p.accountManagerEmail).toLowerCase() === profile.email) {
        projectIdSet.add(p.id);
      }
    }

    const accountIdSet = new Set(ownedAccounts.map((a) => a.id));
    let tasksAssignedByCount = 0;
    let openTasksCount = 0;
    let pendingReviewCount = 0;
    let overdueTasksCount = 0;
    let completedTasksCount = 0;

    for (const t of params.tasks) {
      const resolved = resolvedByTaskId.get(t.id);
      const assignedByThisAm =
        Boolean(resolved && !resolved.isLegacy) &&
        (resolved!.key === profile.email || resolved!.email === profile.email);
      if (assignedByThisAm) {
        tasksAssignedByCount++;
      }

      const belongsToAm =
        assignedByThisAm ||
        (Boolean(t.accountId) && accountIdSet.has(String(t.accountId))) ||
        (Boolean(t.projectId) && projectIdSet.has(String(t.projectId)));
      if (!belongsToAm) continue;

      if (t.status === "completed") {
        completedTasksCount++;
      } else {
        openTasksCount++;
        if (t.status === "pending-approval") pendingReviewCount++;
        if (isTaskOverdueYmd(t, params.todayYmd)) overdueTasksCount++;
      }
    }

    workloads.push({
      profile,
      ownedAccounts,
      activeAccountsCount,
      linkedProjectsCount: projectIdSet.size,
      tasksAssignedByCount,
      openTasksCount,
      pendingReviewCount,
      overdueTasksCount,
      completedTasksCount,
    });
  }

  return { workloads, unassignedProjects };
}

export function discoverUnassignedClients(
  accounts: WorkspaceAccount[],
  projects: WorkspaceProjectLike[],
  tasks: WorkspaceTaskLike[],
): UnassignedClientSuggestion[] {
  const linkedProjectIds = new Set<string>();
  for (const acc of accounts) {
    for (const pid of acc.linkedProjectIds ?? []) linkedProjectIds.add(pid);
  }

  const unassignedProjects = projects.filter(
    (p) => !p.accountId && !cleanStr(p.accountManagerEmail) && !linkedProjectIds.has(p.id),
  );

  const byClient = new Map<string, UnassignedClientSuggestion>();

  for (const p of unassignedProjects) {
    const label = resolveDisplayClientLabel(p.clientName, p.name);
    if (!label) continue;
    const key = label.toLowerCase();
    const existing = byClient.get(key) ?? {
      clientName: label,
      projectIds: [],
      projectNames: [],
      openTasksCount: 0,
      projects: [],
    };
    const pOpenTasks = tasks.filter((t) => t.projectId === p.id && t.status !== "completed").length;
    existing.projectIds.push(p.id);
    existing.projectNames.push(p.name);
    existing.openTasksCount += pOpenTasks;
    existing.projects.push({
      id: p.id,
      name: cleanStr(p.name) || "Untitled Project",
      clientName: hasReadableLabel(p.clientName) ? cleanStr(p.clientName) : "",
      openTasksCount: pOpenTasks,
    });
    byClient.set(key, existing);
  }

  return Array.from(byClient.values()).sort(
    (a, b) =>
      b.openTasksCount - a.openTasksCount ||
      b.projectIds.length - a.projectIds.length ||
      a.clientName.localeCompare(b.clientName),
  );
}

export function summarizeTaskAssigners(
  tasks: WorkspaceTaskLike[],
  workers?: WorkerIdentityLike[] | null,
): TaskAssignerSummary[] {
  const map = new Map<string, TaskAssignerSummary>();

  for (const t of tasks) {
    const resolved = resolveTaskAssigner(t, workers);
    const key = resolved.key;
    const email = resolved.email;
    const name = resolved.label;
    const role = resolved.role || (resolved.isLegacy ? "legacy" : "admin");

    const cur = map.get(key) ?? {
      key,
      email,
      name,
      role,
      isLegacy: resolved.isLegacy,
      count: 0,
      openCount: 0,
      pendingReviewCount: 0,
      completedCount: 0,
    };
    cur.count += 1;
    if (t.status === "completed") cur.completedCount += 1;
    else {
      cur.openCount += 1;
      if (t.status === "pending-approval") cur.pendingReviewCount += 1;
    }
    map.set(key, cur);
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.key === LEGACY_ASSIGNER_KEY && b.key !== LEGACY_ASSIGNER_KEY) return 1;
    if (b.key === LEGACY_ASSIGNER_KEY && a.key !== LEGACY_ASSIGNER_KEY) return -1;
    return b.count - a.count || a.name.localeCompare(b.name);
  });
}

export const ACCOUNT_STATUS_CONFIG: Record<
  WorkspaceAccountStatus,
  { label: string; badge: string; dot: string }
> = {
  active: {
    label: "Active",
    badge: "bg-emerald-50 text-emerald-700 border-emerald-200",
    dot: "bg-emerald-500",
  },
  onboarding: {
    label: "Onboarding",
    badge: "bg-sky-50 text-sky-700 border-sky-200",
    dot: "bg-sky-500",
  },
  paused: {
    label: "Paused",
    badge: "bg-amber-50 text-amber-800 border-amber-200",
    dot: "bg-amber-500",
  },
  archived: {
    label: "Archived",
    badge: "bg-zinc-100 text-zinc-600 border-zinc-200",
    dot: "bg-zinc-400",
  },
};

export const ACCOUNT_PRIORITY_CONFIG: Record<
  WorkspaceAccountPriority,
  { label: string; badge: string }
> = {
  high: {
    label: "High Priority",
    badge: "bg-red-50 text-red-700 border-red-200 font-semibold",
  },
  normal: {
    label: "Normal",
    badge: "bg-zinc-50 text-zinc-700 border-zinc-200",
  },
  low: {
    label: "Low",
    badge: "bg-zinc-50 text-zinc-500 border-zinc-200",
  },
};
