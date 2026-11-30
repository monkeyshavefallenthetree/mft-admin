"use client";

import { toast } from "@/lib/admin/feedback";
import { useState, useMemo } from "react";
import { Project, Worker } from "./types";
import { PROJECT_TYPES, PROJECT_STATUSES } from "@/lib/admin/constants";
import { getAccountManagerDirectory } from "@/lib/admin/nav";
import {
  getProjectAccountIds,
  getProjectAmEmails,
  getProjectAmProfiles,
  type WorkspaceAccount,
} from "@/lib/admin/workspace";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import RichDescriptionEditor from "@/components/admin/ui/RichDescriptionEditor";

interface Props {
  initialProject?: Project | null;
  prefillAccountId?: string | null;
  prefillClientName?: string;
  prefillOwnerEmail?: string;
  workers?: Worker[];
  workspaceAccounts?: WorkspaceAccount[];
  isSuperAdmin?: boolean;
  canChooseProjects?: boolean;
  currentEmail?: string;
  onClose: () => void;
  onSubmit: (formData: {
    name: string;
    clientName: string;
    description: string;
    projectTypes: string[];
    status: string;
    startDate: string;
    endDate: string;
    memberIds: string[];
    accountId?: string | null;
    accountManagerEmail?: string | null;
    accountManagerEmails?: string[];
    initialChatMessage?: string;
  }) => Promise<void>;
}

