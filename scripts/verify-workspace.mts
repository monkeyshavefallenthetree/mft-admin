/**
 * Automated verification for Account Manager "My Workspace" & Task Assigner Attribution:
 *  1. Firestore security rules (workspaceAccounts isolation + task anti-spoofing)
 *  2. Account Manager directory & navigation route guards (/admin/workspace)
 *  3. Shared task attribution contract (create, reassign, history cap, legacy fallbacks)
 *  4. Pure workspace logic (normalization, project link/reassign sync, AM workloads, unassigned clients, assigner summary)
 *
 * Run:  node scripts/verify-workspace.mts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(rootDir, "src");

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const base = path.join(srcDir, specifier.slice(2));
      for (const ext of ["", ".ts", ".tsx", "/index.ts"]) {
        const candidate = base + ext;
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const base = path.resolve(parentDir, specifier);
      for (const ext of ["", ".ts", ".tsx", "/index.ts"]) {
        const candidate = base + ext;
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const navMod = await import("../src/lib/admin/nav.ts");
const attrMod = await import("../src/lib/admin/taskAttribution.ts");
const wsMod = await import("../src/lib/admin/workspace.ts");
const wsSettingsMod = await import("../src/lib/admin/workspaceSettings.ts");

let passed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  ✗ ${name} -> ${msg}`);
  }
}

/* ─────────────────────────── [1] Firestore Rules ─────────────────────────── */
console.log("\n[1] Firestore rules: per-AM isolation (workspaceAccounts, projects, tasks) & anti-spoofing");

await test("workspaceAccounts rules isolate read/write per AM email, grant Super Admin full control, and block hr_admin/workers", () => {
  const rules = fs.readFileSync(path.join(rootDir, "firestore.rules"), "utf8");
  assert.match(rules, /function authEmail\(\)/);
  assert.match(rules, /function nonEmptyString\(d, key\)/);
  assert.match(rules, /function lowerStr\(d, key\)/);
  const wsBlock = rules.match(/match \/workspaceAccounts\/\{accountId\}\s*\{[\s\S]*?\n    \}/);
  assert.ok(wsBlock, "match /workspaceAccounts/{accountId} rule block must exist");
  const body = wsBlock![0];
  assert.doesNotMatch(body, /allow (?:read|list|get):\s*if isOpsAdmin\(\);/, "workspaceAccounts MUST NOT grant global ops_admin read");
  assert.match(body, /allow get:\s*if isSuperAdmin\(\) \|\| \(isOpsAdmin\(\) && \(resource == null \|\| lowerStr\(resource\.data, 'ownerEmail'\) == authEmail\(\)\)\);/);
  assert.match(body, /allow list:\s*if isSuperAdmin\(\) \|\| \(isOpsAdmin\(\) && resource\.data\.ownerEmail == authEmail\(\)\);/);
  assert.match(body, /allow create:\s*if isSuperAdmin\(\)/);
  assert.match(body, /nonEmptyString\(request\.resource\.data, 'name'\)/);
  assert.match(body, /request\.resource\.data\.ownerEmail == authEmail\(\)/);
  assert.match(body, /lowerStr\(request\.resource\.data, 'createdByEmail'\) == authEmail\(\)/);
  assert.match(body, /allow update:\s*if isSuperAdmin\(\)/);
  assert.match(body, /lowerStr\(resource\.data, 'ownerEmail'\) == authEmail\(\)/);
  assert.match(body, /lowerStr\(request\.resource\.data, 'ownerEmail'\) == lowerStr\(resource\.data, 'ownerEmail'\)/);
  assert.match(body, /allow delete:\s*if isSuperAdmin\(\)/);
  assert.doesNotMatch(body, /isHrAdmin|isAdmin\(\)/, "workspaceAccounts must NOT allow hr_admin");
});

