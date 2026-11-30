"use client";

import { useMemo, useState } from "react";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import { toast } from "@/lib/admin/feedback";
import {
  resolveDisplayClientLabel,
  type WorkspaceAccount,
} from "@/lib/admin/workspace";
import { claimProjectsForAm } from "@/lib/admin/workspaceStore";
import type { Project, TaskRow } from "@/components/admin/projects/types";

interface Props {
  unassignedProjects: Project[];
  tasks: TaskRow[];
  myAccounts: WorkspaceAccount[];
  currentUid?: string | null;
  currentEmail: string;
  currentName: string;
  onClose: () => void;
  onClaimed?: (projectIds: string[]) => void;
}

export default function ClaimUnassignedProjectsModal({
  unassignedProjects,
  tasks,
  myAccounts,
  currentUid = null,
  currentEmail,
  currentName,
  onClose,
  onClaimed,
}: Props) {
  const [search, setSearch] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [linkMode, setLinkMode] = useState<string>(""); // "" = standalone, accountId, or "__new__"
  const [newAccountName, setNewAccountName] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const cleanEmail = (currentEmail || "").trim().toLowerCase();

  // Defense-in-depth: strictly list ONLY unassigned legacy projects (zero AM owner & zero linked account).
  const strictUnassigned = useMemo(
    () =>
      unassignedProjects
        .filter((p) => !(p.accountManagerEmail || "").trim() && !(p.accountId || "").trim())
        .sort((a, b) => a.name.localeCompare(b.name)),
    [unassignedProjects],
  );

  const validUnassignedIdSet = useMemo(
    () => new Set(strictUnassigned.map((p) => p.id)),
    [strictUnassigned],
  );

  // Drop any IDs that were claimed in realtime by another AM while modal is open
  const activeSelectedIds = useMemo(
    () => selectedIds.filter((id) => validUnassignedIdSet.has(id)),
    [selectedIds, validUnassignedIdSet],
  );
  const selectedSet = useMemo(() => new Set(activeSelectedIds), [activeSelectedIds]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return strictUnassigned;
    return strictUnassigned.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.clientName || "").toLowerCase().includes(q) ||
        (p.description || "").toLowerCase().includes(q),
    );
  }, [strictUnassigned, search]);

  const taskCountByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of tasks) {
      if (!t.projectId) continue;
      map.set(t.projectId, (map.get(t.projectId) ?? 0) + 1);
    }
    return map;
  }, [tasks]);

  const allFilteredSelected =
    filtered.length > 0 && filtered.every((p) => selectedSet.has(p.id));

  const toggleProject = (projectId: string) => {
    setSelectedIds((prev) =>
      prev.includes(projectId) ? prev.filter((id) => id !== projectId) : [...prev, projectId],
    );
  };

  const handleToggleSelectAllFiltered = () => {
    if (allFilteredSelected) {
      const filteredSet = new Set(filtered.map((p) => p.id));
      setSelectedIds((prev) => prev.filter((id) => !filteredSet.has(id)));
    } else {
      const merged = new Set([...activeSelectedIds, ...filtered.map((p) => p.id)]);
      setSelectedIds(Array.from(merged));
    }
  };

  const handleBatchClaim = async () => {
    if (!cleanEmail || activeSelectedIds.length === 0) return;
    if (linkMode === "__new__" && !newAccountName.trim()) {
      toast.warning("Enter a name for the new account, or select No linked account.");
      return;
    }

    const verifiedAccount =
      linkMode && linkMode !== "__new__"
        ? myAccounts.find(
            (a) =>
              a.id === linkMode &&
              (a.ownerEmail || "").trim().toLowerCase() === cleanEmail,
          ) ?? null
        : null;

    const chosenProjects = strictUnassigned.filter((p) => selectedSet.has(p.id));
    setSubmitting(true);
    try {
      const { claimedCount } = await claimProjectsForAm({
        projectIds: chosenProjects.map((p) => p.id),
        projectNames: chosenProjects.map((p) => p.name),
        actor: {
          uid: currentUid,
          email: cleanEmail,
          name: currentName,
          isSuperAdmin: false,
        },
        accountId: verifiedAccount?.id ?? null,
        autoCreateAccountName: linkMode === "__new__" ? newAccountName.trim() : null,
        allAccounts: myAccounts,
      });

      toast.success(
        claimedCount === 1
          ? `Added "${chosenProjects[0]?.name || "project"}" to your workspace`
          : `Added ${claimedCount} projects to your workspace`,
        {
          description: verifiedAccount
            ? `Linked to account "${verifiedAccount.name}".`
            : linkMode === "__new__"
              ? `Created and linked account "${newAccountName.trim()}".`
              : "Now visible in your Projects & My Workspace.",
        },
      );
      setSelectedIds([]);
      setNewAccountName("");
      onClaimed?.(chosenProjects.map((p) => p.id));
      if (claimedCount >= strictUnassigned.length) {
        onClose();
      }
    } catch (err) {
      console.error("[workspace] batch claim unassigned projects failed", err);
      toast.error("Could not add selected projects", {
        description:
          "Project selection may be locked by Super Admin, or one of the projects was already claimed.",
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalPortal onClose={onClose}>
      <div
        className="fixed inset-0 z-[120] flex items-center justify-center overflow-y-auto bg-zinc-950/55 p-4 backdrop-blur-xs animate-fade-in"
        onClick={onClose}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="claim-unassigned-modal-title"
          className="ui-card flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl text-xs shadow-2xl animate-scale-in"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="flex items-start justify-between gap-3 border-b border-zinc-100 px-6 py-4">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-amber-700">
                Available Studio Projects
              </p>
              <h3
                id="claim-unassigned-modal-title"
                className="mt-0.5 text-base font-bold text-zinc-950"
              >
                Choose Your Projects ({strictUnassigned.length} available)
              </h3>
              <p className="mt-0.5 text-[11px] text-zinc-500">
                Select one or more unassigned projects below to move them into your private workspace &amp; Projects tab.
              </p>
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

          {/* Search + Select All + Link Account Bar */}
          {strictUnassigned.length > 0 && (
            <div className="space-y-2.5 border-b border-zinc-100 bg-zinc-50/70 px-6 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search available projects by name or client..."
                  aria-label="Search unassigned projects"
                  className="min-w-[180px] flex-1 rounded-xl border border-zinc-200 bg-white px-3 py-1.5 text-xs text-zinc-900 focus:border-zinc-900 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={filtered.length === 0 || submitting}
                  onClick={handleToggleSelectAllFiltered}
                  className="cursor-pointer rounded-xl border border-zinc-200 bg-white px-3 py-1.5 text-[11px] font-semibold text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50"
                >
                  {allFilteredSelected ? "Deselect All" : `Select All (${filtered.length})`}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <label
                  htmlFor="claim-link-account-select"
                  className="text-[11px] font-semibold text-zinc-600"
                >
                  Optional Account Link:
                </label>
                <select
                  id="claim-link-account-select"
                  value={linkMode}
                  disabled={submitting}
                  onChange={(e) => setLinkMode(e.target.value)}
                  className="min-w-[190px] flex-1 cursor-pointer rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-zinc-800 focus:border-zinc-900 focus:outline-none"
                >
                  <option value="">No linked account (standalone projects)</option>
                  {myAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      Link to existing: {acc.name}
                    </option>
                  ))}
                  <option value="__new__">+ Auto-create new client account…</option>
                </select>
                {linkMode === "__new__" && (
                  <input
                    type="text"
                    value={newAccountName}
                    disabled={submitting}
                    onChange={(e) => setNewAccountName(e.target.value)}
                    placeholder="New account / brand name..."
                    aria-label="New client account name"
                    className="min-w-[170px] flex-1 rounded-xl border border-zinc-300 bg-white px-2.5 py-1.5 text-[11px] text-zinc-900 focus:border-zinc-900 focus:outline-none"
                  />
                )}
              </div>
            </div>
          )}

          {/* Scrollable Project List */}
          <div className="flex-1 overflow-y-auto px-6 py-4">
            {filtered.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-200 bg-zinc-50/60 p-8 text-center">
                <p className="text-sm font-semibold text-zinc-900">
                  {strictUnassigned.length === 0
                    ? "No unassigned projects remaining"
                    : "No matching unassigned projects"}
                </p>
                <p className="mt-1 text-xs text-zinc-500">
                  {strictUnassigned.length === 0
                    ? "Every studio project already has an Account Manager assigned."
                    : "Try a different search term."}
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {filtered.map((proj) => {
                  const count = taskCountByProject.get(proj.id) ?? 0;
                  const checked = selectedSet.has(proj.id);
                  const displayClient = resolveDisplayClientLabel(proj.clientName, proj.name);
                  const showClientSubtitle =
                    displayClient.toLowerCase() !== proj.name.trim().toLowerCase();

                  return (
                    <label
                      key={proj.id}
                      className={`flex cursor-pointer items-center gap-3 rounded-xl border p-3.5 transition-all ${
                        checked
                          ? "border-red-400 bg-red-50/40 ring-1 ring-red-200"
                          : "border-zinc-200/90 bg-white hover:border-zinc-300 hover:bg-zinc-50/60"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={submitting}
                        onChange={() => toggleProject(proj.id)}
                        className="h-4 w-4 shrink-0 cursor-pointer rounded border-zinc-300 accent-red-600"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="truncate text-sm font-bold text-zinc-950">{proj.name}</p>
                          <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10px] font-semibold uppercase text-zinc-600">
                            {proj.status || "active"}
                          </span>
                        </div>
                        <p className="mt-0.5 text-[11px] text-zinc-500">
                          {showClientSubtitle ? `${displayClient} · ` : ""}
                          {count} task{count === 1 ? "" : "s"}
                        </p>
                      </div>
                      <span
                        className={`shrink-0 rounded-lg px-2 py-0.5 font-code text-[10px] font-semibold ${
                          checked
                            ? "bg-red-600 text-white"
                            : "bg-zinc-100 text-zinc-500"
                        }`}
                      >
                        {checked ? "Selected" : "Select"}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          {/* Sticky Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 bg-white px-6 py-3.5">
            <span className="font-code text-[11px] font-semibold text-zinc-500">
              {activeSelectedIds.length} selected
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={submitting}
                className="brutal-btn-outline"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={activeSelectedIds.length === 0 || submitting}
                onClick={() => void handleBatchClaim()}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {submitting
                  ? "Adding…"
                  : activeSelectedIds.length <= 1
                    ? `Add ${activeSelectedIds.length || 1} Project to My Workspace`
                    : `Add ${activeSelectedIds.length} Projects to My Workspace`}
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
