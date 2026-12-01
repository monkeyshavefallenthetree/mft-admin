import {
  addDoc,
  collection,
  doc,
  serverTimestamp,
  updateDoc,
  type Firestore,
} from "firebase/firestore";
import type { User } from "firebase/auth";
import type { AdminRole } from "@/lib/admin/nav";
import { logActivity } from "@/lib/admin/activity";
import { notifyAdmins } from "@/lib/adminNotifications";
import { sendExpoPushToWorkers } from "@/lib/chatNotifications";
import {
  formatTaskAssignAlertCopy,
  resolveTaskActor,
  resolveTaskAssigner,
} from "@/lib/admin/taskAttribution";
import {
  getAssigneeIds,
  getWorkerDisplayName,
  parseDate,
  sanitizeHttpUrl,
  sanitizeTaskEdits,
  type TaskEditItem,
  type TaskRow,
  type Worker,
} from "@/components/admin/projects/types";

export interface DraftFileEditInput {
  submissionId?: string;
  fileName: string;
  fileLink?: string;
  notes: string;
}

export function resolveTaskWorkerNames(
  task: Pick<TaskRow, "assignedTo" | "assignedWorkerName">,
  workers: Worker[] = [],
): string[] {
  const ids = getAssigneeIds(task.assignedTo);
  if (ids.length > 0 && workers.length > 0) {
    const map = new Map<string, Worker>();
    for (const w of workers) map.set(w.id, w);
    const resolved = ids
      .map((id) => {
        const w = map.get(id);
        return w ? getWorkerDisplayName(w, "") : "";
      })
      .filter(Boolean);
    if (resolved.length > 0) return resolved;
  }
  if (typeof task.assignedWorkerName === "string" && task.assignedWorkerName.trim()) {
    const raw = task.assignedWorkerName.trim();
    if (raw.toLowerCase() !== "unassigned") {
      return raw
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
    }
  }
  return [];
}

export function resolveTaskOwnerEmails(task: Partial<TaskRow>): string[] {
  const out = new Set<string>();
  for (const raw of [task.assignedByEmail, task.createdByEmail]) {
    if (typeof raw === "string") {
      const clean = raw.trim().toLowerCase();
      if (clean && clean !== "admin@mft.com") out.add(clean);
    }
  }
  return Array.from(out);
}

export function resolveFinishedAtIso(task: Partial<TaskRow>): string | null {
  const d =
    parseDate(task.finishedAt) ??
    parseDate(task.submittedForEditAt) ??
    parseDate(task.submittedForApprovalAt);
  return d ? d.toISOString() : null;
}

export async function sendTaskToSherifReview(
  db: Firestore,
  params: {
    task: TaskRow;
    workers?: Worker[];
    projectName?: string | null;
    currentUser: User | null;
    callerRole: AdminRole;
  },
): Promise<void> {
  const { task, workers = [], projectName, currentUser, callerRole } = params;
  if (callerRole === "hr_admin") {
    throw new Error("HR Admin cannot move task workflow stages.");
  }

  const actor = resolveTaskActor(currentUser, callerRole);
  const assigner = resolveTaskAssigner(task);
  const assignedByName = assigner.isLegacy ? actor.name : assigner.label;
  const assignedByEmail = assigner.email ?? actor.email;
  const workerNames = resolveTaskWorkerNames(task, workers);
  const finishedAtIso = resolveFinishedAtIso(task) ?? new Date().toISOString();
  const href = `/admin/tasks?task=${encodeURIComponent(task.id)}`;

  await updateDoc(doc(db, "tasks", task.id), {
    status: "pending-approval",
    sentToSherifReviewAt: serverTimestamp(),
    sentToSherifByName: actor.name,
    submittedForApprovalAt: serverTimestamp(),
    returnedBySherif: false,
    updatedAt: serverTimestamp(),
  });

  const workerIds = getAssigneeIds(task.assignedTo);
  const copy = formatTaskAssignAlertCopy({
    actorName: actor.name,
    taskTitle: task.title,
    projectName: projectName || task.projectName || null,
    action: "sent_to_sherif",
  });

  if (workerIds.length > 0) {
    await Promise.all(
      workerIds.map((wid) =>
        addDoc(collection(db, "alerts"), {
          recipients: [wid],
          title: copy.alertTitle,
          message: copy.alertMessage,
          type: "task",
          taskId: task.id,
          projectId: task.projectId || null,
          projectName: projectName || task.projectName || null,
          taskStage: "pending-approval",
          assignedByName,
          assignedByEmail,
          workerNames,
          finishedAtIso,
          priority: "medium",
          isRead: false,
          createdAt: serverTimestamp(),
          sentAt: serverTimestamp(),
          sentBy: actor.name,
        }).catch(() => {}),
      ),
    );
    void sendExpoPushToWorkers(db, {
      recipientUids: workerIds,
      title: copy.pushTitle,
      body: copy.pushBody,
      taskId: task.id,
      taskTitle: task.title,
    }).catch(() => {});
  }

  void notifyAdmins(db, {
    targetRoles: ["super_admin"],
    category: "task",
    eventType: "task_sent_to_sherif",
    taskStage: "pending-approval",
    title: `👀 Review by Sherif: ${task.title}`,
    body: `${actor.name} sent "${task.title}"${projectName || task.projectName ? ` (${projectName || task.projectName})` : ""} for Sherif's final review.${workerNames.length ? ` Team: ${workerNames.join(", ")}.` : ""}`,
    href,
    actorUid: currentUser?.uid,
    actorName: actor.name,
    assignedByName,
    assignedByEmail,
    workerNames,
    finishedAtIso,
    returnedBySherif: false,
    taskId: task.id,
    projectId: task.projectId,
    urgent: true,
  });

  void logActivity({
    action: "status",
    entity: "task",
    entityId: task.id,
    label: task.title,
    detail: `Sent to Review by Sherif (${actor.name})`,
  });
}

