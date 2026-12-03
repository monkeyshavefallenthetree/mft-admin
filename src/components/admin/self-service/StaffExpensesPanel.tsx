"use client";

import { useMemo, useRef, useState } from "react";
import type { Firestore } from "firebase/firestore";
import { compressImage, type CompressedImage } from "@/lib/admin/imageCompress";
import {
  REIMBURSEMENT_STAGE_AR,
  toArabicDigits,
  type Policy2026Config,
  type ReimbursementType,
} from "@/lib/admin/hrPolicy2026";
import { toast } from "@/lib/admin/feedback";
import type { StaffShiftRole } from "@/lib/admin/staffShiftLifecycle";
import {
  isDuplicateReceiptHash,
  submitStaffReimbursement,
  uploadStaffPurchaseInvoice,
  type StaffReimbursementRecord,
} from "@/lib/admin/staffSelfService";

type StageFilter = "all" | "active" | "pending_invoice" | "approved" | "rejected";

const STAGE_TONE: Record<string, string> = {
  pre_approval: "border-amber-200 bg-amber-50 text-amber-800",
  pending_invoice: "border-sky-200 bg-sky-50 text-sky-800",
  review: "border-orange-200 bg-orange-50 text-orange-800",
  approved: "border-emerald-200 bg-emerald-50 text-emerald-800",
  rejected: "border-red-200 bg-red-50 text-red-700",
};

const egp = (n?: number | null) =>
  n == null || Number.isNaN(Number(n))
    ? "—"
    : `${toArabicDigits(Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 }))} ج.م`;

