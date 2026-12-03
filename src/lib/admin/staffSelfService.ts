/**
 * Firestore subscriptions & transactional/validated write helpers for
 * Account Manager (`ops_admin`) and HR Staff (`hr_admin`) self-service requests.
 *
 * Strictly privacy-scoped: every query uses `where("workerId", "==", uid)` or
 * `doc(db, "workers", uid)` so no other worker's HR data is ever read or exposed.
 */

import {
  addDoc,
  collection,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  updateDoc,
  where,
  type Firestore,
  type Unsubscribe,
} from "firebase/firestore";
import { db as defaultDb } from "@/lib/firebase";
import { compressImage, type CompressedImage } from "@/lib/admin/imageCompress";
import { getPayrollCycleRange, type PayrollAdjustment } from "@/lib/admin/hrReports";
import {
  POLICY_2026_DEFAULTS,
  type PermissionLedgerEntry,
  type Policy2026Config,
  type ReimbursementType,
} from "@/lib/admin/hrPolicy2026";
import { cairoYmd } from "@/lib/admin/cairoTime";
import { notifyAdmins } from "@/lib/adminNotifications";
import { getStaffRoleBadgeLabel, type StaffShiftRole } from "@/lib/admin/staffShiftLifecycle";
import {
  buildStaffExceptionPayload,
  buildStaffMissionPayload,
  isDuplicateReceiptHash,
  STAFF_EXCEPTION_META,
  validateStaffReimbursementSubmission,
  type BuildStaffExceptionInput,
  type PayrollCycleYmdRange,
  type StaffExceptionRecord,
  type StaffReimbursementRecord,
  type StaffWorkerProfile,
} from "./staffSelfServiceLogic";

export * from "./staffSelfServiceLogic";

function createdAtMs(docData: {
  createdAt?: { toDate?: () => Date } | null;
  submittedAt?: { toDate?: () => Date } | null;
}): number {
  const d1 = docData.createdAt?.toDate?.()?.getTime?.();
  if (typeof d1 === "number" && Number.isFinite(d1)) return d1;
  const d2 = docData.submittedAt?.toDate?.()?.getTime?.();
  if (typeof d2 === "number" && Number.isFinite(d2)) return d2;
  return Date.now();
}

/** Converts `getPayrollCycleRange` Dates to Cairo `YYYY-MM-DD` strings. */
export function resolveStaffCycleYmdRange(
  targetDate: Date = new Date(),
  monthStartDay = 21,
): { startYmd: string; endYmd: string; label: string } {
  const { start, end, label } = getPayrollCycleRange(targetDate, monthStartDay);
  return {
    startYmd: cairoYmd(start),
    endYmd: cairoYmd(end),
    label,
  };
}

export function subscribeOwnPermissionLedger(
  uid: string,
  cb: (rows: PermissionLedgerEntry[]) => void,
  db: Firestore = defaultDb,
): Unsubscribe {
  if (!uid) {
    cb([]);
    return () => {};
  }
  return onSnapshot(
    query(collection(db, "permissionLedger"), where("workerId", "==", uid)),
    (snap) => {
      const rows = snap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<PermissionLedgerEntry, "id">),
      }));
      rows.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
      cb(rows);
    },
    (err) => {
      console.warn("[staffSelfService] permissionLedger subscription error:", err);
      cb([]);
    },
  );
}

export function subscribeOwnExceptions(
  uid: string,
  cb: (rows: StaffExceptionRecord[]) => void,
  db: Firestore = defaultDb,
): Unsubscribe {
  if (!uid) {
    cb([]);
    return () => {};
  }
  return onSnapshot(
    query(collection(db, "exceptionRequests"), where("workerId", "==", uid)),
    (snap) => {
      const rows = snap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<StaffExceptionRecord, "id">),
      }));
      rows.sort((a, b) => createdAtMs(b) - createdAtMs(a));
      cb(rows);
    },
    (err) => {
      console.warn("[staffSelfService] exceptionRequests subscription error:", err);
      cb([]);
    },
  );
}