export default function ProjectModalForm({
  initialProject,
  prefillAccountId = null,
  prefillClientName = "",
  prefillOwnerEmail = "",
  workers = [],
  workspaceAccounts = [],
  isSuperAdmin = false,
  canChooseProjects = true,
  currentEmail = "",
  onClose,
  onSubmit,
}: Props) {
  const cleanCurrentEmail = (currentEmail || "").trim().toLowerCase();

  const selectableAccounts = useMemo(() => {
    if (isSuperAdmin) return workspaceAccounts;
    return workspaceAccounts.filter(
      (acc) =>
        (acc.ownerEmail || "").trim().toLowerCase() === cleanCurrentEmail,
    );
  }, [isSuperAdmin, workspaceAccounts, cleanCurrentEmail]);

  const initialOwnedAccountId = useMemo(() => {
    if (!initialProject) return prefillAccountId || "";
    if (isSuperAdmin) return initialProject.accountId || prefillAccountId || "";
    const existingIds = getProjectAccountIds(initialProject);
    const ownedMatch = selectableAccounts.find((acc) => existingIds.includes(acc.id));
    return ownedMatch?.id || prefillAccountId || "";
  }, [initialProject, isSuperAdmin, selectableAccounts, prefillAccountId]);

  const existingAmProfiles = useMemo(
    () => (initialProject ? getProjectAmProfiles(initialProject, workspaceAccounts) : []),
    [initialProject, workspaceAccounts],
  );
  const existingAmEmails = useMemo(
    () => (initialProject ? getProjectAmEmails(initialProject, workspaceAccounts) : []),
    [initialProject, workspaceAccounts],
  );
  const otherAmProfiles = useMemo(
    () => existingAmProfiles.filter((am) => am.email !== cleanCurrentEmail),
    [existingAmProfiles, cleanCurrentEmail],
  );
  const isAlreadyInMyWorkspace = useMemo(
    () =>
      !initialProject ||
      Boolean(cleanCurrentEmail && existingAmEmails.includes(cleanCurrentEmail)) ||
      Boolean(initialOwnedAccountId),
    [initialProject, cleanCurrentEmail, existingAmEmails, initialOwnedAccountId],
  );
  const canLinkOwnAccount = isSuperAdmin || canChooseProjects || isAlreadyInMyWorkspace;

  const [name, setName] = useState(initialProject?.name || "");
  const [clientName, setClientName] = useState(initialProject?.clientName || prefillClientName || "");
  const [accountId, setAccountId] = useState(initialOwnedAccountId);
  const [selectedAmEmails, setSelectedAmEmails] = useState<string[]>(() => {
    if (initialProject) {
      return existingAmEmails;
    }
    const cleanPrefill = (prefillOwnerEmail || "").trim().toLowerCase();
    if (cleanPrefill) return [cleanPrefill];
    if (!isSuperAdmin && cleanCurrentEmail) return [cleanCurrentEmail];
    return [];
  });
  const [description, setDescription] = useState(initialProject?.description || "");
  const [projectTypes, setProjectTypes] = useState<string[]>(
    initialProject?.projectTypes || []
  );
  const [status, setStatus] = useState(initialProject?.status || "active");
  const [startDate, setStartDate] = useState(initialProject?.startDate || "");
  const [endDate, setEndDate] = useState(initialProject?.endDate || "");
  const [memberIds, setMemberIds] = useState<string[]>(
    Array.isArray(initialProject?.memberIds) ? initialProject!.memberIds! : []
  );
  const [initialChatMessage, setInitialChatMessage] = useState("");
  const [workerSearch, setWorkerSearch] = useState("");
  const [saving, setSaving] = useState(false);

  const amDirectory = useMemo(() => {
    return getAccountManagerDirectory({ includeSuperAdmin: true });
  }, []);

  const toggleAmEmail = (email: string) => {
    const clean = email.trim().toLowerCase();
    const isRemoving = selectedAmEmails.includes(clean);
    const nextEmails = isRemoving
      ? selectedAmEmails.filter((e) => e !== clean)
      : [...selectedAmEmails, clean];
    setSelectedAmEmails(nextEmails);

    // If Super Admin unchecks the AM who owns the currently selected primary `accountId`,
    // switch `accountId` to a remaining co-owning AM's linked account (or clear it) so the unchecked AM is not re-added.
    if (isRemoving && accountId) {
      const currentAcc = selectableAccounts.find((a) => a.id === accountId);
      if (currentAcc && (currentAcc.ownerEmail || "").trim().toLowerCase() === clean) {
        const nextEmailSet = new Set(nextEmails);
        const existingIds = initialProject ? getProjectAccountIds(initialProject, workspaceAccounts) : [];
        const fallbackAcc = existingIds
          .map((id) => selectableAccounts.find((a) => a.id === id))
          .find((a) => a && nextEmailSet.has((a.ownerEmail || "").trim().toLowerCase()));
        setAccountId(fallbackAcc?.id ?? "");
      }
    }
  };

  const approvedWorkers = useMemo(
    () => workers.filter((w) => !w.status || w.status === "approved"),
    [workers]
  );

  const filteredWorkers = useMemo(() => {
    const q = workerSearch.trim().toLowerCase();
    if (!q) return approvedWorkers;
    return approvedWorkers.filter((w) => {
      const full = `${w.firstName || ""} ${w.lastName || ""}`.toLowerCase();
      const role = (w.role || "").toLowerCase();
      return full.includes(q) || role.includes(q);
    });
  }, [approvedWorkers, workerSearch]);

  const toggleType = (val: string) => {
    setProjectTypes((prev) =>
      prev.includes(val) ? prev.filter((x) => x !== val) : [...prev, val]
    );
  };

  const toggleMember = (id: string) => {
    setMemberIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      toast.warning("Project name is required");
      return;
    }
    if (projectTypes.length === 0) {
      toast.warning("Pick at least one project category");
      return;
    }

    setSaving(true);
    try {
      const resolvedAmEmails = isSuperAdmin
        ? selectedAmEmails
        : initialProject
          ? existingAmEmails
          : cleanCurrentEmail
            ? [cleanCurrentEmail]
            : [];
      const resolvedAmEmail = resolvedAmEmails[0] ?? null;
      await onSubmit({
        name: name.trim(),
        clientName: clientName.trim(),
        description: description.trim(),
        projectTypes,
        status,
        startDate,
        endDate,
        memberIds,
        accountId: canLinkOwnAccount ? accountId || null : initialOwnedAccountId || null,
        accountManagerEmail: resolvedAmEmail,
        accountManagerEmails: resolvedAmEmails,
        initialChatMessage: initialChatMessage.trim() || undefined,
      });
      onClose();
    } catch {
      toast.error("Failed to save project");
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalPortal onClose={onClose}>
      <div
        className="fixed inset-0 z-[120] bg-zinc-950/55 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto animate-fade-in"
        onClick={onClose}
      >
        <div
          className="ui-card shadow-2xl rounded-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-6 text-xs animate-scale-in"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mb-5 pb-3.5 border-b border-zinc-100 flex items-center justify-between">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-red-600">
                Studio Project Configuration
              </p>
              <h3 className="text-base font-bold text-zinc-950 mt-0.5">
                {initialProject ? "Edit Project & Group Chat" : "Create New Project & Channel"}
              </h3>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close modal"
              className="w-7 h-7 rounded-lg bg-zinc-100 hover:bg-zinc-900 hover:text-white flex items-center justify-center text-sm font-bold cursor-pointer transition-colors"
            >
              &times;
            </button>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                Project Name *
              </label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Q4 Brand Rollout — Zone 4"
                className="brutal-input text-xs"
              />
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                Client / Account Name
              </label>
              <input
                type="text"
                value={clientName}
                onChange={(e) => setClientName(e.target.value)}
                placeholder="e.g. ARC Studio"
                className="brutal-input text-xs"
              />
            </div>

            {/* Workspace Account & Account Managers Link */}
            <div className="space-y-2.5 rounded-xl border border-zinc-200 bg-zinc-50/70 p-3">
              {!isSuperAdmin && otherAmProfiles.length > 0 && (
                <p className="text-[10.5px] font-semibold text-violet-800">
                  Also managed by {otherAmProfiles.map((a) => a.name).join(" + ")} · Saving keeps their workspace assignment intact.
                </p>
              )}
              {!isSuperAdmin && !canLinkOwnAccount && (
                <p className="text-[10.5px] text-zinc-500">
                  Project workspace linking is managed by Super Admin. You can still update project details and team members.
                </p>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                    {isSuperAdmin ? "Workspace Account (Optional)" : "Your Workspace Account (Optional)"}
                  </label>
                  <select
                    value={accountId}
                    disabled={!canLinkOwnAccount}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setAccountId(nextId);
                      const acc = selectableAccounts.find((a) => a.id === nextId);
                      if (acc) {
                        const accOwner = (acc.ownerEmail || "").trim().toLowerCase();
                        if (isSuperAdmin && accOwner) {
                          setSelectedAmEmails((prev) =>
                            prev.includes(accOwner) ? prev : [...prev, accOwner],
                          );
                        }
                        if (!clientName.trim()) setClientName(acc.name);
                      }
                    }}
                    className="w-full px-2.5 py-2 bg-white border border-zinc-200 rounded-xl text-xs font-medium text-zinc-900 cursor-pointer disabled:cursor-not-allowed disabled:opacity-65"
                  >
                    <option value="">No linked account</option>
                    {selectableAccounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.name} ({acc.ownerName})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                    Account Managers {isSuperAdmin && selectedAmEmails.length >= 2 ? "(Shared)" : ""}
                  </label>
                  {isSuperAdmin ? (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {amDirectory.map((am) => {
                        const active = selectedAmEmails.includes(am.email);
                        return (
                          <button
                            key={am.email}
                            type="button"
                            onClick={() => toggleAmEmail(am.email)}
                            className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                              active
                                ? "border-zinc-900 bg-zinc-900 text-white"
                                : "border-zinc-200 bg-white text-zinc-700 hover:border-zinc-400"
                            }`}
                          >
                            {active ? "✓ " : "+ "}
                            {am.name}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-2.5 py-2 text-[11px] font-medium text-zinc-700">
                      {existingAmProfiles.length > 0 ? (
                        existingAmProfiles.map((am) => (
                          <span
                            key={am.email}
                            className="rounded-md border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[10.5px] font-semibold text-sky-700"
                          >
                            {am.name}
                          </span>
                        ))
                      ) : (
                        <span className="text-zinc-500">
                          {initialProject ? "Unassigned AM" : "Assigned to your workspace"}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                Description (Headlines, Paragraphs &amp; Colors) *
              </label>
              <RichDescriptionEditor
                value={description}
                onChange={setDescription}
                placeholder="Project overview, deliverables, constraints..."
              />
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                Project Categories *
              </label>
              <div className="grid grid-cols-2 gap-2 border border-zinc-200 bg-zinc-50/70 p-3 rounded-xl">
                {PROJECT_TYPES.map((pt) => (
                  <label
                    key={pt.value}
                    className="flex items-center gap-2 text-xs font-medium text-zinc-800 hover:text-red-600 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={projectTypes.includes(pt.value)}
                      onChange={() => toggleType(pt.value)}
                      className="accent-red-600 rounded"
                    />
                    <span>{pt.label}</span>
                  </label>
                ))}
              </div>
            </div>

            {/* Project Group Chat Members */}
            <div className="border border-zinc-200 rounded-xl p-3.5 bg-zinc-50/60 space-y-2.5">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs font-semibold text-zinc-900">
                    💬 Project Group Chat Members ({memberIds.length})
                  </p>
                  <p className="text-[11px] text-zinc-500">
                    Connected to this project · Task assignees are also added automatically
                  </p>
                </div>
                {memberIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setMemberIds([])}
                    className="text-[11px] font-semibold text-red-600 hover:underline cursor-pointer"
                  >
                    Clear
                  </button>
                )}
              </div>

              {approvedWorkers.length > 0 && (
                <>
                  <input
                    type="search"
                    value={workerSearch}
                    onChange={(e) => setWorkerSearch(e.target.value)}
                    placeholder="Filter team members..."
                    className="w-full px-3 py-1.5 bg-white border border-zinc-200 rounded-lg text-xs text-zinc-900 focus:outline-none focus:border-zinc-900"
                  />
                  <div className="max-h-32 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1.5 pr-1">
                    {filteredWorkers.map((w) => {
                      const checked = memberIds.includes(w.id);
                      return (
                        <label
                          key={w.id}
                          className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-xs cursor-pointer transition-colors ${
                            checked
                              ? "bg-red-50 border-red-300 text-red-900 font-semibold"
                              : "bg-white border-zinc-200 text-zinc-800 hover:border-zinc-300"
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleMember(w.id)}
                            className="accent-red-600"
                          />
                          <span className="truncate">
                            {w.firstName} {w.lastName}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </>
              )}

              {!initialProject && (
                <div>
                  <label className="block text-[11px] font-semibold text-zinc-600 mb-1">
                    Kickoff Group Chat Message (Optional)
                  </label>
                  <input
                    type="text"
                    value={initialChatMessage}
                    onChange={(e) => setInitialChatMessage(e.target.value)}
                    placeholder="e.g. Welcome team! Let's align on deliverables here."
                    className="w-full px-3 py-1.5 bg-white border border-zinc-200 rounded-lg text-xs text-zinc-950"
                  />
                </div>
              )}
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                Status
              </label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-zinc-200 rounded-xl text-xs font-medium text-zinc-900 cursor-pointer"
              >
                {PROJECT_STATUSES.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                  Start Date
                </label>
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className="w-full px-3 py-1.5 bg-white border border-zinc-200 rounded-xl text-xs font-code text-zinc-900"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                  End Date
                </label>
                <input
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  className="w-full px-3 py-1.5 bg-white border border-zinc-200 rounded-xl text-xs font-code text-zinc-900"
                />
              </div>
            </div>

            <div className="flex gap-2.5 pt-3 border-t border-zinc-100">
              <button
                type="button"
                onClick={onClose}
                disabled={saving}
                className="flex-1 brutal-btn-outline py-2.5"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="flex-1 py-2.5 bg-red-600 hover:bg-red-700 text-white font-semibold rounded-xl transition-colors cursor-pointer shadow-2xs disabled:opacity-50"
              >
                {saving ? "Saving..." : initialProject ? "Save Project" : "Create Project & Chat"}
              </button>
            </div>
          </form>
        </div>
      </div>
    </ModalPortal>
  );
}
