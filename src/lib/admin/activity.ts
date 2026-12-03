"use client";

import { addDoc, collection, serverTimestamp } from "firebase/firestore";
import { auth, db } from "@/lib/firebase";

export type ActivityEntity =
  | "workspace"
  | "project"
  | "task"
  | "worker"
  | "exception"
  | "submission"
  | "hr"
  | "session"
  | "auth";

export type ActivityAction =
  | "created"
  | "updated"
  | "deleted"
  | "approved"
  | "rejected"
  | "assigned"
  | "status"
  | "sent"
  | "exported"
  | "signed-in"
  | "signed-out";

export interface ActivityInput {
  action: ActivityAction;
  entity: ActivityEntity;
  /** Human readable label, e.g. the task title or worker name. */
  label: string;
  entityId?: string;
  /** Optional extra detail line (e.g. "status → done"). */
  detail?: string;
}

export const ACTIVITY_COLLECTION = "activityLog";

/**
 * Record an admin action in the audit log. Never throws – logging must not
 * break the actual operation.
 */
export async function logActivity(input: ActivityInput): Promise<void> {
  try {
    const u = auth.currentUser;
    if (typeof window !== "undefined" && u) {
      try {
        const token = await u.getIdToken();
        if (token) {
          const res = await fetch("/api/admin/activity", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              action: input.action,
              entity: input.entity,
              label: input.label,
              entityId: input.entityId ?? null,
              detail: input.detail ?? null,
            }),
          });
          if (res.ok) {
            const json = (await res.json().catch(() => null)) as {
              ok?: boolean;
              configured?: boolean;
              source?: string;
            } | null;
            if (json?.ok && json.configured && json.source === "supabase") {
              return;
            }
          }
        }
      } catch {
        /* fall through to Firestore fallback */
      }
    }

    await addDoc(collection(db, ACTIVITY_COLLECTION), {
      ...input,
      entityId: input.entityId ?? null,
      detail: input.detail ?? null,
      actorEmail: u?.email ?? "unknown",
      actorUid: u?.uid ?? null,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    console.warn("[activity] failed to log", err);
  }
}