await test("projects & global admin collections strictly isolate ops_admin to own projects + claiming unassigned legacy projects", () => {
  const rules = fs.readFileSync(path.join(rootDir, "firestore.rules"), "utf8");
  assert.match(rules, /function isOwnedProject\(d\)/);
  assert.match(rules, /function isUnassignedProject\(d\)/);
  assert.match(rules, /function isOwnedWorkspaceAccount\(accountId\)/);
  assert.match(rules, /function isAmOwnedTask\(d\)/);

  // isOwnedProject checks BOTH accountManagerEmail AND owned workspaceAccount (accountId)
  const ownedProjFn = rules.match(/function isOwnedProject\(d\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(ownedProjFn, "isOwnedProject(d) helper must exist");
  assert.match(ownedProjFn![0], /lowerStr\(d, 'accountManagerEmail'\) == authEmail\(\)/);
  assert.match(ownedProjFn![0], /nonEmptyString\(d, 'accountId'\)/);
  assert.match(ownedProjFn![0], /isOwnedWorkspaceAccount\(d\.get\('accountId', ''\)\)/);

  // isUnassignedProject requires BOTH accountManagerEmail and accountId absent/empty
  const unassProjFn = rules.match(/function isUnassignedProject\(d\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(unassProjFn, "isUnassignedProject(d) helper must exist");
  assert.match(unassProjFn![0], /!nonEmptyString\(d, 'accountManagerEmail'\)/);
  assert.match(unassProjFn![0], /!nonEmptyString\(d, 'accountId'\)/);

  // isAmOwnedTask uses nonEmptyString + exists() guards AND includes assignedByEmail
  const amTaskFn = rules.match(/function isAmOwnedTask\(d\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(amTaskFn, "isAmOwnedTask(d) helper must exist");
  assert.match(amTaskFn![0], /nonEmptyString\(d, 'projectId'\)/);
  assert.match(amTaskFn![0], /exists\(\/databases\/\$\(database\)\/documents\/projects\/\$\(d\.get\('projectId', ''\)\)\)/);
  assert.match(amTaskFn![0], /lowerStr\(d, 'createdByEmail'\) == authEmail\(\)/);
  assert.match(amTaskFn![0], /lowerStr\(d, 'assignedByEmail'\) == authEmail\(\)/);

  const projBlock = rules.match(/match \/projects\/\{id\}\s*\{[\s\S]*?\n    \}/);
  assert.ok(projBlock, "match /projects/{id} rule block must exist");
  const pBody = projBlock![0];
  assert.doesNotMatch(pBody, /allow create:\s*if isOpsAdmin\(\);/);
  assert.doesNotMatch(pBody, /allow delete:\s*if isOpsAdmin\(\);/);
  assert.match(pBody, /lowerStr\(request\.resource\.data, 'accountManagerEmail'\) == authEmail\(\)/);
  assert.match(pBody, /lowerStr\(request\.resource\.data, 'createdByEmail'\) == authEmail\(\)/);
  assert.match(pBody, /isUnassignedProject\(resource\.data\)/);
  assert.match(pBody, /changedOnly\(\['accountId', 'accountManagerEmail', 'accountManagerName', 'updatedAt'\]\)/);
  assert.match(pBody, /isOwnedWorkspaceAccount\(request\.resource\.data\.get\('accountId', ''\)\)/);
  assert.match(pBody, /allow delete:\s*if isSuperAdmin\(\) \|\| \(isOpsAdmin\(\) && isOwnedProject\(resource\.data\)\);/);

  // AM-1: tasks/{id}/messages must support virtual `project_${projectId}` group chat paths + exists() guards
  const taskMsgBlock = rules.match(/match \/tasks\/\{id\}[\s\S]*?match \/messages\/\{msgId\}\s*\{[\s\S]*?\n      \}/);
  assert.ok(taskMsgBlock, "match /tasks/{id}/messages/{msgId} rule block must exist");
  assert.match(taskMsgBlock![0], /exists\(\/databases\/\$\(database\)\/documents\/tasks\/\$\(id\)\)/);
  assert.match(taskMsgBlock![0], /id\[0:8\] == 'project_'/);
  assert.match(taskMsgBlock![0], /exists\(\/databases\/\$\(database\)\/documents\/projects\/\$\(id\[8:id\.size\(\)\]\)\)/);
  assert.match(taskMsgBlock![0], /isOwnedProject\(get\(\/databases\/\$\(database\)\/documents\/projects\/\$\(id\[8:id\.size\(\)\]\)\)\.data\)/);

  // AM-1: projects/{id}/messages must also guard with exists() before get()
  assert.match(pBody, /exists\(\/databases\/\$\(database\)\/documents\/projects\/\$\(id\)\) && isOwnedProject/);

  // settings, holidays, submissions must block ops_admin
  const subBlock = rules.match(/match \/submissions\/\{id\}\s*\{[\s\S]*?\n    \}/);
  assert.ok(subBlock);
  assert.match(subBlock![0], /allow read, write:\s*if isSuperAdmin\(\);/);

  const settingsBlock = rules.match(/match \/settings\/\{id\}\s*\{[\s\S]*?\n    \}/);
  assert.ok(settingsBlock);
  assert.match(settingsBlock![0], /allow write:\s*if isSuperAdmin\(\) \|\| \(isHrAdmin\(\) && id == 'hr'\);/);

  const holidaysBlock = rules.match(/match \/holidays\/\{id\}\s*\{[\s\S]*?\n    \}/);
  assert.ok(holidaysBlock);
  assert.match(holidaysBlock![0], /allow write:\s*if isHrAdmin\(\);/);
});

await test("tasks rules enforce per-AM ownership (isAmOwnedTask), unchanged legacy links, and worker attribution anti-spoofing", () => {
  const rules = fs.readFileSync(path.join(rootDir, "firestore.rules"), "utf8");
  const tasksBlock = rules.match(/match \/tasks\/\{id\}\s*\{[\s\S]*?match \/messages\/\{msgId\}/);
  assert.ok(tasksBlock, "match /tasks/{id} rule block must exist");
  const body = tasksBlock![0];
  assert.doesNotMatch(body, /allow create:\s*if isOpsAdmin\(\)\s*\|\|/, "tasks create must NOT grant unrestricted isOpsAdmin()");
  assert.doesNotMatch(body, /allow delete:\s*if isOpsAdmin\(\)\s*\|\|/, "tasks delete must NOT grant unrestricted isOpsAdmin()");
  assert.doesNotMatch(body, /allow update:\s*if isOpsAdmin\(\)\s*\|\|/, "tasks update must NOT grant unrestricted isOpsAdmin()");
  assert.match(body, /isAmOwnedTask\(resource\.data\)/);
  assert.match(body, /isOwnedWorkspaceAccount\(request\.resource\.data\.get\('accountId', ''\)\)/);
  assert.match(body, /lowerStr\(request\.resource\.data, 'createdByEmail'\) == authEmail\(\)/);
  assert.match(body, /request\.resource\.data\.get\('assignedBy', ''\) == request\.auth\.uid/);
  assert.match(body, /lowerStr\(request\.resource\.data, 'assignedByEmail'\) == authEmail\(\)/);
  assert.match(body, /'assignedBy',\s*'assignedByEmail',\s*'assignedByName',\s*'assignedByRole'/);
  assert.match(body, /'assignedAt',\s*'assignmentHistory'/);
  // Unchanged legacy projectId/accountId permitted on AM task update
  assert.match(body, /request\.resource\.data\.get\('projectId', null\) == resource\.data\.get\('projectId', null\)/);
  assert.match(body, /request\.resource\.data\.get\('accountId', null\) == resource\.data\.get\('accountId', null\)/);
  // createdBy* must NEVER appear inside changedOnly([...]) for worker updates; accountId/accountName MUST be allowed
  const changedOnlyMatch = body.match(/changedOnly\(\[[\s\S]*?\]\)/);
  assert.ok(changedOnlyMatch, "worker changedOnly list must exist on tasks update");
  assert.doesNotMatch(changedOnlyMatch![0], /'createdBy/);
  assert.match(changedOnlyMatch![0], /'accountId',\s*'accountName'/);
});

await test("Firestore CEL safety scanner: ZERO unsafe .get('k', '') is string patterns anywhere in firestore.rules", () => {
  const rules = fs.readFileSync(path.join(rootDir, "firestore.rules"), "utf8");
  const codeOnly = rules
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");

  // Exact CEL runtime crash bug: map.get('k', '') returns '' when key is absent;
  // '' is string evaluates true, causing subsequent direct d.k reads to throw Property undefined -> PERMISSION_DENIED.
  const unsafeStringGet = codeOnly.match(/\.get\('[^']+',\s*''\)\s+is\s+string/g) ?? [];
  assert.deepEqual(
    unsafeStringGet,
    [],
    `Found unsafe CEL .get('k', '') is string pattern(s): ${unsafeStringGet.join(", ")}`,
  );

  // Also forbid `.get('k', []) is list` followed by direct `.k` access
  const unsafeListGet = codeOnly.match(/\.get\('[^']+',\s*\[\]\)\s+is\s+list/g) ?? [];
  assert.deepEqual(
    unsafeListGet,
    [],
    `Found unsafe CEL .get('k', []) is list pattern(s): ${unsafeListGet.join(", ")}`,
  );

  // Verify safe null-sentinel helpers are defined cleanly
  assert.match(codeOnly, /function nonEmptyString\(d, key\)\s*\{\s*return d != null && d\.get\(key, null\) is string && d\.get\(key, ''\) != '';\s*\}/);
  assert.match(codeOnly, /function lowerStr\(d, key\)\s*\{\s*return d != null && d\.get\(key, null\) is string \? d\.get\(key, ''\)\.lower\(\) : '';\s*\}/);

  // Verify workspaceStore.ts preserves AM ownership when unlinking/deleting accounts with accountId-only legacy projects
  const wsStore = fs.readFileSync(path.join(rootDir, "src/lib/admin/workspaceStore.ts"), "utf8");
  assert.match(wsStore, /accountId:\s*null,\s*accountManagerEmail:\s*ownerEmail/);
  assert.match(wsStore, /accountId:\s*null,\s*\.\.\.\(cleanOwnerEmail/);
});

await test("Firestore Query-Prover guard: allow list / allow read rules NEVER use lowerStr(), resource.data.get(), or ownsExistingSafe()", () => {
  const rules = fs.readFileSync(path.join(rootDir, "firestore.rules"), "utf8");
  const codeOnly = rules
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");

  // ownsExisting() MUST stay a direct property comparison for Firestore's query prover on `allow list`
  const ownsExistingFn = codeOnly.match(/function ownsExisting\(\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(ownsExistingFn, "ownsExisting() helper must exist");
  assert.match(ownsExistingFn![0], /resource\.data\.workerId == request\.auth\.uid/);
  assert.doesNotMatch(ownsExistingFn![0], /resource\.data\.get\(/, "ownsExisting() must NOT use .get() (breaks query prover)");

  const ownsExistingSafeFn = codeOnly.match(/function ownsExistingSafe\(\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(ownsExistingSafeFn, "ownsExistingSafe() helper must exist for get/update/delete");
  assert.match(ownsExistingSafeFn![0], /resource != null && resource\.data\.get\('workerId', ''\) == request\.auth\.uid/);

  // Scan EVERY `allow list:` and `allow read:` statement in firestore.rules
  const listAndReadStmts = codeOnly.match(/allow\s+(?:list|read)(?:\s*,\s*(?:write|get|create|update|delete))*\s*:[\s\S]*?;/g) ?? [];
  assert.ok(listAndReadStmts.length >= 10, "Expected allow list/read rules to be scanned");
  for (const stmt of listAndReadStmts) {
    assert.doesNotMatch(
      stmt,
      /\blowerStr\s*\(/,
      `Firestore Query-Prover violation: lowerStr() inside list/read rule -> ${stmt.trim()}`,
    );
    assert.doesNotMatch(
      stmt,
      /\bresource\.data\.get\s*\(/,
      `Firestore Query-Prover violation: resource.data.get() inside list/read rule -> ${stmt.trim()}`,
    );
    assert.doesNotMatch(
      stmt,
      /\bownsExistingSafe\s*\(/,
      `Firestore Query-Prover violation: ownsExistingSafe() inside list/read rule -> ${stmt.trim()}`,
    );
  }

  // Spot-check direct query-prover predicates on adminNotifications & chatNotifications allow list
  assert.match(
    codeOnly,
    /allow list:\s*if isSuperAdmin\(\)\s*\|\|\s*\(isOpsAdmin\(\) && resource\.data\.targetRoles is list && 'ops_admin' in resource\.data\.targetRoles\)/,
  );
  assert.match(
    codeOnly,
    /allow list:\s*if isOpsAdmin\(\) \|\| isHrAdmin\(\)\s*\|\|\s*\(isSignedIn\(\) && resource\.data\.recipientUid == request\.auth\.uid\);/,
  );

  // Verify settings/workspace enforcement in firestore.rules (canAmChooseProjects + canAmUnclaimProjects)
  assert.match(codeOnly, /function workspaceSettingsAllowsClaim\(cfg\)/);
  assert.match(codeOnly, /function workspaceSettingsAllowsUnclaim\(cfg\)/);
  assert.match(codeOnly, /function canAmChooseProjects\(\)/);
  assert.match(codeOnly, /function canAmUnclaimProjects\(\)/);
  assert.match(codeOnly, /isOpsAdmin\(\)\s*&& canAmChooseProjects\(\)\s*&& isUnassignedProject\(resource\.data\)/);
  assert.match(codeOnly, /isOpsAdmin\(\)\s*&& canAmUnclaimProjects\(\)\s*&& isOwnedProject\(resource\.data\)\s*&& isUnassignedProject\(request\.resource\.data\)/);
});

/* ─────────────────────────── [2] AM Directory & Nav Guards ─────────────────────────── */
console.log("\n[2] Account Manager directory & strict /admin/workspace-only navigation guards");

await test("Account Manager directory derives dynamically from ADMIN_ACCOUNTS with clean profiles", () => {
  const amOnly = navMod.getAccountManagerDirectory({ includeSuperAdmin: false });
  assert.deepEqual(
    amOnly.map((a) => ({ email: a.email, name: a.name, role: a.role })),
    [
      { email: "doaa@mft.com", name: "Doaa", role: "ops_admin" },
      { email: "gloria@mft.com", name: "Gloria", role: "ops_admin" },
    ],
  );
  const withSuper = navMod.getAccountManagerDirectory({ includeSuperAdmin: true });
  assert.equal(withSuper.length, 3);
  assert.equal(withSuper[2].email, "admin@mft.com");
  assert.equal(withSuper[2].name, "Super Admin");

  const future = navMod.getAccountManagerProfile("omar.hassan@mft.com");
  assert.equal(future.name, "Omar Hassan");
  assert.equal(future.initials, "OH");
});

await test("Nav route guards allow ops_admin ONLY on /admin/workspace & scoped /admin/projects and block all other routes", () => {
  assert.equal(navMod.getAdminRoleMeta("ops_admin").defaultHref, "/admin/workspace");
  assert.equal(navMod.isPathAllowedForRole("/admin/workspace", "ops_admin"), true);
  assert.equal(navMod.isPathAllowedForRole("/admin/projects", "ops_admin"), true);
  assert.equal(navMod.isPathAllowedForRole("/admin/workspace", "super_admin"), true);
  assert.equal(navMod.isPathAllowedForRole("/admin/workspace", "hr_admin"), false);
  assert.equal(navMod.isPathAllowedForRole("/admin/projects", "hr_admin"), false);

  // ops_admin MUST remain blocked from ALL other studio-wide & HR routes
  for (const blocked of [
    "/admin",
    "/admin/tasks",
    "/admin/client-portal",
    "/admin/submissions",
    "/admin/hr",
    "/admin/workers",
    "/admin/work-sessions",
    "/admin/exceptions",
    "/admin/reports",
  ]) {
    assert.equal(
      navMod.isPathAllowedForRole(blocked, "ops_admin"),
      false,
      `ops_admin must be blocked from ${blocked}`,
    );
  }

  const opsItems = navMod.getNavItemsForRole("ops_admin");
  assert.deepEqual(
    opsItems.map((i) => i.href),
    ["/admin/workspace", "/admin/projects"],
    "ops_admin must see ONLY My Workspace and Projects in sidebar",
  );

  // Super Admin still has full access to every studio page
  assert.equal(navMod.isPathAllowedForRole("/admin/projects", "super_admin"), true);
  assert.equal(navMod.isPathAllowedForRole("/admin/tasks", "super_admin"), true);
  assert.equal(navMod.isPathAllowedForRole("/admin/client-portal", "super_admin"), true);
  assert.equal(navMod.isPathAllowedForRole("/admin/submissions", "super_admin"), true);

  // resolveHrefForRole keeps /admin/projects direct for ops_admin while translating /admin/tasks into /admin/workspace?tab=tasks
  assert.equal(
    navMod.resolveHrefForRole("/admin/projects?project=p1&view=chat", "ops_admin"),
    "/admin/projects?project=p1&view=chat",
  );
  assert.equal(
    navMod.resolveHrefForRole("/admin/tasks?task=t1", "ops_admin"),
    "/admin/workspace?tab=tasks&task=t1",
  );
  assert.equal(
    navMod.resolveHrefForRole("/admin/submissions", "ops_admin"),
    "/admin/workspace",
  );
  assert.equal(
    navMod.resolveHrefForRole("/admin/projects?project=p1", "super_admin"),
    "/admin/projects?project=p1",
  );

  const hrItems = navMod.getNavItemsForRole("hr_admin");
  assert.equal(hrItems.some((i) => i.href === "/admin/workspace"), false, "hr_admin must NOT see My Workspace");
});

/* ─────────────────────────── [3] Task Attribution Contract ─────────────────────────── */
console.log("\n[3] Task attribution contract (create, reassign, history cap & legacy fallback)");

await test("buildTaskCreateAttribution stamps creator, assigner, workerIds, account & ISO assignmentHistory", () => {
  const doaa = attrMod.resolveTaskActor({ uid: "uid_doaa", email: "DOAA@MFT.COM" });
  assert.equal(doaa.name, "Doaa");
  assert.equal(doaa.email, "doaa@mft.com");
  assert.equal(doaa.role, "ops_admin");

  const stamp = attrMod.buildTaskCreateAttribution({
    actor: doaa,
    assignedTo: ["w1", "w2", "w1"],
    assignedWorkerName: "Ahmed, Mona",
    accountId: "acc_arc",
    accountName: "ARC Studio",
    assignedAtValue: "__SERVER_TS__",
    nowIso: "2026-11-29T10:00:00.000Z",
  });

  assert.equal(stamp.createdBy, "uid_doaa");
  assert.equal(stamp.createdByEmail, "doaa@mft.com");
  assert.equal(stamp.createdByName, "Doaa");
  assert.equal(stamp.createdByRole, "ops_admin");
  assert.equal(stamp.assignedBy, "uid_doaa");
  assert.equal(stamp.assignedByEmail, "doaa@mft.com");
  assert.equal(stamp.assignedByName, "Doaa");
  assert.equal(stamp.assignedByRole, "ops_admin");
  assert.equal(stamp.assignedAt, "__SERVER_TS__");
  assert.deepEqual(stamp.assignedWorkerIds, ["w1", "w2"]);
  assert.equal(stamp.accountId, "acc_arc");
  assert.equal(stamp.accountName, "ARC Studio");
  assert.equal(stamp.assignmentHistory?.length, 1);
  assert.equal(stamp.assignmentHistory![0].assignedAt, "2026-11-29T10:00:00.000Z");
  assert.notEqual(stamp.assignmentHistory![0].assignedAt, "__SERVER_TS__", "NEVER put serverTimestamp inside array");
});

await test("buildTaskReassignAttribution skips unchanged assignees, preserves createdBy*, & caps history to 10", () => {
  const gloria = attrMod.resolveTaskActor({ uid: "uid_gloria", email: "gloria@mft.com" });
  assert.equal(gloria.name, "Gloria");
  assert.equal(gloria.role, "ops_admin");

  // Unchanged (different order only) -> does NOT overwrite assignedBy*
  const noop = attrMod.buildTaskReassignAttribution({
    actor: gloria,
    prevAssignedTo: ["w1", "w2"],
    nextAssignedTo: ["w2", "w1"],
    assignedWorkerName: "Mona, Ahmed",
  });
  assert.equal("assignedBy" in noop, false);
  assert.deepEqual(noop.assignedWorkerIds, ["w2", "w1"]);

  // Changed + 10 existing history entries -> appends & caps strictly to 10, never touches createdBy*
  const existing10 = Array.from({ length: 10 }, (_, idx) => ({
    assignedBy: `u${idx}`,
    assignedByEmail: "doaa@mft.com",
    assignedByName: "Doaa",
    assignedByRole: "ops_admin",
    assignedWorkerIds: [`w${idx}`],
    assignedWorkerName: `Worker ${idx}`,
    assignedAt: `2026-11-0${idx + 1}T09:00:00.000Z`,
  }));

  const changed = attrMod.buildTaskReassignAttribution({
    actor: gloria,
    prevAssignedTo: ["w1"],
    nextAssignedTo: ["w3"],
    assignedWorkerName: "Karim",
    prevHistory: existing10,
    assignedAtValue: "__SERVER_TS__",
    nowIso: "2026-11-29T12:00:00.000Z",
  });
  assert.equal("createdBy" in changed, false, "Reassignment MUST preserve immutable createdBy*");
  assert.equal(changed.assignedBy, "uid_gloria");
  assert.equal(changed.assignedByEmail, "gloria@mft.com");
  assert.equal(changed.assignedByName, "Gloria");
  assert.equal(changed.assignedByRole, "ops_admin");
  assert.equal(changed.assignedAt, "__SERVER_TS__");
  assert.equal(changed.assignmentHistory?.length, 10, "History must be capped at 10 entries");
  assert.equal(changed.assignmentHistory![9].assignedByName, "Gloria");
  assert.equal(changed.assignmentHistory![0].assignedBy, "u1", "Oldest entry u0 dropped");
});

await test("resolveTaskAssigner & legacy attribution labels unify emails, UIDs, and canonical admin names cleanly", () => {
  const workers = [
    { id: "w_sara", firstName: "Sara", lastName: "Nabil", email: "sara@mft.com", role: "designer" },
    { id: "w_noemail", firstName: "Karim", lastName: "Adel" },
  ];

  // Legacy empty task
  const legacy = attrMod.resolveTaskAssigner({}, workers);
  assert.equal(legacy.key, "__legacy__");
  assert.equal(legacy.label, "Unrecorded (Legacy)");
  assert.equal(legacy.isLegacy, true);
  assert.equal(attrMod.getTaskAssignerLabel({}), "Unrecorded (Legacy)");

  // Bare canonical admin names ("Doaa", "Admin", "Super Admin") unify with canonical email keys!
  const byBareDoaa = attrMod.resolveTaskAssigner({ createdByName: "Doaa" }, workers);
  assert.equal(byBareDoaa.key, "doaa@mft.com");
  assert.equal(byBareDoaa.label, "Doaa");
  assert.equal(byBareDoaa.isLegacy, false);

  const byBareSuper = attrMod.resolveTaskAssigner({ createdByName: "Admin" }, workers);
  assert.equal(byBareSuper.key, "admin@mft.com");
  assert.equal(byBareSuper.label, "Super Admin");

  // Worker UID resolution (both with email and without email)
  const byWorkerUid = attrMod.resolveTaskAssigner({ createdBy: "w_sara" }, workers);
  assert.equal(byWorkerUid.key, "sara@mft.com");
  assert.equal(byWorkerUid.label, "Sara Nabil");

  const byWorkerUidNoEmail = attrMod.resolveTaskAssigner({ createdBy: "w_noemail" }, workers);
  assert.equal(byWorkerUidNoEmail.key, "uid:w_noemail");
  assert.equal(byWorkerUidNoEmail.label, "Karim Adel");

  assert.equal(attrMod.getTaskAssignerLabel({ assignedByEmail: "gloria@mft.com" }), "Gloria");
  assert.equal(
    attrMod.hasDistinctCreator({
      createdByEmail: "doaa@mft.com",
      createdByName: "Doaa",
      assignedByEmail: "gloria@mft.com",
      assignedByName: "Gloria",
    }),
    true,
  );
  assert.equal(
    attrMod.hasDistinctCreator({
      createdByEmail: "doaa@mft.com",
      createdByName: "Doaa",
      assignedByEmail: "doaa@mft.com",
      assignedByName: "Doaa",
    }),
    false,
  );

  // backfillIfMissing stamps legacy task even when assignees did not change
  const actor = attrMod.resolveTaskActor({ uid: "uid_super", email: "admin@mft.com" });
  const backfilled = attrMod.buildTaskReassignAttribution({
    actor,
    prevAssignedTo: ["w1"],
    nextAssignedTo: ["w1"],
    assignedWorkerName: "Ahmed",
    existingAssignedByEmail: null,
    backfillIfMissing: true,
  });
  assert.equal(backfilled.assignedByEmail, "admin@mft.com");
  assert.equal(backfilled.assignedByName, "Super Admin");
});

/* ─────────────────────────── [4] Pure Workspace Logic ─────────────────────────── */
console.log("\n[4] Workspace normalization, project ownership sync, workloads & client discovery");

await test("normalizeWorkspaceAccountInput blocks ops_admin from creating under another AM, allows Super Admin", () => {
  const amAttempt = wsMod.normalizeWorkspaceAccountInput(
    {
      name: "  ARC Motors  ",
      status: "active",
      priority: "high",
      ownerEmail: "gloria@mft.com",
      linkedProjectIds: ["p1", "p1", "p2"],
    },
    { uid: "u_doaa", email: "doaa@mft.com", name: "Doaa", isSuperAdmin: false },
  );
  assert.equal(amAttempt.name, "ARC Motors");
  assert.equal(amAttempt.ownerEmail, "doaa@mft.com", "ops_admin MUST own accounts they create");
  assert.equal(amAttempt.ownerName, "Doaa");
  assert.deepEqual(amAttempt.linkedProjectIds, ["p1", "p2"]);

  const superAssign = wsMod.normalizeWorkspaceAccountInput(
    {
      name: "Nile Foods",
      status: "onboarding",
      priority: "normal",
      ownerEmail: "GLORIA@MFT.COM",
    },
    { uid: "u_super", email: "admin@mft.com", name: "Super Admin", isSuperAdmin: true },
  );
  assert.equal(superAssign.ownerEmail, "gloria@mft.com");
  assert.equal(superAssign.ownerName, "Gloria");
  assert.equal(superAssign.createdByEmail, "admin@mft.com");
});

await test("buildProjectOwnershipSync & buildProjectReassignSync emit accurate project patches", () => {
  const sync = wsMod.buildProjectOwnershipSync({
    accountId: "acc1",
    ownerEmail: "doaa@mft.com",
    prevProjectIds: ["p1", "p2"],
    nextProjectIds: ["p2", "p3"],
  });
  assert.deepEqual(
    sync.toLink.map((x) => x.projectId),
    ["p2", "p3"],
  );
  assert.deepEqual(sync.toLink[0].patch, {
    accountId: "acc1",
    accountManagerEmail: "doaa@mft.com",
    accountManagerName: "Doaa",
  });
  assert.deepEqual(
    sync.toUnlink.map((x) => x.projectId),
    ["p1"],
  );
  assert.deepEqual(sync.toUnlink[0].patch, {
    accountId: null,
    accountManagerEmail: null,
    accountManagerName: null,
  });

  const reassign = wsMod.buildProjectReassignSync({
    accountId: "acc1",
    linkedProjectIds: ["p2"],
    projectsWithAccountId: [{ id: "p4", name: "Extra", accountId: "acc1" }],
    newOwnerEmail: "gloria@mft.com",
  });
  assert.deepEqual(
    reassign.map((r) => r.projectId).sort(),
    ["p2", "p4"],
  );
  assert.equal(reassign[0].patch.accountManagerEmail, "gloria@mft.com");
  assert.equal(reassign[0].patch.accountManagerName, "Gloria");
});

await test("computeAmWorkloads, discoverUnassignedClients & summarizeTaskAssigners aggregate accurately", () => {
  const accounts = [
    {
      id: "acc1",
      name: "ARC Motors",
      status: "active" as const,
      priority: "high" as const,
      ownerEmail: "doaa@mft.com",
      ownerName: "Doaa",
      linkedProjectIds: ["p1"],
      createdByEmail: "doaa@mft.com",
      createdByName: "Doaa",
    },
    {
      id: "acc2",
      name: "Cairo Coffee",
      status: "active" as const,
      priority: "normal" as const,
      ownerEmail: "gloria@mft.com",
      ownerName: "Gloria",
      linkedProjectIds: ["p2"],
      createdByEmail: "admin@mft.com",
      createdByName: "Super Admin",
    },
  ];
  const projects = [
    { id: "p1", name: "ARC Q4", clientName: "ARC Motors", accountId: "acc1", accountManagerEmail: "doaa@mft.com", accountManagerName: "Doaa" },
    { id: "p2", name: "Cairo Reels", clientName: "Cairo Coffee", accountId: "acc2", accountManagerEmail: "gloria@mft.com", accountManagerName: "Gloria" },
    { id: "p3", name: "Oasis Launch", clientName: "Oasis Co" },
    { id: "p4", name: "Oasis Brand", clientName: "Oasis Co" },
  ];
  const tasks = [
    { id: "t1", title: "Landing", projectId: "p1", accountId: "acc1", status: "pending-approval", dueDate: "2026-11-20", assignedByEmail: "doaa@mft.com", assignedByName: "Doaa" },
    { id: "t2", title: "Ads", projectId: "p1", accountId: "acc1", status: "completed", assignedByEmail: "doaa@mft.com", assignedByName: "Doaa" },
    { id: "t3", title: "Reels", projectId: "p2", accountId: "acc2", status: "in-progress", assignedByEmail: "gloria@mft.com", assignedByName: "Gloria" },
    { id: "t4", title: "Old task", projectId: "p3", status: "assigned" },
  ];

  const { workloads, unassignedProjects } = wsMod.computeAmWorkloads({
    accounts,
    projects,
    tasks,
    todayYmd: "2026-11-29",
  });

  assert.deepEqual(
    unassignedProjects.map((p) => p.id),
    ["p3", "p4"],
  );
  const doaaWl = workloads.find((w) => w.profile.email === "doaa@mft.com")!;
  assert.equal(doaaWl.ownedAccounts.length, 1);
  assert.equal(doaaWl.linkedProjectsCount, 1);
  assert.equal(doaaWl.tasksAssignedByCount, 2);
  assert.equal(doaaWl.pendingReviewCount, 1);
  assert.equal(doaaWl.overdueTasksCount, 1);
  assert.equal(doaaWl.completedTasksCount, 1);

  const gloriaWl = workloads.find((w) => w.profile.email === "gloria@mft.com")!;
  assert.equal(gloriaWl.ownedAccounts.length, 1);
  assert.equal(gloriaWl.tasksAssignedByCount, 1);
  assert.equal(gloriaWl.openTasksCount, 1);

  const suggestions = wsMod.discoverUnassignedClients(accounts, projects, tasks);
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].clientName, "Oasis Co");
  assert.deepEqual(suggestions[0].projectIds, ["p3", "p4"]);
  assert.equal(suggestions[0].openTasksCount, 1);

  const assigners = wsMod.summarizeTaskAssigners(tasks);
  assert.equal(assigners[0].name, "Doaa");
  assert.equal(assigners[0].count, 2);
  assert.equal(assigners[1].name, "Gloria");
  assert.equal(assigners[2].key, "__legacy__");
  assert.equal(assigners[2].isLegacy, true);

  // Standalone open task assigned by bare canonical name ("Doaa") counts in BOTH Assigned & Open!
  const extraTasks = [
    ...tasks,
    { id: "t5", title: "Standalone follow-up", status: "assigned", createdByName: "Doaa" },
  ];
  const { workloads: wl2 } = wsMod.computeAmWorkloads({
    accounts,
    projects,
    tasks: extraTasks,
    todayYmd: "2026-11-29",
  });
  const doaa2 = wl2.find((w) => w.profile.email === "doaa@mft.com")!;
  assert.equal(doaa2.tasksAssignedByCount, 3, "Bare canonical name 'Doaa' must unify with doaa@mft.com");
  assert.equal(doaa2.openTasksCount, 2, "Open standalone task assigned by Doaa must count in openTasksCount");

  // Punctuation-only clientName ("......") falls back to project name, & matching existing account name is NOT dropped
  const messyProjects = [
    ...projects,
    { id: "p5", name: "Cairo Coffee Rebrand", clientName: "Cairo Coffee" },
    { id: "p6", name: "Summer Reels Pack", clientName: "......" },
  ];
  const messySuggestions = wsMod.discoverUnassignedClients(accounts, messyProjects, tasks);
  assert.ok(
    messySuggestions.some((s) => s.clientName === "Summer Reels Pack" && s.projectIds.includes("p6")),
    "Punctuation-only clientName '......' must fall back cleanly to project name",
  );
  assert.ok(
    messySuggestions.some((s) => s.clientName === "Cairo Coffee" && s.projectIds.includes("p5")),
    "Unassigned project sharing an existing account's clientName must NOT be silently dropped",
  );
});

await test("settings/workspace helpers (canAmEmailChooseProjects / canAmEmailUnclaimProjects) mirror firestore.rules exactly", () => {
  // Missing doc -> choose defaults true, unclaim defaults false
  assert.equal(wsSettingsMod.canAmEmailChooseProjects(null, "doaa@mft.com"), true);
  assert.equal(wsSettingsMod.canAmEmailUnclaimProjects(null, "doaa@mft.com"), false);

  // Locked to Super Admin -> both choose & unclaim false even if allowAmUnclaim was left true
  const locked = { allowAmChooseProjects: false, allowedAmEmails: [], allowAmUnclaim: true };
  assert.equal(wsSettingsMod.canAmEmailChooseProjects(locked, "doaa@mft.com"), false);
  assert.equal(wsSettingsMod.canAmEmailUnclaimProjects(locked, "doaa@mft.com"), false);

  // Per-AM allowlist -> only listed AMs allowed
  const doaaOnly = { allowAmChooseProjects: true, allowedAmEmails: ["DOAA@MFT.COM"], allowAmUnclaim: true };
  assert.equal(wsSettingsMod.canAmEmailChooseProjects(doaaOnly, "doaa@mft.com"), true);
  assert.equal(wsSettingsMod.canAmEmailUnclaimProjects(doaaOnly, "doaa@mft.com"), true);
  assert.equal(wsSettingsMod.canAmEmailChooseProjects(doaaOnly, "gloria@mft.com"), false);
  assert.equal(wsSettingsMod.canAmEmailUnclaimProjects(doaaOnly, "gloria@mft.com"), false);
});

await test("WS-2 & WS-3: findStaleAccountProjectLinks prevents split-brain & taskDueYmd uses Africa/Cairo calendar day", () => {
  const stale = wsMod.findStaleAccountProjectLinks({
    targetAccountId: "acc_new",
    nextProjectIds: ["p1", "p2"],
    allAccounts: [
      {
        id: "acc_old",
        name: "Old",
        status: "active",
        priority: "normal",
        ownerEmail: "doaa@mft.com",
        ownerName: "Doaa",
        linkedProjectIds: ["p1", "p3"],
        createdByEmail: "doaa@mft.com",
        createdByName: "Doaa",
      },
      {
        id: "acc_new",
        name: "New",
        status: "active",
        priority: "normal",
        ownerEmail: "gloria@mft.com",
        ownerName: "Gloria",
        linkedProjectIds: ["p2"],
        createdByEmail: "admin@mft.com",
        createdByName: "Super Admin",
      },
    ],
  });
  assert.deepEqual(stale, [
    { accountId: "acc_old", ownerEmail: "doaa@mft.com", projectIdsToRemove: ["p1"] },
  ]);

  // 2026-11-28T22:00:00.000Z == 2026-11-29 00:00:00 Africa/Cairo (UTC+2 winter) -> NOT overdue on 2026-11-29
  assert.equal(wsMod.taskDueYmd("2026-11-28T22:00:00.000Z"), "2026-11-29");
  assert.equal(wsMod.taskDueYmd(new Date("2026-11-28T22:00:00.000Z")), "2026-11-29");
  assert.equal(wsMod.taskDueYmd({ toDate: () => new Date("2026-11-28T22:00:00.000Z") }), "2026-11-29");
  assert.equal(
    wsMod.isTaskOverdueYmd({ id: "t_midnight", status: "assigned", dueDate: "2026-11-28T22:00:00.000Z" }, "2026-11-29"),
    false,
  );
  // 2026-11-28T21:59:59.000Z == 2026-11-28 23:59:59 Africa/Cairo -> overdue on 2026-11-29
  assert.equal(wsMod.taskDueYmd("2026-11-28T21:59:59.000Z"), "2026-11-28");
  assert.equal(
    wsMod.isTaskOverdueYmd({ id: "t_prev", status: "assigned", dueDate: "2026-11-28T21:59:59.000Z" }, "2026-11-29"),
    true,
  );
  // Date-only string stays exact regardless of host TZ
  assert.equal(wsMod.taskDueYmd("2026-11-29"), "2026-11-29");
});

/* ─────────────────────────── [5] UI Isolation Audit ─────────────────────────── */
console.log("\n[5] UI & hook isolation audit (no cross-AM reads or team-accounts tab)");

await test("workspace/page.tsx & useAdminBadges.ts query workspaceAccounts by ownerEmail for ops_admin and remove team-accounts tab", () => {
  const wsPage = fs.readFileSync(
    path.join(rootDir, "src/app/admin/workspace/page.tsx"),
    "utf8",
  );
  assert.match(wsPage, /where\("ownerEmail", "==", currentEmail\)/);
  assert.doesNotMatch(wsPage, /team-accounts|All Team Accounts/);
  assert.match(wsPage, /deleteWorkspaceAccount\(acc, projects, isSuperAdmin\)/);
  assert.match(wsPage, /ClaimUnassignedProjectsModal/);
  assert.match(wsPage, /WorkspaceProjectDetail/);
  assert.match(wsPage, /WorkspaceMyTasksTab/);
  // AM-3: `?new=1` URL trigger wired cleanly
  assert.match(wsPage, /useUrlState\("new",\s*""\)/);
  // AM-4: AccountModalForm only receives `isSuperAdmin ? projects : myProjects` (unassigned projects strictly in Claim modal)
  assert.doesNotMatch(wsPage, /\[\.\.\.myProjects,\s*\.\.\.unassignedLegacyProjects\]/);
  // AM-5: UTC-noon dates prevent -1 day timezone shift
  assert.match(wsPage, /new Date\(`\$\{formData\.startDate\}T12:00:00Z`\)/);
  assert.match(wsPage, /new Date\(`\$\{formData\.dueDate\}T12:00:00Z`\)/);

  const accModal = fs.readFileSync(
    path.join(rootDir, "src/components/admin/workspace/AccountModalForm.tsx"),
    "utf8",
  );
  assert.doesNotMatch(accModal, /if \(!pOwnerEmail\) return true/, "AM-4: AccountModalForm must NOT expose unassigned legacy projects to AMs");

  const badges = fs.readFileSync(
    path.join(rootDir, "src/lib/admin/useAdminBadges.ts"),
    "utf8",
  );
  assert.match(badges, /where\("ownerEmail", "==", currentEmail\)/);
  assert.match(badges, /if \(isSuper\) \{[\s\S]*?collection\(db, "submissions"\)/);
  // AM-4: Initial-load toast race prevented by waiting for all 3 ownership snapshots
  assert.match(badges, /accountsReady && projectsReady && tasksReady/);
  // Account-linked projects included in ownedProjectIds (matches firestore.rules isOwnedProject)
  assert.match(badges, /p\.accountId && ownedAccountIds\.has\(p\.accountId\)/);

  // Scoped /admin/projects page invariants for ops_admin
  const projPage = fs.readFileSync(
    path.join(rootDir, "src/app/admin/projects/page.tsx"),
    "utf8",
  );
  assert.match(projPage, /where\("ownerEmail", "==", currentAdminInfo\.email\)/);
  assert.match(projPage, /if \(!authResolved\)/);
  assert.match(projPage, /allProjects=\{scopedProjects\}/);
  assert.match(projPage, /projects=\{scopedProjects\}/);
  assert.match(projPage, /ClaimUnassignedProjectsModal/);
  assert.match(projPage, /linkedProjectIds:\s*arrayRemove\(projectId\)/);

  // workers/page.tsx task write paths MUST stamp full attribution
  const workersPage = fs.readFileSync(
    path.join(rootDir, "src/app/admin/workers/page.tsx"),
    "utf8",
  );
  assert.match(workersPage, /buildTaskCreateAttribution\(/);
  assert.match(workersPage, /buildTaskReassignAttribution\(/);
});

await test("AM-2: Cross-AM lock-screen Web Push & adminNotifications privacy isolation", () => {
  const adminNotif = fs.readFileSync(
    path.join(rootDir, "src/lib/adminNotifications.ts"),
    "utf8",
  );
  assert.match(adminNotif, /targetEmails\?: string\[\]/);
  assert.match(adminNotif, /role === "ops_admin" && allowedTargetEmailSet/);

  const wsPage = fs.readFileSync(
    path.join(rootDir, "src/app/admin/workspace/page.tsx"),
    "utf8",
  );
  assert.doesNotMatch(
    wsPage,
    /notifyAdmins\(db,\s*\{\s*targetRoles:\s*\["super_admin",\s*"ops_admin"\]/,
    "workspace/page.tsx must never broadcast unscoped ops_admin notifications",
  );

  const projChat = fs.readFileSync(
    path.join(rootDir, "src/lib/projectChat.ts"),
    "utf8",
  );
  assert.match(projChat, /senderIsOpsAdmin\?: boolean/);
  assert.match(projChat, /ownerEmail\?: string \| null/);
  assert.doesNotMatch(
    projChat,
    /notifyAdmins\(db,\s*\{\s*targetRoles:\s*\["super_admin",\s*"ops_admin"\]/,
  );

  const accDrawer = fs.readFileSync(
    path.join(rootDir, "src/components/admin/workspace/AccountDetailDrawer.tsx"),
    "utf8",
  );
  assert.doesNotMatch(
    accDrawer,
    /notifyAdmins\(db,\s*\{\s*targetRoles:\s*\["super_admin",\s*"ops_admin"\]/,
  );

  const aiDrawer = fs.readFileSync(
    path.join(rootDir, "src/components/admin/AdminAiDrawer.tsx"),
    "utf8",
  );
  assert.doesNotMatch(
    aiDrawer,
    /notifyAdmins\(db,\s*\{\s*targetRoles:\s*\["super_admin",\s*"ops_admin"\]/,
  );

  const portalStore = fs.readFileSync(
    path.join(rootDir, "src/lib/admin/clientPortalStore.ts"),
    "utf8",
  );
  assert.doesNotMatch(
    portalStore,
    /notifyAdmins\(activeDb,\s*\{\s*targetRoles:\s*\["super_admin",\s*"ops_admin"\]/,
  );

  // Also guard submissions, workers, projects, and tasks pages against unscoped ops_admin push broadcasts
  for (const rel of [
    "src/app/admin/submissions/page.tsx",
    "src/app/admin/workers/page.tsx",
    "src/app/admin/projects/page.tsx",
    "src/app/admin/tasks/page.tsx",
  ]) {
    const src = fs.readFileSync(path.join(rootDir, rel), "utf8");
    assert.doesNotMatch(
      src,
      /notifyAdmins\(db,\s*\{\s*targetRoles:\s*\["super_admin",\s*"ops_admin"\]/,
      `${rel} must never broadcast unscoped ops_admin notifications`,
    );
  }
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("Failed:\n - " + failures.join("\n - "));
  process.exit(1);
}