export async function approveTaskBySherif(
  db: Firestore,
  params: {
    task: TaskRow;
    workers?: Worker[];
    projectName?: string | null;
    currentUser: User | null;
    callerRole: AdminRole;
  },
): Promise<void> {
  const { task, workers = [], projectName, currentUser, callerRole } = params;
  if (callerRole !== "super_admin") {
    throw new Error("Only Sherif (Super Admin) can approve and mark a task completed.");
  }

  const actor = resolveTaskActor(currentUser, "super_admin");
  const assigner = resolveTaskAssigner(task);
  const assignedByName = assigner.isLegacy ? null : assigner.label;
  const assignedByEmail = assigner.email;
  const ownerEmails = resolveTaskOwnerEmails(task);
  const workerNames = resolveTaskWorkerNames(task, workers);
  const finishedAtIso = resolveFinishedAtIso(task) ?? new Date().toISOString();
  const href = `/admin/tasks?task=${encodeURIComponent(task.id)}`;

  await updateDoc(doc(db, "tasks", task.id), {
    status: "completed",
    approvedAt: serverTimestamp(),
    approvedBy: actor.name,
    approvedByEmail: actor.email,
    sherifReviewedAt: serverTimestamp(),
    sherifReviewedBy: actor.name,
    returnedBySherif: false,
    updatedAt: serverTimestamp(),
  });

  const workerIds = getAssigneeIds(task.assignedTo);
  const copy = formatTaskAssignAlertCopy({
    actorName: actor.name,
    taskTitle: task.title,
    projectName: projectName || task.projectName || null,
    action: "approved",
  });

  if (workerIds.length > 0) {
    await Promise.all(
      workerIds.map((wid) =>
        addDoc(collection(db, "alerts"), {
          recipients: [wid],
          title: copy.alertTitle,
          message: copy.alertMessage,
          type: "task",
          taskId: task.id,
          projectId: task.projectId || null,
          projectName: projectName || task.projectName || null,
          taskStage: "completed",
          assignedByName: assignedByName || actor.name,
          assignedByEmail: assignedByEmail || actor.email,
          workerNames,
          finishedAtIso,
          returnedBySherif: false,
          priority: "medium",
          isRead: false,
          createdAt: serverTimestamp(),
          sentAt: serverTimestamp(),
          sentBy: actor.name,
        }).catch(() => {}),
      ),
    );
    void sendExpoPushToWorkers(db, {
      recipientUids: workerIds,
      title: copy.pushTitle,
      body: copy.pushBody,
      taskId: task.id,
      taskTitle: task.title,
    }).catch(() => {});
  }

  void notifyAdmins(db, {
    targetRoles: ownerEmails.length > 0 ? ["super_admin", "ops_admin"] : ["super_admin"],
    targetEmails: ownerEmails.length > 0 ? ownerEmails : undefined,
    category: "task",
    eventType: "task_completed",
    taskStage: "completed",
    title: `✅ Completed by ${actor.name}: ${task.title}`,
    body: `${actor.name} approved & marked "${task.title}" completed.${workerNames.length ? ` Team: ${workerNames.join(", ")}.` : ""}`,
    href,
    actorUid: currentUser?.uid,
    actorName: actor.name,
    assignedByName,
    assignedByEmail,
    workerNames,
    finishedAtIso,
    returnedBySherif: false,
    taskId: task.id,
    projectId: task.projectId,
  });

  void logActivity({
    action: "approved",
    entity: "task",
    entityId: task.id,
    label: task.title,
    detail: `Approved & marked completed by ${actor.name}`,
  });
}