export function subscribeOwnReimbursements(
  uid: string,
  cb: (rows: StaffReimbursementRecord[]) => void,
  db: Firestore = defaultDb,
): Unsubscribe {
  if (!uid) {
    cb([]);
    return () => {};
  }
  return onSnapshot(
    query(collection(db, "reimbursements"), where("workerId", "==", uid)),
    (snap) => {
      const rows = snap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<StaffReimbursementRecord, "id">),
      }));
      rows.sort((a, b) => createdAtMs(b) - createdAtMs(a));
      cb(rows);
    },
    (err) => {
      console.warn("[staffSelfService] reimbursements subscription error:", err);
      cb([]);
    },
  );
}

export function subscribeOwnPayrollAdjustments(
  uid: string,
  cb: (rows: PayrollAdjustment[]) => void,
  db: Firestore = defaultDb,
): Unsubscribe {
  if (!uid) {
    cb([]);
    return () => {};
  }
  return onSnapshot(
    query(collection(db, "payrollAdjustments"), where("workerId", "==", uid)),
    (snap) => {
      const rows = snap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<PayrollAdjustment, "id">),
      }));
      rows.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
      cb(rows);
    },
    (err) => {
      console.warn("[staffSelfService] payrollAdjustments subscription error:", err);
      cb([]);
    },
  );
}

export function subscribeOwnWorkerProfile(
  uid: string,
  cb: (profile: StaffWorkerProfile | null) => void,
  db: Firestore = defaultDb,
): Unsubscribe {
  if (!uid) {
    cb(null);
    return () => {};
  }
  return onSnapshot(
    doc(db, "workers", uid),
    (snap) => {
      if (!snap.exists()) {
        cb(null);
        return;
      }
      cb({ id: snap.id, ...(snap.data() as Omit<StaffWorkerProfile, "id">) });
    },
    () => cb(null),
  );
}

/**
 * Validates and submits any non-mission staff HR request (`advance_late`,
 * `early_permission`, leave types, `overtime`, `late`, `absent`, `advance_request`).
 */
export async function submitStaffExceptionRequest(
  db: Firestore,
  input: BuildStaffExceptionInput,
): Promise<string> {
  const built = buildStaffExceptionPayload(input);
  if (!built.ok) {
    throw new Error(built.errorAr);
  }

  const ref = await addDoc(collection(db, "exceptionRequests"), {
    ...built.payload,
    createdAt: serverTimestamp(),
    submittedAt: serverTimestamp(),
  });

  const meta = STAFF_EXCEPTION_META[built.payload.type];
  const badge = getStaffRoleBadgeLabel(built.payload.staffRole);
  const dateRangeStr =
    built.payload.endDate && built.payload.endDate !== built.payload.exceptionDate
      ? `${built.payload.exceptionDate} → ${built.payload.endDate}`
      : built.payload.exceptionDate;
  const targetRoles: Array<"super_admin" | "hr_admin"> =
    built.payload.staffRole === "hr_admin" ? ["super_admin"] : ["super_admin", "hr_admin"];

  void notifyAdmins(db, {
    targetRoles,
    category: "hr",
    eventType: "exception_submitted",
    title: `📋 ${meta.en} (${badge}): ${built.payload.workerName}`,
    body: `${meta.ar} · ${dateRangeStr}: ${built.payload.reason.slice(0, 120)}`,
    href: `/admin/exceptions?status=pending&type=${encodeURIComponent(built.payload.type)}`,
    actorUid: built.payload.workerId,
    actorName: built.payload.workerName,
    entityId: ref.id,
    urgent: built.payload.type === "overtime" || built.payload.type === "advance_request",
  }).catch(() => {});

  return ref.id;
}

export interface SubmitStaffMissionParams {
  workerId: string;
  workerName: string;
  workerEmail: string;
  staffRole: StaffShiftRole;
  exceptionDate: string;
  missionHours: number;
  reason: string;
  compressedImage?: CompressedImage | null;
  file?: File | null;
}

/**
 * Compresses the mission proof screenshot (if raw `File` supplied), validates hours & bounds,
 * writes the pending `external_mission` request, and notifies HR/Super Admin.
 */
