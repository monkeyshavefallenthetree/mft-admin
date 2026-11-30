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
  buildProjectOwnershipSync,
  buildProjectReassignSync,
  findStaleAccountProjectLinks,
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

export async function createWorkspaceAccount(
  input: WorkspaceAccountFormInput,
  actor: { uid?: string | null; email?: string | null; name?: string | null; isSuperAdmin: boolean },
  allAccounts: WorkspaceAccount[] = [],
): Promise<string> {
  const payload = normalizeWorkspaceAccountInput(input, actor);
  if (!payload.name) throw new Error("Account name is required.");

  const ref = await addDoc(collection(db, WORKSPACE_ACCOUNTS_COLLECTION), {
    ...payload,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  if (payload.linkedProjectIds && payload.linkedProjectIds.length > 0) {
    const sync = buildProjectOwnershipSync({
      accountId: ref.id,
      ownerEmail: payload.ownerEmail,
      ownerName: payload.ownerName,
      prevProjectIds: [],
      nextProjectIds: payload.linkedProjectIds,
    });
    const staleLinks = findStaleAccountProjectLinks({
      targetAccountId: ref.id,
      nextProjectIds: payload.linkedProjectIds,
      allAccounts,
    });
    const actorEmail = (actor.email ?? "").trim().toLowerCase();
    const batch = writeBatch(db);
    for (const item of sync.toLink) {
      batch.update(doc(db, "projects", item.projectId), {
        ...item.patch,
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
    linkedProjectIds: normalized.linkedProjectIds ?? [],
    clientPortalId: normalized.clientPortalId ?? null,
    updatedAt: serverTimestamp(),
  });

  const sync = buildProjectOwnershipSync({
    accountId: existing.id,
    ownerEmail,
    ownerName,
    prevProjectIds: existing.linkedProjectIds ?? [],
    nextProjectIds: normalized.linkedProjectIds ?? [],
  });

  const staleLinks = findStaleAccountProjectLinks({
    targetAccountId: existing.id,
    nextProjectIds: normalized.linkedProjectIds ?? [],
    allAccounts,
  });
  const actorEmail = (actor.email ?? "").trim().toLowerCase();
  const permittedStale = staleLinks.filter(
    (s) => actor.isSuperAdmin || s.ownerEmail === actorEmail,
  );

  if (sync.toLink.length > 0 || sync.toUnlink.length > 0 || permittedStale.length > 0) {
    const batch = writeBatch(db);
    for (const item of sync.toLink) {
      batch.update(doc(db, "projects", item.projectId), {
        ...item.patch,
        updatedAt: serverTimestamp(),
      });
    }
    for (const item of sync.toUnlink) {
      // Account Managers keep ownership of their unlinked project (clearing only `accountId`
      // and ensuring `accountManagerEmail` stays stamped even on legacy `accountId`-only projects),
      // which satisfies Firestore's strict `isOwnedProject(request.resource.data)` rule.
      batch.update(doc(db, "projects", item.projectId), {
        ...(actor.isSuperAdmin
          ? item.patch
          : {
              accountId: null,
              accountManagerEmail: ownerEmail,
              accountManagerName: ownerName,
            }),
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
  if (!cleanEmail || cleanEmail === (account.ownerEmail || "").toLowerCase()) return;
  const profile = getAccountManagerProfile(cleanEmail);

  await updateDoc(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, account.id), {
    ownerEmail: cleanEmail,
    ownerName: profile.name,
    ownerUid: null,
    updatedAt: serverTimestamp(),
  });

  const patches = buildProjectReassignSync({
    accountId: account.id,
    linkedProjectIds: account.linkedProjectIds,
    projectsWithAccountId: allProjects,
    newOwnerEmail: cleanEmail,
    newOwnerName: profile.name,
  });

  if (patches.length > 0) {
    const batch = writeBatch(db);
    for (const item of patches) {
      batch.update(doc(db, "projects", item.projectId), {
        ...item.patch,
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
    detail: `Reassigned ${account.ownerName} → ${profile.name} (${cleanEmail}) · synced ${patches.length} project(s)`,
  });
}

export async function deleteWorkspaceAccount(
  account: WorkspaceAccount,
  allProjects: WorkspaceProjectLike[],
  isSuperAdmin = false,
): Promise<void> {
  const linkedSet = new Set<string>(account.linkedProjectIds ?? []);
  for (const p of allProjects) {
    if (p.accountId === account.id) linkedSet.add(p.id);
  }

  if (linkedSet.size > 0) {
    const cleanOwnerEmail = (account.ownerEmail || "").trim().toLowerCase();
    const cleanOwnerName = account.ownerName || getAccountManagerProfile(cleanOwnerEmail).name;
    const batch = writeBatch(db);
    for (const projectId of linkedSet) {
      batch.update(doc(db, "projects", projectId), {
        ...(isSuperAdmin
          ? {
              accountId: null,
              accountManagerEmail: null,
              accountManagerName: null,
            }
          : {
              accountId: null,
              ...(cleanOwnerEmail
                ? {
                    accountManagerEmail: cleanOwnerEmail,
                    accountManagerName: cleanOwnerName,
                  }
                : {}),
            }),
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
 * Batch-claims one or more unassigned projects into an Account Manager's workspace,
 * optionally linking them to an existing owned account OR auto-creating a new account.
 */
export async function claimProjectsForAm(params: {
  projectIds: string[];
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

  // Commit in chunks (<= 400 ops) so large selections never exceed Firestore's 500-op batch limit.
  const CHUNK_SIZE = 400;
  for (let i = 0; i < cleanIds.length; i += CHUNK_SIZE) {
    const slice = cleanIds.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    for (const pid of slice) {
      batch.update(doc(db, "projects", pid), {
        accountId: targetAccountId,
        accountManagerEmail: ownerEmail,
        accountManagerName: ownerName,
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
        ? params.projectNames?.[0] || cleanIds[0]
        : `${cleanIds.length} projects claimed`,
    detail: `Claimed by ${ownerName} (${ownerEmail})${autoName ? ` · new account "${autoName}"` : ""}`,
  });

  return { claimedCount: cleanIds.length, createdAccountId };
}

/**
 * Releases an AM-owned project back to unassigned (permitted when `settings/workspace.allowAmUnclaim`
 * is ON for the AM, or anytime by Super Admin), cleaning up `linkedProjectIds` on owned accounts.
 */
export async function releaseProjectFromAm(params: {
  project: WorkspaceProjectLike;
  actorName: string;
  actorEmail: string;
  ownedAccounts: WorkspaceAccount[];
}): Promise<void> {
  const { project, actorName, actorEmail, ownedAccounts } = params;
  const batch = writeBatch(db);
  batch.update(doc(db, "projects", project.id), {
    accountId: null,
    accountManagerEmail: null,
    accountManagerName: null,
    updatedAt: serverTimestamp(),
  });

  for (const acc of ownedAccounts) {
    const hasLink =
      acc.id === project.accountId ||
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
    detail: `Released back to unassigned by ${actorName} (${actorEmail})`,
  });
}

/**
 * Super Admin 1-click direct assignment of unassigned project(s) to an Account Manager.
 * Reuses an existing matching workspaceAccount for that AM when one already matches `matchClientName`,
 * otherwise stamps `accountManagerEmail`/`accountManagerName` directly without creating duplicate accounts.
 */
export async function assignProjectsDirectToAm(params: {
  projectIds: string[];
  projectNames?: string[];
  targetOwnerEmail: string;
  existingAccounts: WorkspaceAccount[];
  matchClientName?: string | null;
}): Promise<{ assignedCount: number; reusedAccountName: string | null }> {
  const cleanIds = Array.from(new Set(params.projectIds.filter(Boolean)));
  if (cleanIds.length === 0) return { assignedCount: 0, reusedAccountName: null };

  const ownerEmail = params.targetOwnerEmail.trim().toLowerCase();
  const ownerProfile = getAccountManagerProfile(ownerEmail);
  const matchNameLower = (params.matchClientName ?? "").trim().toLowerCase();

  const matchingAccount = matchNameLower
    ? params.existingAccounts.find(
        (a) =>
          (a.ownerEmail || "").trim().toLowerCase() === ownerEmail &&
          (a.name || "").trim().toLowerCase() === matchNameLower,
      ) ?? null
    : null;

  const batch = writeBatch(db);
  for (const pid of cleanIds) {
    batch.update(doc(db, "projects", pid), {
      accountId: matchingAccount?.id ?? null,
      accountManagerEmail: ownerEmail,
      accountManagerName: ownerProfile.name,
      updatedAt: serverTimestamp(),
    });
  }
  if (matchingAccount) {
    batch.update(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, matchingAccount.id), {
      linkedProjectIds: arrayUnion(...cleanIds),
      updatedAt: serverTimestamp(),
    });
  }
  await batch.commit();

  void logActivity({
    action: "assigned",
    entity: "project",
    entityId: cleanIds[0],
    label:
      cleanIds.length === 1
        ? params.projectNames?.[0] || cleanIds[0]
        : `${cleanIds.length} projects`,
    detail: `Assigned directly to ${ownerProfile.name} (${ownerEmail})${matchingAccount ? ` · linked to existing account "${matchingAccount.name}"` : ""}`,
  });

  return {
    assignedCount: cleanIds.length,
    reusedAccountName: matchingAccount?.name ?? null,
  };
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
