"use client";

import { useState } from "react";
import {
  addDoc,
  arrayUnion,
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  updateDoc,
  where,
} from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import {
  getAccountManagerDirectory,
  getAccountManagerProfile,
  type AdminRole,
} from "@/lib/admin/nav";
import type {
  AdminAiAssignProjectAmDraft,
  AdminAiCreateProjectDraft,
  AdminAiCreateWorkspaceAccountDraft,
  AdminAiReviewExceptionDraft,
  AdminAiReviewWorkerDraft,
  AdminAiUpdateTaskDraft,
} from "@/lib/admin/adminAiTypes";
import { toast } from "@/lib/admin/feedback";
import { logActivity } from "@/lib/admin/activity";
import {
  buildTaskReassignAttribution,
  formatTaskAssignAlertCopy,
  resolveTaskActor,
} from "@/lib/admin/taskAttribution";
import { notifyAdmins } from "@/lib/adminNotifications";
import { sendExpoPushToWorkers } from "@/lib/chatNotifications";
import { sendProjectMessage } from "@/lib/projectChat";
import {
  approveTaskBySherif,
  returnTaskWithFileEdits,
  sendTaskToSherifReview,
} from "@/lib/admin/taskWorkflow";
import type { TaskRow } from "@/components/admin/projects/types";
import { computeAllowedShiftMs } from "@/lib/admin/shiftLifecycle";
import { WORKSPACE_ACCOUNTS_COLLECTION, type WorkspaceAccount } from "@/lib/admin/workspace";
import { createWorkspaceAccount, setProjectAccountManagers } from "@/lib/admin/workspaceStore";
import { getAssigneeIds } from "@/components/admin/projects/types";

export interface AiActionScopedProject {
  id: string;
  name: string;
  accountId?: string | null;
  accountManagerEmail?: string | null;
}

export interface AiActionScopedAccount {
  id: string;
  name: string;
  ownerEmail?: string | null;
}

export interface AiActionWorkerOption {
  id: string;
  name: string;
  department: string;
}

export type ExecutableAgentDraft =
  | AdminAiUpdateTaskDraft
  | AdminAiCreateProjectDraft
  | AdminAiCreateWorkspaceAccountDraft
  | AdminAiAssignProjectAmDraft
  | AdminAiReviewExceptionDraft
  | AdminAiReviewWorkerDraft;

interface Props {
  draft: ExecutableAgentDraft;
  role: AdminRole;
  scopedProjects: AiActionScopedProject[];
  scopedAccounts: AiActionScopedAccount[];
  approvedWorkers: AiActionWorkerOption[];
  done?: boolean;
  onMarkDone: (href?: string) => void;
  onOpenHref: (href: string) => void;
}

async function syncApprovedOvertimeToSession(workerId: string, exceptionDate: string): Promise<void> {
  if (!workerId || !exceptionDate) return;
  try {
    const sessionRef = doc(db, "workSessions", `${workerId}_${exceptionDate}`);
    const sessionSnap = await getDoc(sessionRef);
    if (!sessionSnap.exists()) return;
    const sessionData = sessionSnap.data();
    if (sessionData.isExternalMission === true) return;

    const reqSnap = await getDocs(
      query(collection(db, "exceptionRequests"), where("workerId", "==", workerId)),
    );
    let approvedMins = 0;
    reqSnap.forEach((d) => {
      const data = d.data();
      if (
        data.type === "overtime" &&
        data.status === "approved" &&
        data.exceptionDate === exceptionDate
      ) {
        const mins = Number(data.lateMinutes ?? data.overtimeMinutes ?? 0);
        if (Number.isFinite(mins) && mins > 0) approvedMins += mins;
      }
    });

    const std =
      typeof sessionData.standardHours === "number" && sessionData.standardHours > 0
        ? sessionData.standardHours
        : 8;
    const allowedShiftMs = computeAllowedShiftMs(std, approvedMins);
    await updateDoc(sessionRef, {
      overtimeMinutes: approvedMins,
      allowedShiftMs,
      standardHours: std,
      lastUpdated: serverTimestamp(),
    });
  } catch {
    /* non-fatal overtime sync */
  }
}