function ReceiptSlot({
  id,
  label,
  hint,
  value,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  value: CompressedImage | null;
  onChange: (v: CompressedImage | null) => void;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const pick = async (file?: File | null) => {
    if (!file) return;
    setBusy(true);
    try {
      onChange(await compressImage(file));
    } catch (e) {
      toast.error("تعذر تجهيز الصورة", { description: e instanceof Error ? e.message : undefined });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <p className="mb-1.5 text-xs font-semibold text-zinc-700">{label}</p>
      <input
        ref={ref}
        id={id}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      {value ? (
        <div className="overflow-hidden rounded-xl border border-zinc-200 bg-zinc-50">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={value.dataUrl} alt={label} className="h-36 w-full bg-zinc-950 object-contain" />
          <div className="flex items-center justify-between px-3 py-1.5 text-[11px] text-zinc-600">
            <span className="font-code" dir="ltr">
              {Math.round(value.originalBytes / 1024)}KB → {Math.round(value.bytes / 1024)}KB
            </span>
            <button
              type="button"
              onClick={() => onChange(null)}
              className="cursor-pointer font-bold text-red-600 hover:underline"
            >
              إزالة
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => ref.current?.click()}
          disabled={busy}
          className="flex h-32 w-full cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed border-zinc-200 bg-zinc-50 text-xs text-zinc-500 transition-colors hover:border-red-400 hover:bg-red-50/40 hover:text-red-700"
        >
          <span className="font-semibold">{busy ? "جارٍ الضغط..." : hint}</span>
          <span className="text-[10px] text-zinc-400">ضغط تلقائي ≤ 300 كيلوبايت</span>
        </button>
      )}
    </div>
  );
}

function Stage2InvoiceUploader({
  db,
  claim,
  allClaims,
}: {
  db: Firestore;
  claim: StaffReimbursementRecord;
  allClaims: StaffReimbursementRecord[];
}) {
  const [invoiceAmt, setInvoiceAmt] = useState(
    String(claim.approvedAmount ?? claim.amount ?? ""),
  );
  const [invoiceImg, setInvoiceImg] = useState<CompressedImage | null>(null);
  const [busy, setBusy] = useState(false);

  const isDup = invoiceImg ? isDuplicateReceiptHash(invoiceImg.sha256, allClaims, claim.id) : false;

  const submitInvoice = async () => {
    const amt = Number(invoiceAmt);
    setBusy(true);
    try {
      await uploadStaffPurchaseInvoice(db, {
        claim,
        invoiceAmount: amt,
        compressedImage: invoiceImg,
        existingOwnClaims: allClaims,
      });
      toast.success("تم رفع الفاتورة النهائية للمراجعة ✓");
      setInvoiceImg(null);
    } catch (e) {
      toast.error("تعذر رفع الفاتورة", { description: e instanceof Error ? e.message : undefined });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3 space-y-2.5 rounded-xl border border-sky-200 bg-sky-50/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-bold text-sky-900">
          🧾 المرحلة الثانية: رفع الفاتورة النهائية (السقف المعتمد: {egp(claim.approvedAmount)})
        </p>
      </div>
      <div>
        <label className="mb-1 block text-[11px] font-semibold text-zinc-700">قيمة الفاتورة الفعلية (ج.م) *</label>
        <input
          type="number"
          min={1}
          step="0.01"
          value={invoiceAmt}
          onChange={(e) => setInvoiceAmt(e.target.value)}
          className="brutal-input font-code"
          dir="ltr"
        />
      </div>
      <ReceiptSlot
        id={`staff-invoice-${claim.id}`}
        label="صورة الفاتورة الرسمية *"
        hint="اضغط لرفع صورة الفاتورة"
        value={invoiceImg}
        onChange={setInvoiceImg}
      />
      {isDup && (
        <p className="text-xs font-bold text-red-600">⚠️ هذه الصورة مستخدمة بالفعل في مطالبة أخرى.</p>
      )}
      <button
        type="button"
        disabled={busy || !invoiceImg || isDup || !(Number(invoiceAmt) > 0)}
        onClick={() => void submitInvoice()}
        className="w-full cursor-pointer rounded-xl bg-sky-600 px-3 py-2 text-xs font-bold text-white hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {busy ? "جارٍ رفع الفاتورة..." : "إرسال الفاتورة للمراجعة النهائية"}
      </button>
    </div>
  );
}

export default function StaffExpensesPanel({
  db,
  uid,
  workerName,
  workerEmail,
  staffRole,
  todayCairoYmd,
  reimbursements,
  policyCfg,
}: {
  db: Firestore;
  uid: string;
  workerName: string;
  workerEmail: string;
  staffRole: StaffShiftRole;
  todayCairoYmd: string;
  reimbursements: StaffReimbursementRecord[];
  policyCfg: Policy2026Config;
}) {
  const [type, setType] = useState<ReimbursementType>("outdoor");
  const [purpose, setPurpose] = useState("");
  const [date, setDate] = useState(todayCairoYmd);
  const [routeFrom, setRouteFrom] = useState("");
  const [routeTo, setRouteTo] = useState("");
  const [amount, setAmount] = useState("");
  const [quoteLink, setQuoteLink] = useState("");
  const [shot, setShot] = useState<CompressedImage | null>(null);
  const [busy, setBusy] = useState(false);
  const [stageFilter, setStageFilter] = useState<StageFilter>("all");

  const summary = useMemo(() => {
    let approvedTotal = 0;
    let pendingTotal = 0;
    let awaitingInvoiceCount = 0;
    for (const r of reimbursements) {
      const val = Number(r.approvedAmount ?? r.invoiceAmount ?? r.amount ?? 0) || 0;
      if (r.stage === "approved") {
        approvedTotal += Number(r.paidAmount ?? r.approvedAmount ?? val) || 0;
      } else if (r.stage !== "rejected") {
        pendingTotal += val;
        if (r.stage === "pending_invoice") awaitingInvoiceCount++;
      }
    }
    return {
      totalCount: reimbursements.length,
      approvedTotal,
      pendingTotal,
      awaitingInvoiceCount,
    };
  }, [reimbursements]);

  const filteredRows = useMemo(() => {
    if (stageFilter === "all") return reimbursements;
    if (stageFilter === "active") {
      return reimbursements.filter((r) => r.stage === "pre_approval" || r.stage === "review");
    }
    return reimbursements.filter((r) => r.stage === stageFilter);
  }, [reimbursements, stageFilter]);

  const duplicateShot = shot ? isDuplicateReceiptHash(shot.sha256, reimbursements) : false;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await submitStaffReimbursement(db, {
        workerId: uid,
        workerName,
        workerEmail,
        staffRole,
        type,
        purpose,
        date,
        amount: Number(amount),
        routeFrom,
        routeTo,
        quoteLink,
        compressedImage: shot,
        existingOwnClaims: reimbursements,
        cfg: policyCfg,
      });
      toast.success(
        type === "outdoor" ? "تم إرسال مطالبة الانتقال للمراجعة ✓" : "تم إرسال طلب الموافقة المسبقة ✓",
        {
          description:
            type === "purchase"
              ? "انتظر الموافقة المسبقة قبل الشراء ثم ارفع الفاتورة النهائية."
              : "سيتم تحويل المبلغ أو إضافته للراتب بعد الاعتماد.",
        },
      );
      setPurpose("");
      setRouteFrom("");
      setRouteTo("");
      setAmount("");
      setQuoteLink("");
      setShot(null);
    } catch (err) {
      toast.error("تعذر إرسال المطالبة", {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4" dir="rtl">
      {/* KPI strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="ui-card px-4 py-3">
          <p className="text-[11px] font-semibold text-zinc-500">المعتمد</p>
          <p className="mt-1 font-code text-lg font-extrabold text-emerald-700">{egp(summary.approvedTotal)}</p>
        </div>
        <div className="ui-card px-4 py-3">
          <p className="text-[11px] font-semibold text-zinc-500">قيد المراجعة</p>
          <p className="mt-1 font-code text-lg font-extrabold text-amber-700">{egp(summary.pendingTotal)}</p>
        </div>
        <div className="ui-card px-4 py-3">
          <p className="text-[11px] font-semibold text-zinc-500">بانتظار الفاتورة</p>
          <p className="mt-1 font-code text-lg font-extrabold text-sky-700">
            {toArabicDigits(summary.awaitingInvoiceCount)}
          </p>
        </div>
        <div className="ui-card px-4 py-3">
          <p className="text-[11px] font-semibold text-zinc-500">إجمالي المطالبات</p>
          <p className="mt-1 font-code text-lg font-extrabold text-zinc-900">
            {toArabicDigits(summary.totalCount)}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Form */}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="ui-card space-y-4 p-5 lg:col-span-5"
          id="staff-expense-form"
        >
          <div>
            <h3 className="text-base font-bold text-zinc-900">طلب استرداد مصروفات · Expense Claim</h3>
            <p className="mt-0.5 text-xs text-zinc-500">
              البند ٥ من لائحة HR-POL-2026: انتقالات أوبر للمأموريات أو مشتريات عمل بموافقة مسبقة.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="نوع المصروف">
            {(
              [
                ["outdoor", "🚗 مأمورية / انتقالات"],
                ["purchase", "🛒 مشتريات عمل"],
              ] as const
            ).map(([val, lbl]) => (
              <button
                key={val}
                type="button"
                role="radio"
                aria-checked={type === val}
                onClick={() => {
                  setType(val);
                  setShot(null);
                }}
                className={`cursor-pointer rounded-xl border p-2.5 text-xs font-bold transition-all ${
                  type === val
                    ? "border-red-500 bg-red-50 text-red-700 ring-2 ring-red-500/15"
                    : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="exp-purpose">
              الغرض من المصروف *
            </label>
            <input
              id="exp-purpose"
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              placeholder={
                type === "outdoor"
                  ? "مثال: ذهاب لاجتماع عميل Domeco"
                  : "مثال: اشتراك أو معدات تصوير للعميل"
              }
              className="brutal-input"
              required
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="exp-date">
                التاريخ *
              </label>
              <input
                id="exp-date"
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="brutal-input"
                dir="ltr"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="exp-amount">
                {type === "outdoor" ? "سعر الرحلة (ج.م) *" : "المبلغ التقديري (ج.م) *"}
              </label>
              <input
                id="exp-amount"
                type="number"
                min={1}
                step="0.01"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                className="brutal-input font-code"
                dir="ltr"
                required
              />
            </div>
          </div>

          {type === "outdoor" ? (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="exp-from">
                  من *
                </label>
                <input
                  id="exp-from"
                  value={routeFrom}
                  onChange={(e) => setRouteFrom(e.target.value)}
                  className="brutal-input"
                  required
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="exp-to">
                  إلى *
                </label>
                <input
                  id="exp-to"
                  value={routeTo}
                  onChange={(e) => setRouteTo(e.target.value)}
                  className="brutal-input"
                  required
                />
              </div>
            </div>
          ) : (
            <div>
              <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="exp-link">
                رابط عرض السعر (أو أرفق صورة بالأسفل)
              </label>
              <input
                id="exp-link"
                type="url"
                value={quoteLink}
                onChange={(e) => setQuoteLink(e.target.value)}
                placeholder="https://..."
                className="brutal-input"
                dir="ltr"
              />
            </div>
          )}

          <ReceiptSlot
            id="staff-expense-shot"
            label={type === "outdoor" ? "لقطة شاشة الرحلة (أوبر / إن درايف) *" : "لقطة عرض السعر (اختياري مع الرابط)"}
            hint={type === "outdoor" ? "اضغط لرفع لقطة الرحلة" : "اضغط لرفع صورة عرض السعر"}
            value={shot}
            onChange={setShot}
          />

          {duplicateShot && (
            <p className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-700">
              ⚠️ تم استخدام نفس هذه الصورة في مطالبة سابقة.
            </p>
          )}

          <button
            type="submit"
            id="staff-expense-submit"
            disabled={busy || duplicateShot}
            className="brutal-btn w-full justify-center py-2.5 text-sm normal-case tracking-normal disabled:opacity-50"
          >
            {busy ? "جارٍ الإرسال..." : type === "outdoor" ? "إرسال مطالبة الانتقال" : "إرسال طلب الموافقة المسبقة"}
          </button>
        </form>

        {/* List */}
        <section className="ui-card flex flex-col overflow-hidden lg:col-span-7">
          <div className="border-b border-zinc-100 p-4">
            <h3 className="text-base font-bold text-zinc-900">سجل مطالبتي للمصروفات · My Claims</h3>
            <div className="mt-3 flex flex-wrap gap-1.5">
              {(
                [
                  ["all", "الكل"],
                  ["active", "قيد المراجعة"],
                  ["pending_invoice", "بانتظار الفاتورة"],
                  ["approved", "معتمد"],
                  ["rejected", "مرفوض"],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setStageFilter(k)}
                  className={`cursor-pointer rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                    stageFilter === k
                      ? "bg-zinc-900 text-white"
                      : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200"
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 divide-y divide-zinc-100 overflow-y-auto max-h-[680px]">
            {filteredRows.length === 0 ? (
              <div className="p-10 text-center text-xs text-zinc-500">
                لا توجد مطالبات مصروفات في هذا التصنيف.
              </div>
            ) : (
              filteredRows.map((r) => (
                <article key={r.id} className="space-y-2 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-bold text-zinc-900">
                          {r.type === "outdoor" ? "🚗 انتقال مأمورية" : "🛒 مشتريات"} · {r.purpose}
                        </span>
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${
                            STAGE_TONE[r.stage] ?? "border-zinc-200 bg-zinc-50 text-zinc-700"
                          }`}
                        >
                          {REIMBURSEMENT_STAGE_AR[r.stage]}
                        </span>
                        {r.stage === "approved" && (
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${
                              r.payoutMethod === "instant_transfer"
                                ? "border-violet-200 bg-violet-50 text-violet-800"
                                : "border-emerald-200 bg-emerald-50 text-emerald-800"
                            }`}
                          >
                            {r.payoutMethod === "instant_transfer" ? "⚡ تحويل فوري" : "📅 ينزل مع المرتب"}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-xs text-zinc-500">
                        <span dir="ltr">{r.date}</span>
                        {r.type === "outdoor" && r.routeFrom ? ` · ${r.routeFrom} → ${r.routeTo}` : ""}
                      </p>
                    </div>
                    <div className="text-left">
                      <p className="font-code text-sm font-extrabold text-zinc-900">
                        {egp(r.paidAmount ?? r.invoiceAmount ?? r.approvedAmount ?? r.amount)}
                      </p>
                    </div>
                  </div>

                  {r.adminNote && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900" dir="auto">
                      <span className="font-bold">ملاحظة الإدارة: </span>
                      {r.adminNote}
                    </div>
                  )}

                  {r.stage === "pending_invoice" && (
                    <Stage2InvoiceUploader db={db} claim={r} allClaims={reimbursements} />
                  )}
                </article>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
