"use client";

import {
  addDoc,
  arrayRemove,
  collection,
  deleteDoc,
  doc,
  serverTimestamp,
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