export async function executeAgentActionDraft(params: {
  draft: ExecutableAgentDraft;
  role: AdminRole;
  scopedProjects: AiActionScopedProject[];
  scopedAccounts: AiActionScopedAccount[];
  approvedWorkers: AiActionWorkerOption[];
}): Promise<{ href?: string; summary: string }> {
  const { draft, role, scopedAccounts, approvedWorkers } = params;
  const currentUser = auth.currentUser;
  const actor = resolveTaskActor(currentUser);
  const currentEmail = (actor.email || "").trim().toLowerCase();
  const isSuper = role === "super_admin";
  const canOps = role === "super_admin" || role === "ops_admin";
  const canHr = role === "super_admin" || role === "hr_admin";

  /* ── 1. UPDATE TASK (status / approve / reject / reassign) ── */
  if (draft.type === "update_task") {
    if (!canOps) throw new Error("Only Super Admin or Account Managers can update tasks.");
    const taskRef = doc(db, "tasks", draft.taskId);
    const snap = await getDoc(taskRef);
    if (!snap.exists()) throw new Error("Task not found in Firestore.");
    const data = snap.data();
    const taskTitle = String(data.title || draft.taskTitle || "Task");
    const projectId = typeof data.projectId === "string" ? data.projectId : undefined;
    const projectName = typeof data.projectName === "string" ? data.projectName : null;

    if (draft.action === "approve") {
      if (!isSuper) {
        throw new Error("Only Sherif (Super Admin) can approve and mark a task completed.");
      }
      await approveTaskBySherif(db, {
        task: { id: draft.taskId, ...data } as TaskRow,
        projectName,
        currentUser,
        callerRole: "super_admin",
      });
      const openHref = `/admin/tasks?task=${encodeURIComponent(draft.taskId)}`;
      return { href: openHref, summary: `Approved & completed "${taskTitle}" (Sherif)` };
    }

    if (draft.action === "reject") {
      const reason = draft.rejectionReason?.trim() || "Needs revision";
      await returnTaskWithFileEdits(db, {
        task: { id: draft.taskId, ...data } as TaskRow,
        projectName,
        currentUser,
        callerRole: role,
        newEdits: [
          {
            fileName: Array.isArray(data.submissions) && data.submissions[0]?.title
              ? String(data.submissions[0].title)
              : "General Deliverable",
            notes: reason,
          },
        ],
        targetStatus: "edit",
      });
      const openHref = isSuper
        ? `/admin/tasks?task=${encodeURIComponent(draft.taskId)}`
        : `/admin/workspace?tab=tasks&task=${encodeURIComponent(draft.taskId)}`;
      return {
        href: openHref,
        summary: isSuper
          ? `Returned "${taskTitle}" to AM Edit (Edits by Sherif)`
          : `Logged edit feedback on "${taskTitle}"`,
      };
    }

    if (draft.action === "reassign") {
      const nextIds = draft.assignedTo ?? [];
      if (nextIds.length === 0) throw new Error("Select at least one worker to reassign.");
      const workerNames = nextIds
        .map((id) => approvedWorkers.find((w) => w.id === id)?.name || id)
        .join(", ");
      const assignedToVal = nextIds.length === 1 ? nextIds[0] : nextIds;
      const reassignAttr = buildTaskReassignAttribution({
        actor,
        prevAssignedTo: data.assignedTo as string | string[] | undefined,
        nextAssignedTo: assignedToVal,
        assignedWorkerName: workerNames,
        prevHistory: Array.isArray(data.assignmentHistory) ? data.assignmentHistory : undefined,
        assignedAtValue: serverTimestamp(),
      });
      await updateDoc(taskRef, {
        assignedTo: assignedToVal,
        assignedWorkerName: workerNames,
        ...reassignAttr,
        updatedAt: serverTimestamp(),
      });
      const copy = formatTaskAssignAlertCopy({
        actorName: actor.name,
        taskTitle,
        projectName,
        action: "reassigned",
      });
      await Promise.all(
        nextIds.map((wid) =>
          addDoc(collection(db, "alerts"), {
            recipients: [wid],
            title: copy.alertTitle,
            message: copy.alertMessage,
            type: "task_assigned",
            taskId: draft.taskId,
            projectId: projectId || null,
            projectName,
            assignedByName: actor.name,
            assignedByEmail: actor.email,
            assignedByRole: actor.role,
            priority: String(data.priority || "medium"),
            isRead: false,
            createdAt: serverTimestamp(),
            sentAt: serverTimestamp(),
            sentBy: actor.name,
          }).catch(() => {}),
        ),
      );
      void sendExpoPushToWorkers(db, {
        recipientUids: nextIds,
        title: copy.pushTitle,
        body: copy.pushBody,
        taskId: draft.taskId,
        taskTitle,
      }).catch(() => {});
      const openHref = isSuper
        ? `/admin/tasks?task=${encodeURIComponent(draft.taskId)}`
        : `/admin/workspace?tab=tasks&task=${encodeURIComponent(draft.taskId)}`;
      void notifyAdmins(db, {
        targetRoles: ["super_admin"],
        category: "task",
        eventType: "task_assigned",
        title: `📋 Task Assigned by ${actor.name}: ${taskTitle}`,
        body: `${actor.name} reassigned "${taskTitle}" to ${workerNames} via MFT Super AI.`,
        href: openHref,
        actorUid: currentUser?.uid,
        actorName: actor.name,
        assignedByName: actor.name,
        assignedByEmail: actor.email,
        taskId: draft.taskId,
        projectId,
      });
      void logActivity({ action: "updated", entity: "task", entityId: draft.taskId, label: taskTitle, detail: `Reassigned to ${workerNames}` });
      return { href: openHref, summary: `Reassigned "${taskTitle}" to ${workerNames}` };
    }

    // Status update
    const nextStatus = draft.status || "in-progress";
    if (nextStatus === "completed" && !isSuper) {
      throw new Error("Only Sherif (Super Admin) can mark a task completed.");
    }
    if (nextStatus === "completed" && isSuper) {
      await approveTaskBySherif(db, {
        task: { id: draft.taskId, ...data } as TaskRow,
        projectName,
        currentUser,
        callerRole: "super_admin",
      });
      return {
        href: `/admin/tasks?task=${encodeURIComponent(draft.taskId)}`,
        summary: `Approved & completed "${taskTitle}" (Sherif)`,
      };
    }
    if (nextStatus === "pending-approval") {
      await sendTaskToSherifReview(db, {
        task: { id: draft.taskId, ...data } as TaskRow,
        projectName,
        currentUser,
        callerRole: role,
      });
      const openHref = isSuper
        ? `/admin/tasks?task=${encodeURIComponent(draft.taskId)}`
        : `/admin/workspace?tab=tasks&task=${encodeURIComponent(draft.taskId)}`;
      return { href: openHref, summary: `Sent "${taskTitle}" to Review by Sherif` };
    }
    await updateDoc(taskRef, {
      status: nextStatus,
      updatedAt: serverTimestamp(),
    });
    const workerIds = getAssigneeIds(data.assignedTo as string | string[] | undefined);
    const copy = formatTaskAssignAlertCopy({
      actorName: actor.name,
      taskTitle,
      projectName,
      customMessage: `moved to ${nextStatus.replace(/-/g, " ")}`,
      action: "status",
    });
    if (workerIds.length > 0) {
      void sendExpoPushToWorkers(db, {
        recipientUids: workerIds,
        title: copy.pushTitle,
        body: copy.pushBody,
        taskId: draft.taskId,
        taskTitle,
      }).catch(() => {});
    }
    const openHref = isSuper
      ? `/admin/tasks?task=${encodeURIComponent(draft.taskId)}`
      : `/admin/workspace?tab=tasks&task=${encodeURIComponent(draft.taskId)}`;
    void logActivity({ action: "status", entity: "task", entityId: draft.taskId, label: taskTitle, detail: `→ ${nextStatus}` });
    return { href: openHref, summary: `Moved "${taskTitle}" to ${nextStatus}` };
  }

  /* ── 2. CREATE PROJECT ── */
  if (draft.type === "create_project") {
    if (!canOps) throw new Error("Only Super Admin or Account Managers can create projects.");
    const cleanName = draft.name.trim();
    if (!cleanName) throw new Error("Project name is required.");

    const linkedAcc = draft.accountId
      ? scopedAccounts.find((a) => a.id === draft.accountId) ?? null
      : null;
    const amEmails = isSuper
      ? Array.from(
          new Set(
            [
              ...(draft.accountManagerEmails ?? []),
              ...(linkedAcc?.ownerEmail ? [linkedAcc.ownerEmail] : []),
            ]
              .map((e) => e.trim().toLowerCase())
              .filter(Boolean),
          ),
        )
      : currentEmail
        ? [currentEmail]
        : [];
    const amNames = amEmails.map((em) => getAccountManagerProfile(em).name);
    const resolvedClient = draft.clientName?.trim() || linkedAcc?.name || "";
    const kickoff = `Project "${cleanName}" created${resolvedClient ? ` for ${resolvedClient}` : ""}. Group chat is live!`;

    const ref = await addDoc(collection(db, "projects"), {
      name: cleanName,
      clientName: resolvedClient || null,
      description: draft.description?.trim() || "",
      projectTypes: [],
      status: draft.status || "active",
      startDate: null,
      endDate: null,
      memberIds: [],
      accountId: linkedAcc?.id ?? null,
      accountIds: linkedAcc ? [linkedAcc.id] : [],
      accountManagerEmail: amEmails[0] ?? null,
      accountManagerEmails: amEmails,
      accountManagerName: amNames[0] ?? null,
      accountManagerNames: amNames,
      createdByUid: actor.uid,
      createdByEmail: isSuper ? actor.email : currentEmail,
      createdByName: actor.name,
      lastMessageAt: serverTimestamp(),
      lastMessageText: kickoff.slice(0, 120),
      lastMessageSender: actor.name,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    if (linkedAcc) {
      await updateDoc(doc(db, WORKSPACE_ACCOUNTS_COLLECTION, linkedAcc.id), {
        linkedProjectIds: arrayUnion(ref.id),
        updatedAt: serverTimestamp(),
      }).catch(() => {});
    }

    await sendProjectMessage(db, {
      projectId: ref.id,
      projectName: cleanName,
      text: kickoff,
      senderUid: currentUser?.uid || actor.uid || "admin",
      senderName: actor.name,
      senderRole: "admin",
      isSystem: true,
      recipientWorkerIds: [],
      ownerEmail: amEmails[0] ?? null,
      senderIsOpsAdmin: !isSuper,
    }).catch(() => {});

    const openHref = isSuper
      ? `/admin/projects?project=${encodeURIComponent(ref.id)}`
      : `/admin/workspace?tab=projects&project=${encodeURIComponent(ref.id)}`;

    const otherAms = amEmails.filter((e) => e !== currentEmail);
    void notifyAdmins(db, {
      ...(isSuper && otherAms.length > 0
        ? { targetRoles: ["super_admin", "ops_admin"] as AdminRole[], targetEmails: otherAms }
        : { targetRoles: ["super_admin"] as AdminRole[] }),
      category: "project",
      eventType: "project_created",
      title: `📁 New Project Created: ${cleanName}`,
      body: `${actor.name} created project "${cleanName}" via MFT Super AI.`,
      href: openHref,
      actorUid: currentUser?.uid,
      actorName: actor.name,
      projectId: ref.id,
    });
    void logActivity({ action: "created", entity: "project", entityId: ref.id, label: cleanName, detail: "Created via MFT Super AI" });
    return { href: openHref, summary: `Created project "${cleanName}"` };
  }

  /* ── 3. CREATE WORKSPACE ACCOUNT ── */
  if (draft.type === "create_workspace_account") {
    if (!canOps) throw new Error("Only Super Admin or Account Managers can create workspace accounts.");
    const cleanName = draft.name.trim();
    if (!cleanName) throw new Error("Account name is required.");
    await createWorkspaceAccount(
      {
        name: cleanName,
        industry: draft.industry || "",
        status: draft.status || "active",
        priority: draft.priority || "normal",
        ownerEmail: isSuper ? draft.ownerEmail || currentEmail : currentEmail,
        notes: draft.notes || "",
        services: draft.services || [],
      },
      {
        uid: currentUser?.uid,
        email: currentEmail,
        name: actor.name,
        isSuperAdmin: isSuper,
      },
    );
    const openHref = "/admin/workspace?tab=accounts";
    return { href: openHref, summary: `Created account "${cleanName}"` };
  }

  /* ── 4. ASSIGN PROJECT ACCOUNT MANAGERS (SUPER ADMIN ONLY) ── */
  if (draft.type === "assign_project_am") {
    if (!isSuper) throw new Error("Only Super Admin can assign Account Managers to a project.");
    const projSnap = await getDoc(doc(db, "projects", draft.projectId));
    if (!projSnap.exists()) throw new Error("Project not found.");
    const pData = projSnap.data();
    const accSnap = await getDocs(collection(db, WORKSPACE_ACCOUNTS_COLLECTION));
    const allAccounts: WorkspaceAccount[] = accSnap.docs.map((d) => {
      const a = d.data();
      return {
        id: d.id,
        name: String(a.name || "Account"),
        status: (String(a.status || "active") as WorkspaceAccount["status"]) || "active",
        priority: (String(a.priority || "normal") as WorkspaceAccount["priority"]) || "normal",
        ownerEmail: String(a.ownerEmail || "").toLowerCase(),
        ownerName: String(a.ownerName || a.ownerEmail || "AM"),
        createdByEmail: String(a.createdByEmail || a.ownerEmail || "").toLowerCase(),
        createdByName: String(a.createdByName || a.ownerName || "AM"),
        linkedProjectIds: Array.isArray(a.linkedProjectIds) ? a.linkedProjectIds.map(String) : [],
      };
    });
    const projName = String(pData.name || draft.projectName || "Project");
    await setProjectAccountManagers({
      project: {
        id: draft.projectId,
        name: projName,
        accountId: typeof pData.accountId === "string" ? pData.accountId : null,
        accountIds: Array.isArray(pData.accountIds) ? pData.accountIds.map(String) : null,
        accountManagerEmail: typeof pData.accountManagerEmail === "string" ? pData.accountManagerEmail : null,
        accountManagerEmails: Array.isArray(pData.accountManagerEmails)
          ? pData.accountManagerEmails.map(String)
          : null,
      },
      nextOwnerEmails: draft.accountManagerEmails,
      allAccounts,
    });
    const amLabel = draft.accountManagerEmails.map((e) => getAccountManagerProfile(e).name).join(" + ");
    const openHref = `/admin/projects?project=${encodeURIComponent(draft.projectId)}`;
    return { href: openHref, summary: `Assigned ${amLabel} to "${projName}"` };
  }

  /* ── 5. REVIEW EXCEPTION (APPROVE / REJECT — HR / SUPER, BLOCKS SELF-APPROVAL) ── */
  if (draft.type === "review_exception") {
    if (!canHr) throw new Error("Only Super Admin or HR Admin can review exception requests.");
    const exRef = doc(db, "exceptionRequests", draft.exceptionId);
    const snap = await getDoc(exRef);
    if (!snap.exists()) throw new Error("Exception request not found.");
    const data = snap.data();
    const workerId = String(data.workerId || draft.workerId || "");
    if (!isSuper && currentUser?.uid && workerId === currentUser.uid) {
      throw new Error("HR Admin cannot approve or reject their own exception request. Super Admin must review it.");
    }
    const workerName = String(data.workerName || draft.workerName || "Worker");
    const exType = String(data.type || draft.exceptionType || "exception");
    const exDate = String(data.exceptionDate || data.date || draft.exceptionDate || "").slice(0, 10);
    const note = draft.reviewNote?.trim() || "";

    await updateDoc(exRef, {
      status: draft.decision,
      reviewedBy: actor.name,
      reviewedByEmail: actor.email,
      reviewedAt: serverTimestamp(),
      ...(note ? { adminResponse: note } : {}),
    });

    if (exType === "overtime" && workerId && exDate) {
      await syncApprovedOvertimeToSession(workerId, exDate);
    }

    if (workerId) {
      const title =
        draft.decision === "approved"
          ? `Request Approved (${exType})`
          : `Request Rejected (${exType})`;
      const message =
        draft.decision === "approved"
          ? `${actor.name} approved your ${exType} request for ${exDate || "your shift"}${note ? ` — ${note}` : ""}.`
          : `${actor.name} rejected your ${exType} request for ${exDate || "your shift"}${note ? `: ${note}` : "."}`;
      await addDoc(collection(db, "alerts"), {
        recipients: [workerId],
        title,
        message,
        type: "schedule",
        priority: draft.decision === "approved" ? "medium" : "high",
        isRead: false,
        createdAt: serverTimestamp(),
        sentAt: serverTimestamp(),
        sentBy: actor.name,
      }).catch(() => {});
      void sendExpoPushToWorkers(db, {
        recipientUids: [workerId],
        title,
        body: message,
        tab: "alerts",
      }).catch(() => {});
    }

    void notifyAdmins(db, {
      targetRoles: ["super_admin", "hr_admin"],
      category: "hr",
      eventType: `exception_${draft.decision}`,
      title: `${draft.decision === "approved" ? "✅" : "❌"} Exception ${draft.decision}: ${workerName}`,
      body: `${actor.name} ${draft.decision} ${workerName}'s ${exType} request (${exDate}) via MFT Super AI.`,
      href: "/admin/exceptions",
      actorUid: currentUser?.uid,
      actorName: actor.name,
      entityId: draft.exceptionId,
    });
    void logActivity({
      action: draft.decision,
      entity: "exception",
      entityId: draft.exceptionId,
      label: `${exType} · ${workerName}`,
      detail: note || "Via MFT Super AI",
    });
    return { href: "/admin/exceptions", summary: `${draft.decision} ${workerName}'s ${exType}` };
  }

  /* ── 6. REVIEW WORKER (APPROVE / REJECT — HR / SUPER) ── */
  if (!canHr) throw new Error("Only Super Admin or HR Admin can approve or reject worker accounts.");
  const wRef = doc(db, "workers", draft.workerId);
  const wSnap = await getDoc(wRef);
  if (!wSnap.exists()) throw new Error("Worker record not found.");
  const wData = wSnap.data();
  const workerName =
    `${String(wData.firstName || "").trim()} ${String(wData.lastName || "").trim()}`.trim() ||
    draft.workerName ||
    draft.workerId;

  await updateDoc(wRef, {
    status: draft.decision,
    ...(draft.decision === "approved"
      ? { approvedAt: serverTimestamp(), approvedBy: actor.name }
      : { rejectedAt: serverTimestamp(), rejectedBy: actor.name }),
    updatedAt: serverTimestamp(),
  });

  await addDoc(collection(db, "alerts"), {
    recipients: [draft.workerId],
    title: draft.decision === "approved" ? "Account Approved 🎉" : "Registration Declined",
    message:
      draft.decision === "approved"
        ? `Welcome to MFT Studio! ${actor.name} approved your account.`
        : `Your registration was declined by ${actor.name}.`,
    type: "schedule",
    priority: "high",
    isRead: false,
    createdAt: serverTimestamp(),
    sentAt: serverTimestamp(),
    sentBy: actor.name,
  }).catch(() => {});

  void notifyAdmins(db, {
    targetRoles: ["super_admin", "hr_admin"],
    category: "hr",
    eventType: `worker_${draft.decision}`,
    title: `${draft.decision === "approved" ? "✅" : "❌"} Worker ${draft.decision}: ${workerName}`,
    body: `${actor.name} ${draft.decision} worker registration for ${workerName} via MFT Super AI.`,
    href: "/admin/workers",
    actorUid: currentUser?.uid,
    actorName: actor.name,
    entityId: draft.workerId,
  });
  void logActivity({
    action: draft.decision,
    entity: "worker",
    entityId: draft.workerId,
    label: workerName,
    detail: "Via MFT Super AI",
  });
  return { href: "/admin/workers", summary: `${draft.decision} worker ${workerName}` };
}

export default function AiActionCard({
  draft,
  role,
  scopedProjects,
  scopedAccounts,
  approvedWorkers,
  done,
  onMarkDone,
  onOpenHref,
}: Props) {
  const isSuper = role === "super_admin";
  const amDirectory = getAccountManagerDirectory();

  const [busy, setBusy] = useState(false);
  const [openHref, setOpenHref] = useState<string | undefined>(undefined);

  // Local editable state per draft kind
  const [projName, setProjName] = useState(draft.type === "create_project" ? draft.name : "");
  const [projClient, setProjClient] = useState(draft.type === "create_project" ? draft.clientName ?? "" : "");
  const [projDesc, setProjDesc] = useState(draft.type === "create_project" ? draft.description ?? "" : "");
  const [projAccId, setProjAccId] = useState(draft.type === "create_project" ? draft.accountId ?? "" : "");
  const [projAms, setProjAms] = useState<string[]>(
    draft.type === "create_project"
      ? draft.accountManagerEmails ?? []
      : draft.type === "assign_project_am"
        ? draft.accountManagerEmails
        : [],
  );

  const [accName, setAccName] = useState(draft.type === "create_workspace_account" ? draft.name : "");
  const [accIndustry, setAccIndustry] = useState(draft.type === "create_workspace_account" ? draft.industry ?? "" : "");
  const [accPrio, setAccPrio] = useState<"high" | "normal" | "low">(
    draft.type === "create_workspace_account" ? draft.priority ?? "normal" : "normal",
  );
  const [accOwner, setAccOwner] = useState(
    draft.type === "create_workspace_account" ? draft.ownerEmail ?? "" : "",
  );
  const [accNotes, setAccNotes] = useState(draft.type === "create_workspace_account" ? draft.notes ?? "" : "");

  const [assignProjId, setAssignProjId] = useState(
    draft.type === "assign_project_am" ? draft.projectId : "",
  );

  const [taskAction, setTaskAction] = useState<AdminAiUpdateTaskDraft["action"]>(
    draft.type === "update_task" ? draft.action : "approve",
  );
  const [taskStatus, setTaskStatus] = useState<NonNullable<AdminAiUpdateTaskDraft["status"]>>(
    draft.type === "update_task" ? draft.status ?? "in-progress" : "in-progress",
  );
  const [taskReason, setTaskReason] = useState(
    draft.type === "update_task" ? draft.rejectionReason ?? "" : "",
  );
  const [taskWorkers, setTaskWorkers] = useState<string[]>(
    draft.type === "update_task" ? draft.assignedTo ?? [] : [],
  );

  const [decision, setDecision] = useState<"approved" | "rejected">(
    draft.type === "review_exception" || draft.type === "review_worker"
      ? draft.decision
      : "approved",
  );
  const [reviewNote, setReviewNote] = useState(
    draft.type === "review_exception" ? draft.reviewNote ?? "" : "",
  );

  const toggleAm = (email: string) => {
    setProjAms((prev) =>
      prev.includes(email) ? prev.filter((x) => x !== email) : [...prev, email],
    );
  };

  const buildEditedDraft = (): ExecutableAgentDraft => {
    if (draft.type === "create_project") {
      return {
        ...draft,
        name: projName.trim(),
        clientName: projClient.trim() || undefined,
        description: projDesc.trim(),
        accountId: projAccId || undefined,
        accountManagerEmails: isSuper ? projAms : undefined,
      };
    }
    if (draft.type === "create_workspace_account") {
      return {
        ...draft,
        name: accName.trim(),
        industry: accIndustry.trim() || undefined,
        priority: accPrio,
        ownerEmail: isSuper ? accOwner || undefined : undefined,
        notes: accNotes.trim() || undefined,
      };
    }
    if (draft.type === "assign_project_am") {
      return {
        ...draft,
        projectId: assignProjId,
        accountManagerEmails: projAms,
      };
    }
    if (draft.type === "update_task") {
      return {
        ...draft,
        action: taskAction,
        status: taskStatus,
        rejectionReason: taskReason.trim() || undefined,
        assignedTo: taskWorkers,
      };
    }
    if (draft.type === "review_exception") {
      return {
        ...draft,
        decision,
        reviewNote: reviewNote.trim() || undefined,
      };
    }
    return {
      ...draft,
      decision,
    };
  };

  const handleExecute = async () => {
    setBusy(true);
    try {
      const res = await executeAgentActionDraft({
        draft: buildEditedDraft(),
        role,
        scopedProjects,
        scopedAccounts,
        approvedWorkers,
      });
      setOpenHref(res.href);
      toast.success(res.summary);
      onMarkDone(res.href);
    } catch (err) {
      toast.error("Action failed", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const headerMap: Record<ExecutableAgentDraft["type"], { label: string; color: string; cta: string }> = {
    update_task: { label: "Confirmed Action · Update Task", color: "text-amber-700 dark:text-amber-400", cta: "Confirm Task Update" },
    create_project: { label: "Confirmed Action · Create Project", color: "text-sky-700 dark:text-sky-400", cta: "Create Project" },
    create_workspace_account: { label: "Confirmed Action · Add Account", color: "text-violet-700 dark:text-violet-400", cta: "Create Account" },
    assign_project_am: { label: "Confirmed Action · Assign Project AM", color: "text-indigo-700 dark:text-indigo-400", cta: "Save Project AMs" },
    review_exception: { label: "Confirmed Action · Review Exception", color: "text-emerald-700 dark:text-emerald-400", cta: decision === "approved" ? "Approve Exception" : "Reject Exception" },
    review_worker: { label: "Confirmed Action · Review Worker", color: "text-emerald-700 dark:text-emerald-400", cta: decision === "approved" ? "Approve Worker" : "Reject Worker" },
  };
  const meta = headerMap[draft.type];

  return (
    <div
      dir="ltr"
      className="mt-3 rounded-xl border border-zinc-200 bg-white p-3 text-xs shadow-xs dark:border-zinc-700 dark:bg-zinc-900"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className={`font-code text-[10px] font-bold uppercase tracking-wider ${meta.color}`}>
          {meta.label}
        </span>
        {done && (
          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-700">
            ✓ Done
          </span>
        )}
      </div>

      <div className="space-y-2">
        {draft.type === "create_project" && (
          <>
            <input
              type="text"
              value={projName}
              disabled={done || busy}
              onChange={(e) => setProjName(e.target.value)}
              placeholder="Project name"
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs font-semibold text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-white"
            />
            <div className="grid grid-cols-2 gap-1.5">
              <input
                type="text"
                value={projClient}
                disabled={done || busy}
                onChange={(e) => setProjClient(e.target.value)}
                placeholder="Client name"
                className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
              />
              <select
                value={projAccId}
                disabled={done || busy}
                onChange={(e) => setProjAccId(e.target.value)}
                className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
              >
                <option value="">No linked account</option>
                {scopedAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </div>
            <textarea
              rows={2}
              value={projDesc}
              disabled={done || busy}
              onChange={(e) => setProjDesc(e.target.value)}
              placeholder="Description (optional)"
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11px] text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
            />
            {isSuper && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] font-semibold text-zinc-500">AMs:</span>
                {amDirectory.map((am) => {
                  const active = projAms.includes(am.email);
                  return (
                    <button
                      key={am.email}
                      type="button"
                      disabled={done || busy}
                      onClick={() => toggleAm(am.email)}
                      className={`rounded-full border px-2 py-0.5 text-[10.5px] font-semibold cursor-pointer ${
                        active
                          ? "border-sky-500 bg-sky-600 text-white"
                          : "border-zinc-200 bg-zinc-50 text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                      }`}
                    >
                      {am.name}
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}

        {draft.type === "create_workspace_account" && (
          <>
            <input
              type="text"
              value={accName}
              disabled={done || busy}
              onChange={(e) => setAccName(e.target.value)}
              placeholder="Client / Account name"
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs font-semibold text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-white"
            />
            <div className="grid grid-cols-2 gap-1.5">
              <input
                type="text"
                value={accIndustry}
                disabled={done || busy}
                onChange={(e) => setAccIndustry(e.target.value)}
                placeholder="Industry"
                className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
              />
              <select
                value={accPrio}
                disabled={done || busy}
                onChange={(e) => setAccPrio(e.target.value as "high" | "normal" | "low")}
                className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
              >
                <option value="high">High priority</option>
                <option value="normal">Normal</option>
                <option value="low">Low</option>
              </select>
            </div>
            {isSuper && (
              <select
                value={accOwner}
                disabled={done || busy}
                onChange={(e) => setAccOwner(e.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
              >
                <option value="">Owner: Super Admin</option>
                {amDirectory.map((am) => (
                  <option key={am.email} value={am.email}>
                    Owner: {am.name} ({am.email})
                  </option>
                ))}
              </select>
            )}
            <textarea
              rows={2}
              value={accNotes}
              disabled={done || busy}
              onChange={(e) => setAccNotes(e.target.value)}
              placeholder="Notes (optional)"
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11px] text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
            />
          </>
        )}

        {draft.type === "assign_project_am" && (
          <>
            <select
              value={assignProjId}
              disabled={done || busy}
              onChange={(e) => setAssignProjId(e.target.value)}
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs font-semibold text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-white"
            >
              {!scopedProjects.some((p) => p.id === assignProjId) && assignProjId && (
                <option value={assignProjId}>{draft.projectName || assignProjId}</option>
              )}
              {scopedProjects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10.5px] font-semibold text-zinc-500">Assign AM(s):</span>
              {amDirectory.map((am) => {
                const active = projAms.includes(am.email);
                return (
                  <button
                    key={am.email}
                    type="button"
                    disabled={done || busy}
                    onClick={() => toggleAm(am.email)}
                    className={`rounded-full border px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
                      active
                        ? "border-indigo-500 bg-indigo-600 text-white"
                        : "border-zinc-200 bg-zinc-50 text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                    }`}
                  >
                    {active ? "✓ " : ""}
                    {am.name}
                  </button>
                );
              })}
            </div>
          </>
        )}

        {draft.type === "update_task" && (
          <>
            <p className="font-semibold text-zinc-900 dark:text-white">
              {draft.taskTitle || `Task #${draft.taskId.slice(-6)}`}
            </p>
            <div className="grid grid-cols-2 gap-1.5">
              <select
                value={taskAction}
                disabled={done || busy}
                onChange={(e) => setTaskAction(e.target.value as AdminAiUpdateTaskDraft["action"])}
                className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
              >
                {role === "super_admin" && (
                  <option value="approve">Accept &amp; Complete (Sherif)</option>
                )}
                <option value="reject">
                  {role === "super_admin" ? "Return to Edit (Edits by Sherif)" : "Request Edits"}
                </option>
                <option value="status">Change Stage</option>
                <option value="reassign">Reassign Worker</option>
              </select>
              {taskAction === "status" && (
                <select
                  value={taskStatus}
                  disabled={done || busy}
                  onChange={(e) =>
                    setTaskStatus(e.target.value as NonNullable<AdminAiUpdateTaskDraft["status"]>)
                  }
                  className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
                >
                  <option value="assigned">Assigned</option>
                  <option value="in-progress">In Progress</option>
                  <option value="edit">AM Edit</option>
                  <option value="pending-approval">Review by Sherif</option>
                  {role === "super_admin" && <option value="completed">Completed (Sherif)</option>}
                </select>
              )}
            </div>
            {taskAction === "reject" && (
              <input
                type="text"
                value={taskReason}
                disabled={done || busy}
                onChange={(e) => setTaskReason(e.target.value)}
                placeholder="Revision feedback for worker"
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11px] text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-white"
              />
            )}
            {taskAction === "reassign" && (
              <select
                value={taskWorkers[0] ?? ""}
                disabled={done || busy}
                onChange={(e) => setTaskWorkers(e.target.value ? [e.target.value] : [])}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
              >
                <option value="">Choose worker…</option>
                {approvedWorkers.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} ({w.department})
                  </option>
                ))}
              </select>
            )}
          </>
        )}

        {draft.type === "review_exception" && (
          <>
            <p className="font-semibold text-zinc-900 dark:text-white">
              {draft.workerName || "Worker"} ·{" "}
              <span className="font-code text-[11px] uppercase text-zinc-500">
                {draft.exceptionType || "exception"}
              </span>
              {draft.exceptionDate ? ` · ${draft.exceptionDate}` : ""}
            </p>
            <div className="flex gap-1.5">
              {(["approved", "rejected"] as const).map((opt) => (
                <button
                  key={opt}
                  type="button"
                  disabled={done || busy}
                  onClick={() => setDecision(opt)}
                  className={`flex-1 rounded-lg border py-1 text-[11px] font-semibold capitalize cursor-pointer ${
                    decision === opt
                      ? opt === "approved"
                        ? "border-emerald-600 bg-emerald-600 text-white"
                        : "border-red-600 bg-red-600 text-white"
                      : "border-zinc-200 bg-zinc-50 text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                  }`}
                >
                  {opt}
                </button>
              ))}
            </div>
            <input
              type="text"
              value={reviewNote}
              disabled={done || busy}
              onChange={(e) => setReviewNote(e.target.value)}
              placeholder="Review note (optional)"
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11px] text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-white"
            />
          </>
        )}

        {draft.type === "review_worker" && (
          <>
            <p className="font-semibold text-zinc-900 dark:text-white">
              {draft.workerName || draft.workerId}
              {draft.department ? ` (${draft.department})` : ""}
            </p>
            <div className="flex gap-1.5">
              {(["approved", "rejected"] as const).map((opt) => (
                <button
                  key={opt}
                  type="button"
                  disabled={done || busy}
                  onClick={() => setDecision(opt)}
                  className={`flex-1 rounded-lg border py-1 text-[11px] font-semibold capitalize cursor-pointer ${
                    decision === opt
                      ? opt === "approved"
                        ? "border-emerald-600 bg-emerald-600 text-white"
                        : "border-red-600 bg-red-600 text-white"
                      : "border-zinc-200 bg-zinc-50 text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                  }`}
                >
                  {opt}
                </button>
              ))}
            </div>
          </>
        )}

        {!done ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleExecute()}
            className="w-full rounded-lg bg-zinc-950 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-red-600 disabled:opacity-50 dark:bg-red-600 dark:hover:bg-red-700 cursor-pointer"
          >
            {busy ? "Executing…" : meta.cta}
          </button>
        ) : openHref ? (
          <button
            type="button"
            onClick={() => onOpenHref(openHref)}
            className="w-full rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-100 cursor-pointer"
          >
            Open in Studio →
          </button>
        ) : null}
      </div>
    </div>
  );
}
