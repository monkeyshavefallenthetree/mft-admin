"use client";

import {
  addDoc,
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import { logActivity } from "./activity";
import { getAccountManagerProfile } from "./nav";
import {
  WORKSPACE_ACCOUNTS_COLLECTION,
  buildProjectCoOwnershipPatch,
  findStaleAccountProjectLinks,
  getProjectAccountIds,
  normalizeWorkspaceAccountInput,
  type WorkspaceAccount,
  type WorkspaceAccountFormInput,
  type WorkspaceProjectLike,
} from "./workspace";
import {
  WORKSPACE_SETTINGS_COLLECTION,
  WORKSPACE_SETTINGS_DOC_ID,
  normalizeWorkspaceSettings,
  type WorkspaceSettings,
} from "./workspaceSettings";

function projectLookupMap(projects?: WorkspaceProjectLike[]): Map<string, WorkspaceProjectLike> {
  const map = new Map<string, WorkspaceProjectLike>();
  for (const p of projects ?? []) map.set(p.id, p);
  return map;
}

export async function createWorkspaceAccount(
  input: WorkspaceAccountFormInput,
  actor: { uid?: string | null; email?: string | null; name?: string | null; isSuperAdmin: boolean },
  allAccounts: WorkspaceAccount[] = [],
  allProjects: WorkspaceProjectLike[] = [],
): Promise<string> {
  const payload = normalizeWorkspaceAccountInput(input, actor);
  if (!payload.name) throw new Error("Account name is required.");

  const ref = await addDoc(collection(db, WORKSPACE_ACCOUNTS_COLLECTION), {
    ...payload,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  if (payload.linkedProjectIds && payload.linkedProjectIds.length > 0) {
    const byId = projectLookupMap(allProjects);
    const staleLinks = findStaleAccountProjectLinks({
      targetAccountId: ref.id,
      targetOwnerEmail: payload.ownerEmail,
      nextProjectIds: payload.linkedProjectIds,
      allAccounts,
    });
    const staleAccountIdsByProject = new Map<string, string[]>();
    for (const stale of staleLinks) {
      for (const pid of stale.projectIdsToRemove) {
        const list = staleAccountIdsByProject.get(pid) ?? [];
        list.push(stale.accountId);
        staleAccountIdsByProject.set(pid, list);
      }
    }

    const actorEmail = (actor.email ?? "").trim().toLowerCase();
    const batch = writeBatch(db);
    for (const projectId of payload.linkedProjectIds) {
      const existingProj = byId.get(projectId) ?? { id: projectId, name: "" };
      const patch = buildProjectCoOwnershipPatch(existingProj, {
        addEmails: [payload.ownerEmail],
        addAccountIds: [ref.id],
        removeAccountIds: staleAccountIdsByProject.get(projectId) ?? [],
      });
      batch.update(doc(db, "projects", projectId), {
        ...patch,
        updatedAt: serverTimestamp(),
      });
    }
    for (const stale of staleLinks) {
      if (actor.isSuperAdmin || stale.ownerEmail === actorEmail) {
        batch.update(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, stale.accountId), {
          linkedProjectIds: arrayRemove(...stale.projectIdsToRemove),
          updatedAt: serverTimestamp(),
        });
      }
    }
    await batch.commit();
  }

  void logActivity({
    action: "created",
    entity: "workspace",
    entityId: ref.id,
    label: payload.name,
    detail: `Owner: ${payload.ownerName} (${payload.ownerEmail})${payload.linkedProjectIds?.length ? ` · ${payload.linkedProjectIds.length} linked project(s)` : ""}`,
  });

  return ref.id;
}

export async function updateWorkspaceAccount(
  existing: WorkspaceAccount,
  input: WorkspaceAccountFormInput,
  actor: { uid?: string | null; email?: string | null; name?: string | null; isSuperAdmin: boolean },
  allAccounts: WorkspaceAccount[] = [],
  allProjects: WorkspaceProjectLike[] = [],
): Promise<void> {
  const existingOwnerEmail = (existing.ownerEmail || "").trim().toLowerCase();
  const normalized = normalizeWorkspaceAccountInput(
    {
      ...input,
      ownerEmail: actor.isSuperAdmin ? (input.ownerEmail || existingOwnerEmail) : existingOwnerEmail,
    },
    actor,
  );
  if (!normalized.name) throw new Error("Account name is required.");

  const ownerEmail = actor.isSuperAdmin ? normalized.ownerEmail : existingOwnerEmail;
  const ownerName = getAccountManagerProfile(ownerEmail).name;
  const ownerChanged = ownerEmail !== existingOwnerEmail;
  const prevLinked = Array.from(new Set((existing.linkedProjectIds ?? []).filter(Boolean)));
  const nextLinked = Array.from(new Set((normalized.linkedProjectIds ?? []).filter(Boolean)));
  const nextSet = new Set(nextLinked);
  const removedProjectIds = prevLinked.filter((pid) => !nextSet.has(pid));

  await updateDoc(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, existing.id), {
    name: normalized.name,
    code: normalized.code ?? "",
    industry: normalized.industry ?? "",
    status: normalized.status,
    priority: normalized.priority,
    services: normalized.services ?? [],
    contactName: normalized.contactName ?? "",
    contactPhone: normalized.contactPhone ?? "",
    contactEmail: normalized.contactEmail ?? "",
    notes: normalized.notes ?? "",
    ownerEmail,
    ownerName,
    ...(ownerChanged ? { ownerUid: null } : {}),
    collaboratorEmails: normalized.collaboratorEmails ?? [],
    linkedProjectIds: nextLinked,
    clientPortalId: normalized.clientPortalId ?? null,
    updatedAt: serverTimestamp(),
  });

  // Deduplicate ONLY across the SAME owner's other accounts (never steal from another AM!)
  const staleLinks = findStaleAccountProjectLinks({
    targetAccountId: existing.id,
    targetOwnerEmail: ownerEmail,
    nextProjectIds: nextLinked,
    allAccounts,
  });
  const actorEmail = (actor.email ?? "").trim().toLowerCase();
  const permittedStale = staleLinks.filter(
    (s) => actor.isSuperAdmin || s.ownerEmail === actorEmail,
  );
  const staleAccountIdsByProject = new Map<string, string[]>();
  for (const stale of permittedStale) {
    for (const pid of stale.projectIdsToRemove) {
      const list = staleAccountIdsByProject.get(pid) ?? [];
      list.push(stale.accountId);
      staleAccountIdsByProject.set(pid, list);
    }
  }

  const byId = projectLookupMap(allProjects);
  const otherAccountsOfOwner = allAccounts.filter(
    (a) => a.id !== existing.id && (a.ownerEmail || "").trim().toLowerCase() === ownerEmail,
  );

  if (nextLinked.length > 0 || removedProjectIds.length > 0 || permittedStale.length > 0) {
    const batch = writeBatch(db);
    for (const projectId of nextLinked) {
      const existingProj = byId.get(projectId) ?? { id: projectId, name: "" };
      // Preserve ALL other AMs on this project; only swap old owner if Super Admin reassigned this account
      const patch = buildProjectCoOwnershipPatch(existingProj, {
        addEmails: [ownerEmail],
        ...(ownerChanged && actor.isSuperAdmin ? { removeEmails: [existingOwnerEmail] } : {}),
        addAccountIds: [existing.id],
        removeAccountIds: staleAccountIdsByProject.get(projectId) ?? [],
      });
      batch.update(doc(db, "projects", projectId), {
        ...patch,
        updatedAt: serverTimestamp(),
      });
    }

    for (const projectId of removedProjectIds) {
      const existingProj = byId.get(projectId) ?? { id: projectId, name: "" };
      const stillLinkedBySameOwner = otherAccountsOfOwner.some((a) =>
        (a.linkedProjectIds ?? []).includes(projectId),
      );
      // Super Admin unlinking removes this accountId & ownerEmail (if no other account of that owner links it),
      // while preserving any OTHER AM! Account Manager unlinking removes only this accountId while keeping ownership.
      const patch = buildProjectCoOwnershipPatch(existingProj, {
        removeAccountIds: [existing.id],
        ...(actor.isSuperAdmin && !stillLinkedBySameOwner
          ? { removeEmails: [existingOwnerEmail] }
          : { addEmails: [ownerEmail] }),
      });
      batch.update(doc(db, "projects", projectId), {
        ...patch,
        updatedAt: serverTimestamp(),
      });
    }

    for (const stale of permittedStale) {
      batch.update(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, stale.accountId), {
        linkedProjectIds: arrayRemove(...stale.projectIdsToRemove),
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  }

  void logActivity({
    action: ownerChanged ? "assigned" : "updated",
    entity: "workspace",
    entityId: existing.id,
    label: normalized.name,
    detail: ownerChanged
      ? `Reassigned ${existing.ownerName} → ${ownerName} (${ownerEmail})`
      : `Status: ${normalized.status} · Priority: ${normalized.priority}`,
  });
}

export async function reassignWorkspaceAccount(
  account: WorkspaceAccount,
  newOwnerEmail: string,
  allProjects: WorkspaceProjectLike[],
): Promise<void> {
  const cleanEmail = newOwnerEmail.trim().toLowerCase();
  const prevOwnerEmail = (account.ownerEmail || "").trim().toLowerCase();
  if (!cleanEmail || cleanEmail === prevOwnerEmail) return;
  const profile = getAccountManagerProfile(cleanEmail);

  await updateDoc(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, account.id), {
    ownerEmail: cleanEmail,
    ownerName: profile.name,
    ownerUid: null,
    updatedAt: serverTimestamp(),
  });

  const projectIds = new Set<string>(account.linkedProjectIds ?? []);
  for (const p of allProjects) {
    if (getProjectAccountIds(p).includes(account.id)) projectIds.add(p.id);
  }
  const byId = projectLookupMap(allProjects);

  if (projectIds.size > 0) {
    const batch = writeBatch(db);
    for (const projectId of projectIds) {
      const existingProj = byId.get(projectId) ?? { id: projectId, name: "" };
      // Replace prevOwnerEmail with cleanEmail while preserving any OTHER co-owning AM!
      const patch = buildProjectCoOwnershipPatch(existingProj, {
        removeEmails: prevOwnerEmail ? [prevOwnerEmail] : [],
        addEmails: [cleanEmail],
        addAccountIds: [account.id],
      });
      batch.update(doc(db, "projects", projectId), {
        ...patch,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  }

  void logActivity({
    action: "assigned",
    entity: "workspace",
    entityId: account.id,
    label: account.name,
    detail: `Reassigned ${account.ownerName} → ${profile.name} (${cleanEmail}) · synced ${projectIds.size} project(s)`,
  });
}

export async function deleteWorkspaceAccount(
  account: WorkspaceAccount,
  allProjects: WorkspaceProjectLike[],
  isSuperAdmin = false,
  allAccounts: WorkspaceAccount[] = [],
): Promise<void> {
  const linkedSet = new Set<string>(account.linkedProjectIds ?? []);
  for (const p of allProjects) {
    if (getProjectAccountIds(p).includes(account.id)) linkedSet.add(p.id);
  }

  if (linkedSet.size > 0) {
    const cleanOwnerEmail = (account.ownerEmail || "").trim().toLowerCase();
    const byId = projectLookupMap(allProjects);
    const otherSameOwnerAccounts = allAccounts.filter(
      (a) => a.id !== account.id && (a.ownerEmail || "").trim().toLowerCase() === cleanOwnerEmail,
    );
    const batch = writeBatch(db);
    for (const projectId of linkedSet) {
      const existingProj = byId.get(projectId) ?? { id: projectId, name: "" };
      const stillLinkedBySameOwner = otherSameOwnerAccounts.some((a) =>
        (a.linkedProjectIds ?? []).includes(projectId),
      );
      const patch = buildProjectCoOwnershipPatch(existingProj, {
        removeAccountIds: [account.id],
        ...(isSuperAdmin && cleanOwnerEmail && !stillLinkedBySameOwner
          ? { removeEmails: [cleanOwnerEmail] }
          : cleanOwnerEmail
            ? { addEmails: [cleanOwnerEmail] }
            : {}),
      });
      batch.update(doc(db, "projects", projectId), {
        ...patch,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  }

  await deleteDoc(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, account.id));

  void logActivity({
    action: "deleted",
    entity: "workspace",
    entityId: account.id,
    label: account.name,
    detail: `Removed from ${account.ownerName}'s workspace`,
  });
}

export async function saveWorkspaceSettings(
  input: Pick<WorkspaceSettings, "allowAmChooseProjects" | "allowedAmEmails" | "allowAmUnclaim">,
  actor: { email?: string | null; name?: string | null },
): Promise<void> {
  const norm = normalizeWorkspaceSettings(input);
  const actorEmail = (actor.email ?? "").trim().toLowerCase() || null;
  const actorName = (actor.name ?? "").trim() || (actorEmail ? getAccountManagerProfile(actorEmail).name : "Super Admin");

  await setDoc(
    doc(db, WORKSPACE_SETTINGS_COLLECTION, WORKSPACE_SETTINGS_DOC_ID),
    {
      allowAmChooseProjects: norm.allowAmChooseProjects,
      allowedAmEmails: norm.allowedAmEmails,
      allowAmUnclaim: norm.allowAmUnclaim,
      updatedByEmail: actorEmail,
      updatedByName: actorName,
      updatedAt: serverTimestamp(),
    },
    { merge: true },
  );

  void logActivity({
    action: "updated",
    entity: "workspace",
    entityId: WORKSPACE_SETTINGS_DOC_ID,
    label: "Workspace Project Selection Settings",
    detail: norm.allowAmChooseProjects
      ? `Enabled (${norm.allowedAmEmails.length ? norm.allowedAmEmails.join(", ") : "All AMs"})${norm.allowAmUnclaim ? " · Unclaim ON" : ""}`
      : "Locked to Super Admin",
  });
}

/**
 * Adds/joins one or more studio projects into an Account Manager's workspace while PRESERVING
 * every other AM already working on those projects (true multi-AM co-ownership!).
 */
export async function claimProjectsForAm(params: {
  projectIds: string[];
  projects?: WorkspaceProjectLike[];
  projectNames?: string[];
  actor: { uid?: string | null; email: string; name?: string | null; isSuperAdmin?: boolean };
  accountId?: string | null;
  autoCreateAccountName?: string | null;
  allAccounts?: WorkspaceAccount[];
}): Promise<{ claimedCount: number; createdAccountId: string | null }> {
  const cleanIds = Array.from(new Set(params.projectIds.filter(Boolean)));
  if (cleanIds.length === 0) return { claimedCount: 0, createdAccountId: null };

  const ownerEmail = params.actor.email.trim().toLowerCase();
  const ownerName = getAccountManagerProfile(ownerEmail, params.actor.name).name;
  let targetAccountId = (params.accountId ?? "").trim() || null;
  let createdAccountId: string | null = null;

  const autoName = (params.autoCreateAccountName ?? "").trim();
  if (!targetAccountId && autoName) {
    const payload = normalizeWorkspaceAccountInput(
      {
        name: autoName,
        status: "active",
        priority: "normal",
        ownerEmail,
        linkedProjectIds: cleanIds,
      },
      {
        uid: params.actor.uid,
        email: ownerEmail,
        name: ownerName,
        isSuperAdmin: Boolean(params.actor.isSuperAdmin),
      },
    );
    const accRef = await addDoc(collection(db, WORKSPACE_ACCOUNTS_COLLECTION), {
      ...payload,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    targetAccountId = accRef.id;
    createdAccountId = accRef.id;
  }

  const byId = projectLookupMap(params.projects);

  // Commit in chunks (<= 400 ops) so large selections never exceed Firestore's 500-op batch limit.
  const CHUNK_SIZE = 400;
  for (let i = 0; i < cleanIds.length; i += CHUNK_SIZE) {
    const slice = cleanIds.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    for (const pid of slice) {
      const existingProj = byId.get(pid) ?? { id: pid, name: "" };
      const patch = buildProjectCoOwnershipPatch(existingProj, {
        addEmails: [ownerEmail],
        ...(targetAccountId ? { addAccountIds: [targetAccountId] } : {}),
      });
      batch.update(doc(db, "projects", pid), {
        ...patch,
        updatedAt: serverTimestamp(),
      });
    }
    if (targetAccountId && !createdAccountId && i === 0) {
      batch.update(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, targetAccountId), {
        linkedProjectIds: arrayUnion(...cleanIds),
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  }

  void logActivity({
    action: "assigned",
    entity: "project",
    entityId: cleanIds[0],
    label:
      cleanIds.length === 1
        ? params.projectNames?.[0] || byId.get(cleanIds[0])?.name || cleanIds[0]
        : `${cleanIds.length} projects added to workspace`,
    detail: `Joined by ${ownerName} (${ownerEmail})${autoName ? ` · new account "${autoName}"` : ""}`,
  });

  return { claimedCount: cleanIds.length, createdAccountId };
}

/**
 * Removes ONLY this AM (`actorEmail` and their own `workspaceAccounts` IDs) from a project,
 * preserving every other AM co-working on that project!
 */
export async function releaseProjectFromAm(params: {
  project: WorkspaceProjectLike;
  actorName: string;
  actorEmail: string;
  ownedAccounts: WorkspaceAccount[];
}): Promise<void> {
  const { project, actorName, actorEmail, ownedAccounts } = params;
  const cleanEmail = actorEmail.trim().toLowerCase();
  const actorOwnedAccountIds = ownedAccounts
    .filter((a) => (a.ownerEmail || "").trim().toLowerCase() === cleanEmail)
    .map((a) => a.id);

  const patch = buildProjectCoOwnershipPatch(project, {
    removeEmails: [cleanEmail],
    removeAccountIds: actorOwnedAccountIds,
  });

  const batch = writeBatch(db);
  batch.update(doc(db, "projects", project.id), {
    ...patch,
    updatedAt: serverTimestamp(),
  });

  const projAccountIds = new Set(getProjectAccountIds(project));
  for (const acc of ownedAccounts) {
    if ((acc.ownerEmail || "").trim().toLowerCase() !== cleanEmail) continue;
    const hasLink =
      projAccountIds.has(acc.id) ||
      (Array.isArray(acc.linkedProjectIds) && acc.linkedProjectIds.includes(project.id));
    if (hasLink) {
      batch.update(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, acc.id), {
        linkedProjectIds: arrayRemove(project.id),
        updatedAt: serverTimestamp(),
      });
    }
  }

  await batch.commit();

  void logActivity({
    action: "updated",
    entity: "project",
    entityId: project.id,
    label: project.name,
    detail:
      patch.accountManagerEmails.length > 0
        ? `${actorName} left shared project (remaining: ${patch.accountManagerNames.join(", ")})`
        : `Released back to unassigned by ${actorName} (${cleanEmail})`,
  });
}

/**
 * Super Admin 1-click assignment of project(s) to one OR multiple Account Managers (e.g. Doaa, Gloria, or Both!).
 * Preserves existing AMs additively and links any existing matching `workspaceAccount` per AM without duplicates.
 */
export async function assignProjectsDirectToAm(params: {
  projectIds: string[];
  projects?: WorkspaceProjectLike[];
  projectNames?: string[];
  targetOwnerEmail?: string;
  targetOwnerEmails?: string[];
  existingAccounts: WorkspaceAccount[];
  matchClientName?: string | null;
}): Promise<{ assignedCount: number; reusedAccountName: string | null }> {
  const cleanIds = Array.from(new Set(params.projectIds.filter(Boolean)));
  if (cleanIds.length === 0) return { assignedCount: 0, reusedAccountName: null };

  const targetEmails = Array.from(
    new Set(
      [...(params.targetOwnerEmails ?? []), ...(params.targetOwnerEmail ? [params.targetOwnerEmail] : [])]
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),
  );
  if (targetEmails.length === 0) return { assignedCount: 0, reusedAccountName: null };

  const matchNameLower = (params.matchClientName ?? "").trim().toLowerCase();
  const matchingAccounts: WorkspaceAccount[] = [];
  if (matchNameLower) {
    for (const email of targetEmails) {
      const found = params.existingAccounts.find(
        (a) =>
          (a.ownerEmail || "").trim().toLowerCase() === email &&
          (a.name || "").trim().toLowerCase() === matchNameLower,
      );
      if (found) matchingAccounts.push(found);
    }
  }

  const byId = projectLookupMap(params.projects);
  const batch = writeBatch(db);
  for (const pid of cleanIds) {
    const existingProj = byId.get(pid) ?? { id: pid, name: "" };
    const patch = buildProjectCoOwnershipPatch(existingProj, {
      addEmails: targetEmails,
      addAccountIds: matchingAccounts.map((a) => a.id),
    });
    batch.update(doc(db, "projects", pid), {
      ...patch,
      updatedAt: serverTimestamp(),
    });
  }
  for (const acc of matchingAccounts) {
    batch.update(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, acc.id), {
      linkedProjectIds: arrayUnion(...cleanIds),
      updatedAt: serverTimestamp(),
    });
  }
  await batch.commit();

  const namesLabel = targetEmails.map((e) => getAccountManagerProfile(e).name).join(" + ");
  void logActivity({
    action: "assigned",
    entity: "project",
    entityId: cleanIds[0],
    label:
      cleanIds.length === 1
        ? params.projectNames?.[0] || byId.get(cleanIds[0])?.name || cleanIds[0]
        : `${cleanIds.length} projects`,
    detail: `Assigned to ${namesLabel}${matchingAccounts.length ? ` · linked to ${matchingAccounts.map((a) => a.name).join(", ")}` : ""}`,
  });

  return {
    assignedCount: cleanIds.length,
    reusedAccountName: matchingAccounts[0]?.name ?? null,
  };
}

/**
 * Super Admin explicit setter for a project's Account Managers (`[]`, `["doaa@mft.com"]`, `["gloria@mft.com"]`,
 * or `["doaa@mft.com", "gloria@mft.com"]` for Both), keeping `workspaceAccounts.linkedProjectIds` in sync.
 */
export async function setProjectAccountManagers(params: {
  project: WorkspaceProjectLike;
  nextOwnerEmails: string[];
  allAccounts: WorkspaceAccount[];
}): Promise<void> {
  const { project, allAccounts } = params;
  const nextEmails = Array.from(
    new Set(params.nextOwnerEmails.map((e) => e.trim().toLowerCase()).filter(Boolean)),
  );
  const nextEmailSet = new Set(nextEmails);

  // Keep accountIds ONLY for accounts whose ownerEmail remains in `nextEmails`
  const currentAccountIds = getProjectAccountIds(project, allAccounts);
  const keptAccountIds: string[] = [];
  const removedAccounts: WorkspaceAccount[] = [];
  for (const accId of currentAccountIds) {
    const acc = allAccounts.find((a) => a.id === accId);
    if (!acc) continue;
    const owner = (acc.ownerEmail || "").trim().toLowerCase();
    if (nextEmailSet.has(owner)) {
      keptAccountIds.push(acc.id);
    } else {
      removedAccounts.push(acc);
    }
  }

  const patch = buildProjectCoOwnershipPatch(project, {
    setEmails: nextEmails,
    setAccountIds: keptAccountIds,
  });

  const batch = writeBatch(db);
  batch.update(doc(db, "projects", project.id), {
    ...patch,
    updatedAt: serverTimestamp(),
  });
  for (const acc of removedAccounts) {
    batch.update(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, acc.id), {
      linkedProjectIds: arrayRemove(project.id),
      updatedAt: serverTimestamp(),
    });
  }
  await batch.commit();

  void logActivity({
    action: "assigned",
    entity: "project",
    entityId: project.id,
    label: project.name,
    detail:
      patch.accountManagerNames.length > 0
        ? `Account Managers set to ${patch.accountManagerNames.join(" + ")}`
        : "Unassigned from all Account Managers",
  });
}

/**
 * Super Admin batch attribution for legacy unrecorded tasks (`assignedByEmail` missing).
 * Stamps `assignedByEmail`, `assignedByName`, `assignedByRole`, and `assignedAt` cleanly.
 */
export async function attributeLegacyTasks(params: {
  assignments: Array<{
    taskId: string;
    targetEmail: string;
    targetName: string;
    targetRole: string;
  }>;
  actorName: string;
}): Promise<number> {
  if (params.assignments.length === 0) return 0;

  const CHUNK_SIZE = 400;
  for (let i = 0; i < params.assignments.length; i += CHUNK_SIZE) {
    const slice = params.assignments.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    for (const item of slice) {
      const cleanEmail = item.targetEmail.trim().toLowerCase();
      batch.update(doc(db, "tasks", item.taskId), {
        assignedByEmail: cleanEmail,
        assignedByName: item.targetName,
        assignedByRole: item.targetRole,
        assignedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  }

  void logActivity({
    action: "assigned",
    entity: "task",
    entityId: params.assignments[0].taskId,
    label: `Attributed ${params.assignments.length} legacy task${params.assignments.length === 1 ? "" : "s"}`,
    detail: `Updated by ${params.actorName}`,
  });

  return params.assignments.length;
}