export async function submitStaffExternalMission(
  db: Firestore,
  params: SubmitStaffMissionParams,
): Promise<string> {
  let image = params.compressedImage ?? null;
  if (!image && params.file) {
    image = await compressImage(params.file);
  }
  if (!image) {
    throw new Error("يرجى إرفاق صورة إثبات المأمورية الخارجية (مطلوب).");
  }

  const built = buildStaffMissionPayload({
    workerId: params.workerId,
    workerName: params.workerName,
    workerEmail: params.workerEmail,
    staffRole: params.staffRole,
    exceptionDate: params.exceptionDate,
    missionHours: params.missionHours,
    reason: params.reason,
    proofDataUrl: image.dataUrl,
    proofFileName: image.fileName,
    proofSha256: image.sha256,
  });

  if (!built.ok) {
    throw new Error(built.errorAr);
  }

  const ref = await addDoc(collection(db, "exceptionRequests"), {
    ...built.payload,
    createdAt: serverTimestamp(),
    submittedAt: serverTimestamp(),
  });

  const badge = getStaffRoleBadgeLabel(built.payload.staffRole);
  const targetRoles: Array<"super_admin" | "hr_admin"> =
    built.payload.staffRole === "hr_admin" ? ["super_admin"] : ["super_admin", "hr_admin"];

  void notifyAdmins(db, {
    targetRoles,
    category: "hr",
    eventType: "exception_submitted",
    title: `🚗 External Mission (${badge}): ${built.payload.workerName}`,
    body: `${built.payload.missionHours}h on ${built.payload.exceptionDate}: ${params.reason.trim().slice(0, 120)}`,
    href: "/admin/exceptions?status=pending&type=external_mission",
    actorUid: built.payload.workerId,
    actorName: built.payload.workerName,
    entityId: ref.id,
    urgent: true,
  }).catch(() => {});

  return ref.id;
}

export interface SubmitStaffReimbursementParams {
  workerId: string;
  workerName: string;
  workerEmail: string;
  staffRole: StaffShiftRole;
  type: ReimbursementType;
  purpose: string;
  date: string;
  amount: number;
  routeFrom?: string;
  routeTo?: string;
  quoteLink?: string | null;
  compressedImage?: CompressedImage | null;
  file?: File | null;
  existingOwnClaims: StaffReimbursementRecord[];
  cfg?: Policy2026Config;
}

/**
 * Compresses the receipt/quote screenshot, runs HR-POL-2026 + duplicate SHA-256 checks,
 * writes the claim + attachment doc, and notifies HR/Super Admin.
 */
