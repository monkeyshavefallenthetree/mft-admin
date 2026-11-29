"use client";

import { useMemo, useState } from "react";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import { PROJECT_TYPES } from "@/lib/admin/constants";
import { toast } from "@/lib/admin/feedback";
import { getAccountManagerDirectory, getAccountManagerProfile } from "@/lib/admin/nav";
import type { ClientRolloutPortal } from "@/lib/admin/clientPortalTypes";
import type { Project } from "@/components/admin/projects/types";
import type {
  WorkspaceAccount,
  WorkspaceAccountFormInput,
  WorkspaceAccountPriority,
  WorkspaceAccountStatus,
} from "@/lib/admin/workspace";

interface Props {
  initialAccount?: WorkspaceAccount | null;
  prefill?: Partial<WorkspaceAccountFormInput> | null;
  projects: Project[];
  portals: ClientRolloutPortal[];
  currentEmail: string;
  isSuperAdmin: boolean;
  onClose: () => void;
  onSubmit: (data: WorkspaceAccountFormInput) => Promise<void>;
}

export default function AccountModalForm({
  initialAccount,
  prefill,
  projects,
  portals,
  currentEmail,
  isSuperAdmin,
  onClose,
  onSubmit,
}: Props) {
  const amDirectory = useMemo(() => getAccountManagerDirectory({ includeSuperAdmin: true }), []);

  const [name, setName] = useState(initialAccount?.name ?? prefill?.name ?? "");
  const [code, setCode] = useState(initialAccount?.code ?? prefill?.code ?? "");
  const [industry, setIndustry] = useState(initialAccount?.industry ?? prefill?.industry ?? "");
  const [status, setStatus] = useState<WorkspaceAccountStatus>(
    initialAccount?.status ?? prefill?.status ?? "active",
  );
  const [priority, setPriority] = useState<WorkspaceAccountPriority>(
    initialAccount?.priority ?? prefill?.priority ?? "normal",
  );
  const [ownerEmail, setOwnerEmail] = useState(
    (initialAccount?.ownerEmail ?? prefill?.ownerEmail ?? currentEmail).toLowerCase(),
  );
  const [services, setServices] = useState<string[]>(
    initialAccount?.services ?? prefill?.services ?? [],
  );
  const [contactName, setContactName] = useState(initialAccount?.contactName ?? prefill?.contactName ?? "");
  const [contactPhone, setContactPhone] = useState(initialAccount?.contactPhone ?? prefill?.contactPhone ?? "");
  const [contactEmail, setContactEmail] = useState(initialAccount?.contactEmail ?? prefill?.contactEmail ?? "");
  const [notes, setNotes] = useState(initialAccount?.notes ?? prefill?.notes ?? "");
  const [linkedProjectIds, setLinkedProjectIds] = useState<string[]>(
    initialAccount?.linkedProjectIds ?? prefill?.linkedProjectIds ?? [],
  );
  const [clientPortalId, setClientPortalId] = useState(
    initialAccount?.clientPortalId ?? prefill?.clientPortalId ?? "",
  );
  const [projectSearch, setProjectSearch] = useState("");
  const [saving, setSaving] = useState(false);

  const cleanCurrentEmail = (currentEmail || "").trim().toLowerCase();

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    // Strict AM isolation: non-Super-Admin ONLY sees projects already owned by this AM
    // (unassigned legacy projects are claimed exclusively via ClaimUnassignedProjectsModal).
    const scoped = isSuperAdmin
      ? [...projects]
      : projects.filter((p) => {
          const pOwnerEmail = (p.accountManagerEmail || "").trim().toLowerCase();
          if (pOwnerEmail === cleanCurrentEmail) return true;
          if (initialAccount && p.accountId === initialAccount.id) return true;
          return false;
        });
    const list = scoped.sort((a, b) => a.name.localeCompare(b.name));
    if (!q) return list;
    return list.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.clientName || "").toLowerCase().includes(q) ||
        (p.accountManagerName || "").toLowerCase().includes(q),
    );
  }, [projects, projectSearch, isSuperAdmin, cleanCurrentEmail, initialAccount]);

  const toggleService = (val: string) => {
    setServices((prev) => (prev.includes(val) ? prev.filter((x) => x !== val) : [...prev, val]));
  };

  const isForeignProject = (p: Project): boolean => {
    if (isSuperAdmin) return false;
    const pOwnerEmail = (p.accountManagerEmail || "").trim().toLowerCase();
    if (!pOwnerEmail) return false;
    if (pOwnerEmail === cleanCurrentEmail) return false;
    if (initialAccount && p.accountId === initialAccount.id) return false;
    return true;
  };

  const toggleProject = (p: Project) => {
    if (isForeignProject(p)) return;
    setLinkedProjectIds((prev) =>
      prev.includes(p.id) ? prev.filter((x) => x !== p.id) : [...prev, p.id],
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      toast.warning("Account name is required");
      return;
    }
    setSaving(true);
    try {
      await onSubmit({
        name: name.trim(),
        code: code.trim(),
        industry: industry.trim(),
        status,
        priority,
        services,
        contactName: contactName.trim(),
        contactPhone: contactPhone.trim(),
        contactEmail: contactEmail.trim().toLowerCase(),
        notes: notes.trim(),
        ownerEmail: isSuperAdmin ? ownerEmail : currentEmail.toLowerCase(),
        linkedProjectIds,
        clientPortalId: isSuperAdmin ? clientPortalId || null : initialAccount?.clientPortalId ?? null,
      });
      onClose();
    } catch (err) {
      console.error("[workspace] save account failed", err);
      toast.error("Could not save workspace account");
    } finally {
      setSaving(false);
    }
  };

  const lockedOwnerProfile = getAccountManagerProfile(ownerEmail || currentEmail);

  return (
    <ModalPortal onClose={onClose}>
      <div
        className="fixed inset-0 z-[120] flex items-center justify-center overflow-y-auto bg-zinc-950/55 p-4 backdrop-blur-xs animate-fade-in"
        onClick={onClose}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="workspace-account-modal-title"
          className="ui-card max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-2xl p-6 text-xs shadow-2xl animate-scale-in"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mb-5 flex items-center justify-between border-b border-zinc-100 pb-3.5">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-red-600">
                Account Manager Workspace
              </p>
              <h3
                id="workspace-account-modal-title"
                className="mt-0.5 text-base font-bold text-zinc-950"
              >
                {initialAccount
                  ? `Edit Account · ${initialAccount.name}`
                  : isSuperAdmin
                    ? "Add Account to Workspace"
                    : "Add Account to My Workspace"}
              </h3>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close modal"
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg bg-zinc-100 text-sm font-bold text-zinc-700 transition-colors hover:bg-zinc-900 hover:text-white"
            >
              &times;
            </button>
          </div>

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            {/* Core Account Identity */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
              <div className="sm:col-span-6">
                <label className="mb-1 block text-[11px] font-semibold text-zinc-700">
                  Account / Client Name *
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. ARC Studio"
                  className="brutal-input text-xs"
                />
              </div>
              <div className="sm:col-span-3">
                <label className="mb-1 block text-[11px] font-semibold text-zinc-700">
                  Short Code
                </label>
                <input
                  type="text"
                  value={code}
                  onChange={(e) => setCode(e.target.value.toUpperCase().slice(0, 12))}
                  placeholder="ARC"
                  className="brutal-input font-code text-xs uppercase"
                />
              </div>
              <div className="sm:col-span-3">
                <label className="mb-1 block text-[11px] font-semibold text-zinc-700">
                  Industry
                </label>
                <input
                  type="text"
                  value={industry}
                  onChange={(e) => setIndustry(e.target.value)}
                  placeholder="e.g. Real Estate"
                  className="brutal-input text-xs"
                />
              </div>
            </div>

            {/* Owner, Status, Priority */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-[11px] font-semibold text-zinc-700">
                  Account Manager Owner
                </label>
                {isSuperAdmin ? (
                  <select
                    value={ownerEmail}
                    onChange={(e) => setOwnerEmail(e.target.value)}
                    className="w-full cursor-pointer rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-semibold text-zinc-900 focus:border-zinc-900 focus:outline-none"
                  >
                    {amDirectory.map((am) => (
                      <option key={am.email} value={am.email}>
                        {am.name} ({am.email})
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="flex items-center gap-2 rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs font-semibold text-zinc-800">
                    <span
                      className={`flex h-5 w-5 items-center justify-center rounded-md font-code text-[10px] font-bold ${lockedOwnerProfile.accentClass}`}
                    >
                      {lockedOwnerProfile.initials}
                    </span>
                    <span className="truncate">{lockedOwnerProfile.name}</span>
                  </div>
                )}
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-semibold text-zinc-700">Status</label>
                <select
                  value={status}
                  onChange={(e) => setStatus(e.target.value as WorkspaceAccountStatus)}
                  className="w-full cursor-pointer rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-900 focus:border-zinc-900 focus:outline-none"
                >
                  <option value="active">Active</option>
                  <option value="onboarding">Onboarding</option>
                  <option value="paused">Paused</option>
                  <option value="archived">Archived</option>
                </select>
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-semibold text-zinc-700">Priority</label>
                <select
                  value={priority}
                  onChange={(e) => setPriority(e.target.value as WorkspaceAccountPriority)}
                  className="w-full cursor-pointer rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-900 focus:border-zinc-900 focus:outline-none"
                >
                  <option value="high">High Priority</option>
                  <option value="normal">Normal</option>
                  <option value="low">Low</option>
                </select>
              </div>
            </div>

            {/* Services */}
            <div>
              <label className="mb-1.5 block text-[11px] font-semibold text-zinc-700">
                Active Services &amp; Scope
              </label>
              <div className="flex flex-wrap gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50/70 p-2.5">
                {PROJECT_TYPES.map((pt) => {
                  const selected = services.includes(pt.label);
                  return (
                    <button
                      key={pt.value}
                      type="button"
                      onClick={() => toggleService(pt.label)}
                      className={`cursor-pointer rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                        selected
                          ? "border-red-300 bg-red-50 text-red-700"
                          : "border-zinc-200 bg-white text-zinc-600 hover:border-zinc-300 hover:text-zinc-900"
                      }`}
                    >
                      {pt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Client Contact */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-[11px] font-semibold text-zinc-700">
                  Client Contact Name
                </label>
                <input
                  type="text"
                  value={contactName}
                  onChange={(e) => setContactName(e.target.value)}
                  placeholder="Optional"
                  className="brutal-input text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-semibold text-zinc-700">
                  Contact Phone / WhatsApp
                </label>
                <input
                  type="text"
                  value={contactPhone}
                  onChange={(e) => setContactPhone(e.target.value)}
                  placeholder="+20 1..."
                  className="brutal-input font-code text-xs"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-semibold text-zinc-700">
                  Contact Email
                </label>
                <input
                  type="email"
                  value={contactEmail}
                  onChange={(e) => setContactEmail(e.target.value)}
                  placeholder="client@company.com"
                  className="brutal-input text-xs"
                />
              </div>
            </div>

            {/* Link Existing Projects */}
            <div className="space-y-2.5 rounded-xl border border-zinc-200 bg-zinc-50/60 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold text-zinc-900">
                    Link Studio Projects ({linkedProjectIds.length} selected)
                  </p>
                  <p className="text-[11px] text-zinc-500">
                    Linked projects automatically sync this account&apos;s Account Manager ownership.
                  </p>
                </div>
                {linkedProjectIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setLinkedProjectIds([])}
                    className="cursor-pointer text-[11px] font-semibold text-red-600 hover:underline"
                  >
                    Clear
                  </button>
                )}
              </div>

              <input
                type="search"
                value={projectSearch}
                onChange={(e) => setProjectSearch(e.target.value)}
                placeholder="Filter existing projects..."
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs text-zinc-900 focus:border-zinc-900 focus:outline-none"
              />

              {filteredProjects.length === 0 ? (
                <p className="py-2 text-center text-[11px] text-zinc-400">No projects found.</p>
              ) : (
                <div className="grid max-h-40 grid-cols-1 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-2">
                  {filteredProjects.map((p) => {
                    const checked = linkedProjectIds.includes(p.id);
                    const foreign = isForeignProject(p);
                    const otherOwner =
                      p.accountManagerName &&
                      (!initialAccount || p.accountId !== initialAccount.id)
                        ? p.accountManagerName
                        : p.accountManagerEmail &&
                            (!initialAccount || p.accountId !== initialAccount.id)
                          ? p.accountManagerEmail
                          : null;
                    return (
                      <label
                        key={p.id}
                        className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs transition-colors ${
                          foreign
                            ? "cursor-not-allowed border-zinc-200 bg-zinc-100/80 text-zinc-400 opacity-70"
                            : checked
                              ? "cursor-pointer border-red-300 bg-red-50 text-red-950 font-semibold"
                              : "cursor-pointer border-zinc-200 bg-white text-zinc-800 hover:border-zinc-300"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={foreign}
                          onChange={() => toggleProject(p)}
                          className="mt-0.5 accent-red-600 disabled:cursor-not-allowed"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{p.name}</span>
                          <span className="block truncate text-[10px] font-normal text-zinc-500">
                            {foreign
                              ? `Managed by ${otherOwner}`
                              : `${p.clientName || "No client label"}${otherOwner ? ` · Currently AM: ${otherOwner}` : ""}`}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Optional Client Rollout Portal Link (Super Admin ONLY) */}
            {isSuperAdmin && portals.length > 0 && (
              <div>
                <label className="mb-1 block text-[11px] font-semibold text-zinc-700">
                  Link Client Rollout Portal (Optional)
                </label>
                <select
                  value={clientPortalId}
                  onChange={(e) => setClientPortalId(e.target.value)}
                  className="w-full cursor-pointer rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs font-medium text-zinc-900 focus:border-zinc-900 focus:outline-none"
                >
                  <option value="">None linked</option>
                  {portals.map((pt) => (
                    <option key={pt.id} value={pt.id}>
                      {pt.clientName} — {pt.projectTitle} ({pt.clientCode})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Notes */}
            <div>
              <label className="mb-1 block text-[11px] font-semibold text-zinc-700">
                Account Notes &amp; Delivery Focus
              </label>
              <textarea
                rows={3}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Key deliverables, monthly cadence, client preferences..."
                className="brutal-input resize-y text-xs"
              />
            </div>

            {/* Actions */}
            <div className="flex items-center justify-end gap-2 border-t border-zinc-100 pt-4">
              <button
                type="button"
                onClick={onClose}
                className="brutal-btn-outline"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-red-700 disabled:opacity-50"
              >
                {saving
                  ? "Saving…"
                  : initialAccount
                    ? "Save Account Changes"
                    : "Create Workspace Account"}
              </button>
            </div>
          </form>
        </div>
      </div>
    </ModalPortal>
  );
}