export async function returnTaskWithFileEdits(
  db: Firestore,
  params: {
    task: TaskRow;
    workers?: Worker[];
    projectName?: string | null;
    currentUser: User | null;
    callerRole: AdminRole;
    newEdits: DraftFileEditInput[];
    targetStatus?: "edit" | "in-progress";
  },
): Promise<TaskEditItem[]> {
  const {
    task,
    workers = [],
    projectName,
    currentUser,
    callerRole,
    newEdits,
    targetStatus = "edit",
  } = params;

  if (callerRole === "hr_admin") {
    throw new Error("HR Admin cannot add task edits.");
  }

  const validDrafts = newEdits
    .map((e) => ({
      submissionId: e.submissionId?.trim() || undefined,
      fileName: e.fileName.trim() || "General Deliverable",
      fileLink: sanitizeHttpUrl(e.fileLink),
      notes: e.notes.trim(),
    }))
    .filter((e) => e.notes.length > 0);

  if (validDrafts.length === 0) {
    throw new Error("Enter at least one edit note before returning the task.");
  }

  const isSherif = callerRole === "super_admin";
  const actor = resolveTaskActor(currentUser, callerRole);
  const nowIso = new Date().toISOString();

  const createdItems: TaskEditItem[] = validDrafts.map((d, idx) => ({
    id: `edit_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
    ...(d.submissionId ? { submissionId: d.submissionId } : {}),
    fileName: d.fileName,
    ...(d.fileLink ? { fileLink: d.fileLink } : {}),
    notes: d.notes,
    ...(actor.uid ? { byUid: actor.uid } : {}),
    ...(actor.email ? { byEmail: actor.email } : {}),
    byName: actor.name,
    byRole: callerRole,
    createdAt: nowIso,
    resolved: false,
  }));

  const mergedEdits = sanitizeTaskEdits([...sanitizeTaskEdits(task.edits), ...createdItems]);
  const primary = createdItems[0];
  const editsPreview = `${primary.fileName}: ${primary.notes}${
    createdItems.length > 1 ? ` (+${createdItems.length - 1} more)` : ""
  }`;

  const assigner = resolveTaskAssigner(task);
  const assignedByName = assigner.isLegacy ? null : assigner.label;
  const assignedByEmail = assigner.email;
  const ownerEmails = resolveTaskOwnerEmails(task);
  const workerNames = resolveTaskWorkerNames(task, workers);
  const finishedAtIso = resolveFinishedAtIso(task);
  const href = `/admin/tasks?task=${encodeURIComponent(task.id)}`;

  const updatePayload: Record<string, unknown> = {
    status: targetStatus,
    edits: mergedEdits,
    rejectionReason: editsPreview,
    rejectedAt: serverTimestamp(),
    rejectedBy: actor.name,
    rejectedByEmail: actor.email,
    updatedAt: serverTimestamp(),
  };

  if (isSherif) {
    updatePayload.returnedBySherif = true;
    updatePayload.sherifReviewedAt = serverTimestamp();
    updatePayload.sherifReviewedBy = actor.name;
  }

  await updateDoc(doc(db, "tasks", task.id), updatePayload);

  const workerIds = getAssigneeIds(task.assignedTo);
  const copy = formatTaskAssignAlertCopy({
    actorName: actor.name,
    taskTitle: task.title,
    projectName: projectName || task.projectName || null,
    customMessage: editsPreview,
    action: isSherif ? "edits_by_sherif" : "rejected",
  });

  if (workerIds.length > 0) {
    await Promise.all(
      workerIds.map((wid) =>
        addDoc(collection(db, "alerts"), {
          recipients: [wid],
          title: copy.alertTitle,
          message: copy.alertMessage,
          type: "task",
          taskId: task.id,
          projectId: task.projectId || null,
          projectName: projectName || task.projectName || null,
          taskStage: targetStatus,
          assignedByName: assignedByName || actor.name,
          assignedByEmail: assignedByEmail || actor.email,
          workerNames,
          finishedAtIso,
          editsCount: createdItems.length,
          editsPreview,
          returnedBySherif: isSherif,
          priority: "high",
          isRead: false,
          createdAt: serverTimestamp(),
          sentAt: serverTimestamp(),
          sentBy: actor.name,
        }).catch(() => {}),
      ),
    );
    void sendExpoPushToWorkers(db, {
      recipientUids: workerIds,
      title: copy.pushTitle,
      body: copy.pushBody,
      taskId: task.id,
      taskTitle: task.title,
      urgent: true,
    }).catch(() => {});
  }

  void notifyAdmins(db, {
    targetRoles: ownerEmails.length > 0 ? ["super_admin", "ops_admin"] : ["super_admin"],
    targetEmails: ownerEmails.length > 0 ? ownerEmails : undefined,
    category: "task",
    eventType: isSherif ? "task_returned_by_sherif" : "task_edits_added",
    taskStage: targetStatus,
    title: isSherif
      ? `✏️ Edits by Sherif: ${task.title}`
      : `✏️ Edits by ${actor.name}: ${task.title}`,
    body: `${actor.name} added ${createdItems.length} file edit${createdItems.length === 1 ? "" : "s"} on "${task.title}" — ${editsPreview}`,
    href,
    actorUid: currentUser?.uid,
    actorName: actor.name,
    assignedByName,
    assignedByEmail,
    workerNames,
    finishedAtIso,
    editsCount: createdItems.length,
    editsPreview,
    returnedBySherif: isSherif,
    taskId: task.id,
    projectId: task.projectId,
    urgent: true,
  });

  void logActivity({
    action: "rejected",
    entity: "task",
    entityId: task.id,
    label: task.title,
    detail: `${isSherif ? "Edits by Sherif" : `Edits by ${actor.name}`}: ${editsPreview}`,
  });

  return mergedEdits;
}
