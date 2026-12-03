"use client";

import { useMemo, useRef, useState } from "react";
import type { Firestore } from "firebase/firestore";
import { compressImage, type CompressedImage } from "@/lib/admin/imageCompress";
import { toArabicDigits } from "@/lib/admin/hrPolicy2026";
import { toast } from "@/lib/admin/feedback";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import type { StaffShiftRole } from "@/lib/admin/staffShiftLifecycle";
import {
  submitStaffExternalMission,
  type StaffExceptionRecord,
} from "@/lib/admin/staffSelfService";

const HOUR_PRESETS = [
  { hours: 1, label: "1 ساعة" },
  { hours: 2, label: "2 ساعتان" },
  { hours: 3, label: "3 ساعات" },
  { hours: 4, label: "4 ساعات" },
  { hours: 6, label: "6 ساعات" },
  { hours: 8, label: "8 ساعات (يوم كامل)" },
];

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  pending: { label: "قيد المراجعة · Pending", cls: "border-amber-200 bg-amber-50 text-amber-800" },
  approved: { label: "معتمد · Approved", cls: "border-emerald-200 bg-emerald-50 text-emerald-800" },
  rejected: { label: "مرفوض · Rejected", cls: "border-red-200 bg-red-50 text-red-700" },
};

export default function StaffMissionPanel({
  db,
  uid,
  workerName,
  workerEmail,
  staffRole,
  todayCairoYmd,
  exceptions,
}: {
  db: Firestore;
  uid: string;
  workerName: string;
  workerEmail: string;
  staffRole: StaffShiftRole;
  todayCairoYmd: string;
  exceptions: StaffExceptionRecord[];
}) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [missionDate, setMissionDate] = useState(todayCairoYmd);
  const [missionHours, setMissionHours] = useState(4);
  const [reason, setReason] = useState("");
  const [screenshot, setScreenshot] = useState<CompressedImage | null>(null);
  const [compressing, setCompressing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lightboxImg, setLightboxImg] = useState<string | null>(null);

  const missions = useMemo(
    () => exceptions.filter((e) => e.type === "external_mission"),
    [exceptions],
  );

  const handlePickImage = async (file?: File | null) => {
    if (!file) return;
    setCompressing(true);
    try {
      const compressed = await compressImage(file);
      setScreenshot(compressed);
      toast.success("تم ضغط وإرفاق صورة المأمورية ✓");
    } catch (err) {
      toast.error("تعذر تجهيز الصورة", {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setCompressing(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!screenshot) {
      toast.warning("يرجى إرفاق صورة إثبات المأمورية (مطلوب).");
      return;
    }
    setSubmitting(true);
    try {
      await submitStaffExternalMission(db, {
        workerId: uid,
        workerName,
        workerEmail,
        staffRole,
        exceptionDate: missionDate,
        missionHours,
        reason,
        compressedImage: screenshot,
      });
      toast.success(`تم إرسال طلب المأمورية الخارجية (${missionHours} ساعة) ⏳`, {
        description: "سيتم احتساب الساعات فور موافقة الـ HR أو السوبر أدمن.",
      });
      setReason("");
      setScreenshot(null);
    } catch (err) {
      toast.error("تعذر إرسال المأمورية", {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-12" dir="rtl">
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="ui-card space-y-4 p-5 lg:col-span-6"
        id="staff-mission-form"
      >
        <div className="border-b border-zinc-100 pb-3">
          <h3 className="text-base font-bold text-zinc-900">
            🚗 تسجيل مأمورية خارجية · External Mission
          </h3>
          <p className="mt-0.5 text-xs text-zinc-500">
            عند العمل من خارج المكتب أو في اجتماع مع عميل، أرفق لقطة شاشة تثبت المأمورية وساعات العمل.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="mission-date">
              تاريخ المأمورية *
            </label>
            <input
              id="mission-date"
              type="date"
              value={missionDate}
              onChange={(e) => setMissionDate(e.target.value)}
              className="brutal-input"
              dir="ltr"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="mission-hours">
              المدة بالساعات (0.5 – 16) *
            </label>
            <input
              id="mission-hours"
              type="number"
              min={0.5}
              max={16}
              step={0.5}
              value={missionHours}
              onChange={(e) => setMissionHours(Number(e.target.value) || 0)}
              className="brutal-input font-code"
              dir="ltr"
            />
          </div>
        </div>

        <div>
          <span className="mb-1.5 block text-xs font-semibold text-zinc-700">اختيار سريع للساعات</span>
          <div className="flex flex-wrap gap-1.5">
            {HOUR_PRESETS.map((p) => (
              <button
                key={p.hours}
                type="button"
                onClick={() => setMissionHours(p.hours)}
                className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-bold transition-colors ${
                  missionHours === p.hours
                    ? "border-purple-600 bg-purple-600 text-white"
                    : "border-purple-200 bg-purple-50 text-purple-800 hover:bg-purple-100"
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <div>
          <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="mission-reason">
            سبب المأمورية ومكان التواجد *
          </label>
          <textarea
            id="mission-reason"
            rows={3}
            required
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="مثال: اجتماع مع عميل 67 Studio في المعادي لمراجعة خطة الشهر..."
            className="brutal-input resize-y"
          />
        </div>

        <div>
          <span className="mb-1.5 block text-xs font-semibold text-zinc-700">
            صورة إثبات المأمورية (سكرين شوت محادثة / لوكيشن / أوبر) *
          </span>
          <input
            ref={fileRef}
            id="mission-proof-file"
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              void handlePickImage(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          {screenshot ? (
            <div className="overflow-hidden rounded-xl border border-purple-200 bg-zinc-50">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={screenshot.dataUrl}
                alt="Mission proof"
                className="h-44 w-full bg-zinc-950 object-contain"
              />
              <div className="flex items-center justify-between px-3 py-2 text-[11px] text-zinc-600">
                <span className="font-code" dir="ltr">
                  {Math.round(screenshot.originalBytes / 1024)}KB → {Math.round(screenshot.bytes / 1024)}KB
                </span>
                <button
                  type="button"
                  onClick={() => setScreenshot(null)}
                  className="cursor-pointer font-bold text-red-600 hover:underline"
                >
                  إزالة الصورة
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={compressing}
              className="flex h-36 w-full cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-zinc-300 bg-zinc-50 text-xs text-zinc-600 transition-colors hover:border-purple-400 hover:bg-purple-50/40 hover:text-purple-800"
            >
              <span className="text-lg">📸</span>
              <span className="font-bold">
                {compressing ? "جارٍ ضغط الصورة..." : "اضغط لرفع صورة إثبات المأمورية"}
              </span>
              <span className="text-[10px] text-zinc-400">ضغط تلقائي ≤ 300 كيلوبايت</span>
            </button>
          )}
        </div>

        <button
          type="submit"
          id="staff-mission-submit"
          disabled={submitting || compressing || !screenshot || !reason.trim()}
          className="w-full cursor-pointer rounded-xl bg-purple-600 px-4 py-2.5 text-sm font-bold text-white shadow-sm transition-colors hover:bg-purple-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitting ? "جارٍ إرسال المأمورية..." : "إرسال طلب المأمورية للمراجعة"}
        </button>
      </form>

      {/* Mission History */}
      <section className="ui-card flex flex-col overflow-hidden lg:col-span-6">
        <div className="flex items-center justify-between border-b border-zinc-100 p-4">
          <div>
            <h3 className="text-base font-bold text-zinc-900">سجل مأمورياتي · External Missions</h3>
            <p className="text-xs text-zinc-500">المأموريات المعتمدة تُسجل ساعاتها تلقائياً في سجل الحضور.</p>
          </div>
          <span className="rounded-full bg-purple-100 px-2.5 py-0.5 font-code text-xs font-bold text-purple-800">
            {toArabicDigits(missions.length)}
          </span>
        </div>

        <div className="flex-1 divide-y divide-zinc-100 overflow-y-auto max-h-[640px]">
          {missions.length === 0 ? (
            <div className="p-10 text-center text-xs text-zinc-500">
              لم تسجل أي مأموريات خارجية بعد.
            </div>
          ) : (
            missions.map((m) => {
              const st = m.status || "pending";
              const stMeta = STATUS_BADGE[st] ?? STATUS_BADGE.pending;
              const imgSrc =
                m.screenshotUrl ||
                m.missionProofDataUrl ||
                (m.supportingEvidence?.startsWith("data:image/") ? m.supportingEvidence : null);
              return (
                <article key={m.id} className="space-y-2.5 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="rounded-md border border-purple-200 bg-purple-50 px-2 py-0.5 text-xs font-bold text-purple-900">
                        {toArabicDigits(m.missionHours ?? Math.round(((Number(m.lateMinutes) || 60) / 60) * 10) / 10)} ساعة
                      </span>
                      <span className="font-code text-xs text-zinc-500" dir="ltr">
                        {m.exceptionDate || "—"}
                      </span>
                    </div>
                    <span className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${stMeta.cls}`}>
                      {stMeta.label}
                    </span>
                  </div>

                  {m.reason && (
                    <p className="rounded-lg bg-zinc-50 px-3 py-2 text-xs text-zinc-700" dir="auto">
                      {m.reason}
                    </p>
                  )}

                  {imgSrc && (
                    <button
                      type="button"
                      onClick={() => setLightboxImg(imgSrc)}
                      className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-50"
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={imgSrc} alt="Proof" className="h-9 w-9 rounded object-cover" />
                      <span>عرض صورة الإثبات</span>
                    </button>
                  )}

                  {m.adminResponse && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900" dir="auto">
                      <span className="font-bold">رد الإدارة/HR: </span>
                      {m.adminResponse}
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      </section>

      {lightboxImg && (
        <ModalPortal onClose={() => setLightboxImg(null)}>
          <div
            className="fixed inset-0 z-[130] flex items-center justify-center bg-black/80 p-4 backdrop-blur-xs"
            onClick={() => setLightboxImg(null)}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={lightboxImg}
              alt="Mission proof enlarged"
              className="max-h-[85vh] max-w-full rounded-xl object-contain shadow-2xl"
              onClick={(ev) => ev.stopPropagation()}
            />
          </div>
        </ModalPortal>
      )}
    </div>
  );
}
