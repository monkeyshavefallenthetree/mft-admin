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
  accountIds?: string[] | null;
  accountManagerEmail?: string | null;
  accountManagerEmails?: string[] | null;
  accountManagerName?: string | null;
  accountManagerNames?: string[] | null;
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
  sharedAccountsCount: number;
  sharedProjectsCount: number;
  tasksAssignedByCount: number;
  openTasksCount: number;
  pendingReviewCount: number;
  overdueTasksCount: number;
  completedTasksCount: number;
}

export type SharedMatchReason = "same_account_name" | "shared_projects" | "both";

export interface SharedAccountSummary {
  key: string;
  displayName: string;
  ownerEmails: string[];
  accounts: WorkspaceAccount[];
  projects: WorkspaceProjectLike[];
  sharedProjectIds: string[];
  openTasksCount: number;
  tasksByAm: Record<string, number>;
  matchReason: SharedMatchReason;
}

export interface ProjectCoOwnershipPatch {
  accountId: string | null;
  accountIds: string[];
  accountManagerEmail: string | null;
  accountManagerEmails: string[];
  accountManagerName: string | null;
  accountManagerNames: string[];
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

function cleanStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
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

export function getProjectAccountIds(
  project: Pick<WorkspaceProjectLike, "id" | "accountId" | "accountIds">,
  accounts?: WorkspaceAccount[] | null,
): string[] {
  const raw: string[] = [];
  if (Array.isArray(project.accountIds)) raw.push(...project.accountIds);
  if (project.accountId) raw.push(project.accountId);
  if (Array.isArray(accounts)) {
    for (const acc of accounts) {
      if (Array.isArray(acc.linkedProjectIds) && acc.linkedProjectIds.includes(project.id)) {
        raw.push(acc.id);
      }
    }
  }
  return uniqueStrings(raw);
}

export function getProjectAmEmails(
  project: Pick<
    WorkspaceProjectLike,
    "id" | "accountId" | "accountIds" | "accountManagerEmail" | "accountManagerEmails"
  >,
  accounts?: WorkspaceAccount[] | null,
): string[] {
  const raw: string[] = [];
  if (Array.isArray(project.accountManagerEmails)) {
    raw.push(...project.accountManagerEmails);
  }
  if (project.accountManagerEmail) {
    raw.push(project.accountManagerEmail);
  }
  if (Array.isArray(accounts)) {
    const accIds = new Set(getProjectAccountIds(project, accounts));
    for (const acc of accounts) {
      if (accIds.has(acc.id) && acc.ownerEmail) {
        raw.push(acc.ownerEmail);
      }
    }
  }
  return uniqueStrings(raw, true);
}

export function getProjectAmProfiles(
  project: Pick<
    WorkspaceProjectLike,
    "id" | "accountId" | "accountIds" | "accountManagerEmail" | "accountManagerEmails" | "accountManagerName" | "accountManagerNames"
  >,
  accounts?: WorkspaceAccount[] | null,
): AccountManagerProfile[] {
  return getProjectAmEmails(project, accounts).map((email) => getAccountManagerProfile(email));
}

export function isProjectManagedByAm(
  project: Pick<
    WorkspaceProjectLike,
    "id" | "accountId" | "accountIds" | "accountManagerEmail" | "accountManagerEmails"
  >,
  email: string | null | undefined,
  ownedAccountIds?: Set<string> | null,
): boolean {
  const cleanEmail = cleanStr(email).toLowerCase();
  if (!cleanEmail) return false;
  if (getProjectAmEmails(project).includes(cleanEmail)) return true;
  if (ownedAccountIds && ownedAccountIds.size > 0) {
    for (const aid of getProjectAccountIds(project)) {
      if (ownedAccountIds.has(aid)) return true;
    }
  }
  return false;
}

export function isSoleProjectOwner(
  project: Pick<
    WorkspaceProjectLike,
    "id" | "accountId" | "accountIds" | "accountManagerEmail" | "accountManagerEmails"
  >,
  email: string | null | undefined,
  ownedAccountIds?: Set<string> | null,
): boolean {
  const cleanEmail = cleanStr(email).toLowerCase();
  if (!cleanEmail) return false;
  if (!isProjectManagedByAm(project, cleanEmail, ownedAccountIds)) return false;
  const others = getProjectAmEmails(project).filter((e) => e !== cleanEmail);
  return others.length === 0;
}

export function isProjectShared(
  project: Pick<
    WorkspaceProjectLike,
    "id" | "accountId" | "accountIds" | "accountManagerEmail" | "accountManagerEmails"
  >,
  accounts?: WorkspaceAccount[] | null,
): boolean {
  return getProjectAmEmails(project, accounts).length >= 2;
}

/**
 * Computes an additive/non-destructive co-ownership patch for a project document,
 * preserving every other AM and accountId while keeping legacy single fields synced.
 */
export function buildProjectCoOwnershipPatch(
  existing: Pick<
    WorkspaceProjectLike,
    "id" | "accountId" | "accountIds" | "accountManagerEmail" | "accountManagerEmails"
  > | null | undefined,
  ops: {
    addEmails?: string[];
    removeEmails?: string[];
    setEmails?: string[];
    addAccountIds?: string[];
    removeAccountIds?: string[];
    setAccountIds?: string[];
  },
): ProjectCoOwnershipPatch {
  let emails = ops.setEmails
    ? uniqueStrings(ops.setEmails, true)
    : existing
      ? getProjectAmEmails(existing)
      : [];
  if (ops.addEmails?.length) {
    emails = uniqueStrings([...emails, ...ops.addEmails], true);
  }
  if (ops.removeEmails?.length) {
    const rm = new Set(uniqueStrings(ops.removeEmails, true));
    emails = emails.filter((e) => !rm.has(e));
  }

  let accIds = ops.setAccountIds
    ? uniqueStrings(ops.setAccountIds)
    : existing
      ? getProjectAccountIds(existing)
      : [];
  if (ops.addAccountIds?.length) {
    accIds = uniqueStrings([...accIds, ...ops.addAccountIds]);
  }
  if (ops.removeAccountIds?.length) {
    const rm = new Set(uniqueStrings(ops.removeAccountIds));
    accIds = accIds.filter((id) => !rm.has(id));
  }

  const names = emails.map((e) => getAccountManagerProfile(e).name);
  return {
    accountId: accIds[0] ?? null,
    accountIds: accIds,
    accountManagerEmail: emails[0] ?? null,
    accountManagerEmails: emails,
    accountManagerName: names[0] ?? null,
    accountManagerNames: names,
  };
}

export interface ProjectEditOwnershipSyncResult {
  shouldWriteOwnership: boolean;
  patch: ProjectCoOwnershipPatch;
  accountIdsToLink: string[];
  accountIdsToUnlink: string[];
}

/**
 * Pure, co-ownership-safe diff for editing an existing project via `ProjectModalForm`.
 * - Super Admin: preserves ALL remaining co-owning AMs & their `accountIds`; unchecking an AM
 *   drops only that AM's `accountId(s)`; changing the primary account dropdown swaps only the
 *   previous primary `accountId` without unlinking other co-owning AMs.
 * - Account Manager (`!isSuperAdmin`): preserves all other AMs & their `accountIds`; only links/unlinks
 *   THIS AM's own `workspaceAccounts`, gated by `alreadyMine || canChooseProjects`.
 * - Emits exact `accountIdsToLink` / `accountIdsToUnlink` diffs so `workspaceAccounts.linkedProjectIds`
 *   never diverges from `projects.accountIds`.
 */
export function computeProjectEditOwnershipSync(params: {
  existingProject: Pick<
    WorkspaceProjectLike,
    "id" | "accountId" | "accountIds" | "accountManagerEmail" | "accountManagerEmails"
  >;
  isSuperAdmin: boolean;
  actorEmail: string;
  canChooseProjects: boolean;
  requestedAccountId?: string | null;
  requestedAmEmails?: string[] | null;
  requestedAmEmail?: string | null;
  allAccounts: WorkspaceAccount[];
}): ProjectEditOwnershipSyncResult {
  const { existingProject, isSuperAdmin, allAccounts } = params;
  const cleanActorEmail = cleanStr(params.actorEmail).toLowerCase();
  const accById = new Map<string, WorkspaceAccount>();
  const ownedAccountIdSet = new Set<string>();
  for (const acc of allAccounts) {
    accById.set(acc.id, acc);
    if (cleanStr(acc.ownerEmail).toLowerCase() === cleanActorEmail) {
      ownedAccountIdSet.add(acc.id);
    }
  }
  const canSyncAccount = (acc: WorkspaceAccount | null | undefined) =>
    Boolean(
      acc && (isSuperAdmin || cleanStr(acc.ownerEmail).toLowerCase() === cleanActorEmail),
    );

  const requestedAcc = params.requestedAccountId
    ? accById.get(params.requestedAccountId) ?? null
    : null;
  const allowedAccount = canSyncAccount(requestedAcc) ? requestedAcc : null;

  const existingAccountIds = getProjectAccountIds(existingProject, allAccounts);
  const prevAccountIdSet = new Set(existingAccountIds);

  if (isSuperAdmin) {
    const rawRequestedEmails = [
      ...(params.requestedAmEmails ?? []),
      ...(params.requestedAmEmail && !params.requestedAmEmails ? [params.requestedAmEmail] : []),
      ...(allowedAccount?.ownerEmail ? [allowedAccount.ownerEmail] : []),
    ];
    const nextAmEmails = uniqueStrings(rawRequestedEmails, true);
    const nextAmEmailSet = new Set(nextAmEmails);

    const removeSet = new Set<string>();
    for (const accId of existingAccountIds) {
      const acc = accById.get(accId);
      const owner = cleanStr(acc?.ownerEmail).toLowerCase();
      // (a) Drop any accountId whose owner AM was unchecked / removed from nextAmEmails
      if (owner && !nextAmEmailSet.has(owner)) {
        removeSet.add(accId);
      }
    }
    // (b) If the primary `accountId` selected in the dropdown changed or was cleared, drop the old primary
    if (
      existingProject.accountId &&
      existingProject.accountId !== (allowedAccount?.id ?? null)
    ) {
      removeSet.add(existingProject.accountId);
    }

    const nextAccIds = uniqueStrings([
      ...existingAccountIds.filter((id) => !removeSet.has(id)),
      ...(allowedAccount ? [allowedAccount.id] : []),
    ]);

    const patch = buildProjectCoOwnershipPatch(existingProject, {
      setEmails: nextAmEmails,
      setAccountIds: nextAccIds,
    });
    const nextAccountIdSet = new Set(patch.accountIds);

    const accountIdsToUnlink = existingAccountIds.filter(
      (id) => !nextAccountIdSet.has(id) && canSyncAccount(accById.get(id)),
    );
    const accountIdsToLink = patch.accountIds.filter((id) => {
      const acc = accById.get(id);
      if (!canSyncAccount(acc)) return false;
      const alreadyLinked = Array.isArray(acc!.linkedProjectIds)
        ? acc!.linkedProjectIds.includes(existingProject.id)
        : false;
      return !prevAccountIdSet.has(id) || !alreadyLinked;
    });

    return {
      shouldWriteOwnership: true,
      patch,
      accountIdsToLink,
      accountIdsToUnlink,
    };
  }

  // Account Manager edit: preserve ALL other AMs & their accountIds!
  const alreadyMine = isProjectManagedByAm(existingProject, cleanActorEmail, ownedAccountIdSet);
  const myPreviousOwnedAccountIds = existingAccountIds.filter((id) => ownedAccountIdSet.has(id));
  const removedMine = myPreviousOwnedAccountIds.filter((id) => id !== allowedAccount?.id);
  const shouldAddSelf = Boolean(allowedAccount) && (alreadyMine || params.canChooseProjects);
  const shouldWriteOwnership = shouldAddSelf || removedMine.length > 0;

  const patch = buildProjectCoOwnershipPatch(existingProject, {
    addEmails: shouldAddSelf && cleanActorEmail ? [cleanActorEmail] : [],
    addAccountIds: shouldAddSelf && allowedAccount ? [allowedAccount.id] : [],
    removeAccountIds: removedMine,
  });

  const effectiveNextAccountIds = shouldWriteOwnership ? patch.accountIds : existingAccountIds;
  const nextAccountIdSet = new Set(effectiveNextAccountIds);

  const accountIdsToUnlink = myPreviousOwnedAccountIds.filter((id) => !nextAccountIdSet.has(id));
  const accountIdsToLink =
    shouldWriteOwnership &&
    allowedAccount &&
    nextAccountIdSet.has(allowedAccount.id) &&
    (!prevAccountIdSet.has(allowedAccount.id) ||
      !(
        Array.isArray(allowedAccount.linkedProjectIds) &&
        allowedAccount.linkedProjectIds.includes(existingProject.id)
      ))
      ? [allowedAccount.id]
      : [];

  return {
    shouldWriteOwnership,
    patch,
    accountIdsToLink,
    accountIdsToUnlink,
  };
}

export function findStaleAccountProjectLinks(params: {
  targetAccountId: string;
  targetOwnerEmail?: string | null;
  nextProjectIds: string[];
  allAccounts: WorkspaceAccount[];
}): Array<{ accountId: string; ownerEmail: string; projectIdsToRemove: string[] }> {
  const claimed = new Set(uniqueStrings(params.nextProjectIds));
  if (claimed.size === 0) return [];

  // Multi-AM co-ownership: NEVER strip a project from ANOTHER Account Manager's workspaceAccount!
  // Only deduplicate across the SAME owner's own accounts.
  const targetAcc = params.allAccounts.find((a) => a.id === params.targetAccountId);
  const resolvedOwnerEmail = cleanStr(params.targetOwnerEmail ?? targetAcc?.ownerEmail).toLowerCase();
  if (!resolvedOwnerEmail) return [];

  const out: Array<{ accountId: string; ownerEmail: string; projectIdsToRemove: string[] }> = [];
  for (const acc of params.allAccounts) {
    if (acc.id === params.targetAccountId) continue;
    const accOwner = cleanStr(acc.ownerEmail).toLowerCase();
    if (accOwner !== resolvedOwnerEmail) continue;
    const overlapping = uniqueStrings(acc.linkedProjectIds).filter((pid) => claimed.has(pid));
    if (overlapping.length > 0) {
      out.push({
        accountId: acc.id,
        ownerEmail: accOwner,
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
  return projects.filter(
    (p) =>
      linked.has(p.id) ||
      p.accountId === account.id ||
      (Array.isArray(p.accountIds) && p.accountIds.includes(account.id)),
  );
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

function normalizeAccountMatchName(name: string | null | undefined): string {
  return cleanStr(name)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[^a-z0-9\u0600-\u06FF]+|[^a-z0-9\u0600-\u06FF]+$/g, "");
}

/**
 * Detects every account / project where 2+ distinct Account Managers work together,
 * matched by normalized account name (e.g. Doaa "Silk Meadow" + Gloria "Silk meadow"),
 * shared linked project(s), or multi-AM project `accountManagerEmails`.
 */
export function computeSharedAccountsAndProjects(params: {
  accounts: WorkspaceAccount[];
  projects: WorkspaceProjectLike[];
  tasks: WorkspaceTaskLike[];
  workers?: WorkerIdentityLike[] | null;
}): {
  sharedAccounts: SharedAccountSummary[];
  sharedProjects: WorkspaceProjectLike[];
} {
  const { accounts, projects, tasks, workers } = params;
  const projectById = new Map<string, WorkspaceProjectLike>();
  for (const p of projects) projectById.set(p.id, p);

  const sharedProjects = projects.filter((p) => isProjectShared(p, accounts));
  const sharedProjectIdSet = new Set(sharedProjects.map((p) => p.id));

  // Pre-resolve canonical task assigners once
  const resolvedByTaskId = new Map<string, ReturnType<typeof resolveTaskAssigner>>();
  for (const t of tasks) {
    resolvedByTaskId.set(t.id, resolveTaskAssigner(t, workers));
  }

  // Union-Find over workspaceAccounts
  const parent = accounts.map((_, idx) => idx);
  const find = (x: number): number => {
    let cur = x;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]];
      cur = parent[cur];
    }
    return cur;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  // Track reasons why accounts connect
  const accountIdxByNormName = new Map<string, number[]>();
  const accountIdxByProjectId = new Map<string, number[]>();

  for (let i = 0; i < accounts.length; i++) {
    const acc = accounts[i];
    const norm = normalizeAccountMatchName(acc.name);
    if (norm) {
      const list = accountIdxByNormName.get(norm) ?? [];
      list.push(i);
      accountIdxByNormName.set(norm, list);
    }
    const linked = getProjectsForAccount(acc, projects);
    for (const p of linked) {
      const list = accountIdxByProjectId.get(p.id) ?? [];
      list.push(i);
      accountIdxByProjectId.set(p.id, list);
    }
  }

  for (const indices of accountIdxByNormName.values()) {
    if (indices.length < 2) continue;
    const distinctOwners = new Set(indices.map((idx) => cleanStr(accounts[idx].ownerEmail).toLowerCase()).filter(Boolean));
    if (distinctOwners.size < 2) continue;
    for (let k = 1; k < indices.length; k++) union(indices[0], indices[k]);
  }

  for (const indices of accountIdxByProjectId.values()) {
    if (indices.length < 2) continue;
    for (let k = 1; k < indices.length; k++) union(indices[0], indices[k]);
  }

  const groups = new Map<number, number[]>();
  for (let i = 0; i < accounts.length; i++) {
    const root = find(i);
    const list = groups.get(root) ?? [];
    list.push(i);
    groups.set(root, list);
  }

  const coveredSharedProjectIds = new Set<string>();
  const sharedAccounts: SharedAccountSummary[] = [];

  for (const indices of groups.values()) {
    const groupAccounts = indices.map((idx) => accounts[idx]);
    const groupProjectMap = new Map<string, WorkspaceProjectLike>();
    const ownerEmailSet = new Set<string>();

    for (const acc of groupAccounts) {
      const owner = cleanStr(acc.ownerEmail).toLowerCase();
      if (owner) ownerEmailSet.add(owner);
      for (const p of getProjectsForAccount(acc, projects)) {
        groupProjectMap.set(p.id, p);
        for (const amEmail of getProjectAmEmails(p, accounts)) {
          ownerEmailSet.add(amEmail);
        }
      }
    }

    if (ownerEmailSet.size < 2) continue;

    // Determine matchReason
    const namesByOwner = new Map<string, Set<string>>();
    for (const acc of groupAccounts) {
      const norm = normalizeAccountMatchName(acc.name);
      const owner = cleanStr(acc.ownerEmail).toLowerCase();
      if (!norm || !owner) continue;
      const set = namesByOwner.get(norm) ?? new Set<string>();
      set.add(owner);
      namesByOwner.set(norm, set);
    }
    const hasSameNameMatch = Array.from(namesByOwner.values()).some((owners) => owners.size >= 2);
    const groupProjects = Array.from(groupProjectMap.values());
    const groupSharedProjIds = groupProjects
      .filter((p) => sharedProjectIdSet.has(p.id))
      .map((p) => p.id);
    for (const pid of groupSharedProjIds) coveredSharedProjectIds.add(pid);
    const hasSharedProjectMatch = groupSharedProjIds.length > 0;

    const matchReason: SharedMatchReason =
      hasSameNameMatch && hasSharedProjectMatch
        ? "both"
        : hasSameNameMatch
          ? "same_account_name"
          : "shared_projects";

    const groupAccountIdSet = new Set(groupAccounts.map((a) => a.id));
    const groupProjectIdSet = new Set(groupProjects.map((p) => p.id));
    let openTasksCount = 0;
    const tasksByAm: Record<string, number> = {};
    for (const ownerEmail of ownerEmailSet) tasksByAm[ownerEmail] = 0;

    for (const t of tasks) {
      const belongs =
        (Boolean(t.accountId) && groupAccountIdSet.has(String(t.accountId))) ||
        (Boolean(t.projectId) && groupProjectIdSet.has(String(t.projectId)));
      if (!belongs) continue;
      if (t.status !== "completed") openTasksCount++;
      const resolved = resolvedByTaskId.get(t.id);
      if (resolved && !resolved.isLegacy && resolved.email && ownerEmailSet.has(resolved.email)) {
        tasksByAm[resolved.email] = (tasksByAm[resolved.email] ?? 0) + 1;
      }
    }

    const sortedOwners = Array.from(ownerEmailSet).sort();
    const displayName = groupAccounts[0]?.name || groupProjects[0]?.name || "Shared Account";
    sharedAccounts.push({
      key: `shared_acc:${groupAccounts.map((a) => a.id).sort().join("+")}`,
      displayName,
      ownerEmails: sortedOwners,
      accounts: groupAccounts,
      projects: groupProjects,
      sharedProjectIds: groupSharedProjIds,
      openTasksCount,
      tasksByAm,
      matchReason,
    });
  }

  // Add any shared projects not already covered by an account cluster (grouped by display client label)
  const uncoveredByClient = new Map<string, WorkspaceProjectLike[]>();
  for (const p of sharedProjects) {
    if (coveredSharedProjectIds.has(p.id)) continue;
    const label = resolveDisplayClientLabel(p.clientName, p.name);
    const k = normalizeAccountMatchName(label) || p.id;
    const list = uncoveredByClient.get(k) ?? [];
    list.push(p);
    uncoveredByClient.set(k, list);
  }

  for (const [k, projList] of uncoveredByClient.entries()) {
    const ownerEmailSet = new Set<string>();
    for (const p of projList) {
      for (const e of getProjectAmEmails(p, accounts)) ownerEmailSet.add(e);
    }
    if (ownerEmailSet.size < 2) continue;
    const projIdSet = new Set(projList.map((p) => p.id));
    let openTasksCount = 0;
    const tasksByAm: Record<string, number> = {};
    for (const ownerEmail of ownerEmailSet) tasksByAm[ownerEmail] = 0;

    for (const t of tasks) {
      if (!t.projectId || !projIdSet.has(String(t.projectId))) continue;
      if (t.status !== "completed") openTasksCount++;
      const resolved = resolvedByTaskId.get(t.id);
      if (resolved && !resolved.isLegacy && resolved.email && ownerEmailSet.has(resolved.email)) {
        tasksByAm[resolved.email] = (tasksByAm[resolved.email] ?? 0) + 1;
      }
    }

    const displayName = resolveDisplayClientLabel(projList[0].clientName, projList[0].name);
    sharedAccounts.push({
      key: `shared_proj:${k}`,
      displayName,
      ownerEmails: Array.from(ownerEmailSet).sort(),
      accounts: [],
      projects: projList,
      sharedProjectIds: projList.map((p) => p.id),
      openTasksCount,
      tasksByAm,
      matchReason: "shared_projects",
    });
  }

  sharedAccounts.sort(
    (a, b) =>
      b.sharedProjectIds.length - a.sharedProjectIds.length ||
      b.openTasksCount - a.openTasksCount ||
      a.displayName.localeCompare(b.displayName),
  );

  return { sharedAccounts, sharedProjects };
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
  sharedAccounts: SharedAccountSummary[];
  sharedProjects: WorkspaceProjectLike[];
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

  const unassignedProjects = params.projects.filter(
    (p) =>
      getProjectAmEmails(p, params.accounts).length === 0 &&
      getProjectAccountIds(p, params.accounts).length === 0,
  );

  const { sharedAccounts, sharedProjects } = computeSharedAccountsAndProjects({
    accounts: params.accounts,
    projects: params.projects,
    tasks: params.tasks,
    workers: params.workers,
  });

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
    const accountIdSet = new Set(ownedAccounts.map((a) => a.id));

    const projectIdSet = new Set<string>();
    for (const acc of ownedAccounts) {
      for (const p of getProjectsForAccount(acc, params.projects)) projectIdSet.add(p.id);
    }
    for (const p of params.projects) {
      if (isProjectManagedByAm(p, profile.email, accountIdSet)) {
        projectIdSet.add(p.id);
      }
    }

    const sharedAccountsCount = sharedAccounts.filter((s) =>
      s.ownerEmails.includes(profile.email),
    ).length;
    const sharedProjectsCount = sharedProjects.filter((p) =>
      projectIdSet.has(p.id),
    ).length;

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
      sharedAccountsCount,
      sharedProjectsCount,
      tasksAssignedByCount,
      openTasksCount,
      pendingReviewCount,
      overdueTasksCount,
      completedTasksCount,
    });
  }

  return { workloads, unassignedProjects, sharedAccounts, sharedProjects };
}

export function discoverUnassignedClients(
  accounts: WorkspaceAccount[],
  projects: WorkspaceProjectLike[],
  tasks: WorkspaceTaskLike[],
): UnassignedClientSuggestion[] {
  const unassignedProjects = projects.filter(
    (p) =>
      getProjectAmEmails(p, accounts).length === 0 &&
      getProjectAccountIds(p, accounts).length === 0,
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