export async function submitStaffReimbursement(
  db: Firestore,
  params: SubmitStaffReimbursementParams,
): Promise<string> {
  const cfg = params.cfg ?? POLICY_2026_DEFAULTS;
  let image = params.compressedImage ?? null;
  if (!image && params.file) {
    image = await compressImage(params.file);
  }

  const validation = validateStaffReimbursementSubmission(
    {
      type: params.type,
      purpose: params.purpose,
      date: params.date,
      amount: params.amount,
      routeFrom: params.routeFrom,
      routeTo: params.routeTo,
      quoteLink: params.quoteLink,
      imageSha256: image?.sha256 ?? null,
    },
    params.existingOwnClaims,
    cfg,
  );

  if (!validation.ok) {
    throw new Error(validation.errorAr);
  }

  const cleanEmail = params.workerEmail.trim().toLowerCase();
  const cleanName = params.workerName.trim() || cleanEmail || "Staff";
  const stage = params.type === "outdoor" ? "review" : "pre_approval";
  const ref = await addDoc(collection(db, "reimbursements"), {
    workerId: params.workerId,
    workerName: cleanName,
    workerEmail: cleanEmail,
    staffRole: params.staffRole,
    type: params.type,
    stage,
    purpose: params.purpose.trim(),
    date: params.date,
    amount: params.amount,
    routeFrom: params.routeFrom?.trim() ?? "",
    routeTo: params.routeTo?.trim() ?? "",
    quoteLink: params.quoteLink?.trim() || null,
    approvedAmount: null,
    invoiceAmount: null,
    attachmentIds: [],
    attachmentKinds: [],
    imageHashes: [],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  if (image) {
    const kind = params.type === "outdoor" ? "ride_screenshot" : "quote";
    const attRef = await addDoc(collection(db, "reimbursementAttachments"), {
      reimbursementId: ref.id,
      workerId: params.workerId,
      kind,
      dataUrl: image.dataUrl,
      sha256: image.sha256,
      width: image.width,
      height: image.height,
      bytes: image.bytes,
      fileName: image.fileName,
      createdAt: serverTimestamp(),
    });
    await updateDoc(ref, {
      attachmentIds: [attRef.id],
      attachmentKinds: [kind],
      imageHashes: [image.sha256],
      updatedAt: serverTimestamp(),
    });
  }

  const badge = getStaffRoleBadgeLabel(params.staffRole);
  const targetRoles: Array<"super_admin" | "hr_admin"> =
    params.staffRole === "hr_admin" ? ["super_admin"] : ["super_admin", "hr_admin"];

  void notifyAdmins(db, {
    targetRoles,
    category: "hr",
    eventType: "reimbursement_submitted",
    title:
      params.type === "outdoor"
        ? `🚕 Outdoor Claim (${badge}): ${cleanName}`
        : `🛒 Purchase Quote (${badge}): ${cleanName}`,
    body: `${cleanName} · EGP ${params.amount} — ${params.purpose.trim().slice(0, 90)}`,
    href: "/admin/reimbursements",
    actorUid: params.workerId,
    actorName: cleanName,
    entityId: ref.id,
  }).catch(() => {});

  return ref.id;
}

export interface UploadStaffPurchaseInvoiceParams {
  claim: StaffReimbursementRecord;
  invoiceAmount: number;
  compressedImage?: CompressedImage | null;
  file?: File | null;
  existingOwnClaims: StaffReimbursementRecord[];
}

/**
 * Purchase Stage 2: compresses & checks invoice screenshot, creates `reimbursementAttachments` doc,
 * moves the claim from `pending_invoice` -> `review`, and notifies HR/Super Admin.
 */
export async function uploadStaffPurchaseInvoice(
  db: Firestore,
  params: UploadStaffPurchaseInvoiceParams,
): Promise<void> {
  const { claim, invoiceAmount } = params;
  if (claim.stage !== "pending_invoice") {
    throw new Error("هذا الطلب ليس في مرحلة بانتظار رفع الفاتورة.");
  }
  if (!Number.isFinite(invoiceAmount) || invoiceAmount <= 0) {
    throw new Error("يرجى إدخال قيمة الفاتورة النهائية.");
  }

  let image = params.compressedImage ?? null;
  if (!image && params.file) {
    image = await compressImage(params.file);
  }
  if (!image) {
    throw new Error("يرجى إرفاق صورة الفاتورة الرسمية.");
  }

  if (isDuplicateReceiptHash(image.sha256, params.existingOwnClaims, claim.id)) {
    throw new Error("تم استخدام نفس صورة الفاتورة في طلب سابق.");
  }

  const attRef = await addDoc(collection(db, "reimbursementAttachments"), {
    reimbursementId: claim.id,
    workerId: claim.workerId,
    kind: "invoice",
    dataUrl: image.dataUrl,
    sha256: image.sha256,
    width: image.width,
    height: image.height,
    bytes: image.bytes,
    fileName: image.fileName,
    createdAt: serverTimestamp(),
  });

  await updateDoc(doc(db, "reimbursements", claim.id), {
    stage: "review",
    invoiceAmount,
    attachmentIds: [...(claim.attachmentIds ?? []), attRef.id],
    attachmentKinds: [...(claim.attachmentKinds ?? []), "invoice"],
    imageHashes: [...(claim.imageHashes ?? []), image.sha256],
    invoiceSubmittedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  const targetRoles: Array<"super_admin" | "hr_admin"> =
    claim.staffRole === "hr_admin" ? ["super_admin"] : ["super_admin", "hr_admin"];

  void notifyAdmins(db, {
    targetRoles,
    category: "hr",
    eventType: "reimbursement_invoice_uploaded",
    title: `🧾 Purchase Invoice Uploaded: ${claim.workerName || claim.workerEmail || "Staff"}`,
    body: `${claim.purpose} · Invoice: EGP ${invoiceAmount}`,
    href: "/admin/reimbursements",
    actorUid: claim.workerId,
    actorName: claim.workerName,
    entityId: claim.id,
  }).catch(() => {});
}

export type { PayrollCycleYmdRange };
