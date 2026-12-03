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
const projTypesMod = await import("../src/components/admin/projects/types.ts");
const vaultMod = await import("../src/lib/admin/projectVault.ts");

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

await test("projects & global admin collections support multi-AM co-ownership, sole-owner delete, and lock sensitive collections", () => {
  const rules = fs.readFileSync(path.join(rootDir, "firestore.rules"), "utf8");
  assert.match(rules, /function projectAmList\(d\)/);
  assert.match(rules, /function isOwnedProject\(d\)/);
  assert.match(rules, /function isSoleOwnedProject\(d\)/);
  assert.match(rules, /function preservesOtherProjectAms\(oldData, newData\)/);
  assert.match(rules, /function preservesOtherProjectAmsOnRelease\(oldData, newData\)/);
  assert.match(rules, /function isUnassignedProject\(d\)/);
  assert.match(rules, /function isOwnedWorkspaceAccount\(accountId\)/);
  assert.match(rules, /function isAmOwnedTask\(d\)/);

  // isOwnedProject checks legacy accountManagerEmail, multi-AM accountManagerEmails, AND owned accountId
  const ownedProjFn = rules.match(/function isOwnedProject\(d\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(ownedProjFn, "isOwnedProject(d) helper must exist");
  assert.match(ownedProjFn![0], /lowerStr\(d, 'accountManagerEmail'\) == authEmail\(\)/);
  assert.match(ownedProjFn![0], /authEmail\(\) in projectAmList\(d\)/);
  assert.match(ownedProjFn![0], /isOwnedWorkspaceAccount\(d\.get\('accountId', ''\)\)/);

  // isSoleOwnedProject blocks AM delete when another AM co-owns the project
  const soleFn = rules.match(/function isSoleOwnedProject\(d\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(soleFn, "isSoleOwnedProject(d) helper must exist");
  assert.match(soleFn![0], /isOwnedProject\(d\)/);
  assert.match(soleFn![0], /projectAmList\(d\)\.removeAll\(\[authEmail\(\)\]\)\.size\(\) == 0/);

  // isUnassignedProject requires zero AMs in projectAmList AND no accountId
  const unassProjFn = rules.match(/function isUnassignedProject\(d\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(unassProjFn, "isUnassignedProject(d) helper must exist");
  assert.match(unassProjFn![0], /projectAmList\(d\)\.size\(\) == 0/);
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
  assert.match(pBody, /preservesOtherProjectAms\(resource\.data, request\.resource\.data\)/);
  assert.match(pBody, /preservesOtherProjectAmsOnRelease\(resource\.data, request\.resource\.data\)/);
  assert.match(pBody, /changedOnly\(\[\s*'accountId',\s*'accountIds',\s*'accountManagerEmail',\s*'accountManagerEmails',\s*'accountManagerName',\s*'accountManagerNames',\s*'updatedAt'\s*\]\)/);
  assert.match(pBody, /isOwnedWorkspaceAccount\(request\.resource\.data\.get\('accountId', ''\)\)/);
  assert.match(pBody, /allow delete:\s*if isSuperAdmin\(\) \|\| \(isOpsAdmin\(\) && isSoleOwnedProject\(resource\.data\)\);/);

  // AM-1: tasks/{id}/messages supports virtual `project_${projectId}` group chat paths + exists() guards
  const taskMsgBlock = rules.match(/match \/tasks\/\{id\}[\s\S]*?match \/messages\/\{msgId\}\s*\{[\s\S]*?\n      \}/);
  assert.ok(taskMsgBlock, "match /tasks/{id}/messages/{msgId} rule block must exist");
  assert.match(taskMsgBlock![0], /exists\(\/databases\/\$\(database\)\/documents\/tasks\/\$\(id\)\)/);
  assert.match(taskMsgBlock![0], /id\[0:8\] == 'project_'/);
  assert.match(taskMsgBlock![0], /exists\(\/databases\/\$\(database\)\/documents\/projects\/\$\(id\[8:id\.size\(\)\]\)\)/);
  assert.match(taskMsgBlock![0], /isOwnedProject\(get\(\/databases\/\$\(database\)\/documents\/projects\/\$\(id\[8:id\.size\(\)\]\)\)\.data\)/);

  // AM-1: projects/{id}/messages guards update/delete with exists() before get()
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

await test("tasks rules enforce AM non-spoofing, owned delete (isAmOwnedTask), unchanged legacy links, and worker attribution anti-spoofing", () => {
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
  // Unchanged legacy accountId permitted on AM task update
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

  // Verify workspaceStore.ts uses additive buildProjectCoOwnershipPatch everywhere (never steals/wipes other AMs)
  const wsStore = fs.readFileSync(path.join(rootDir, "src/lib/admin/workspaceStore.ts"), "utf8");
  assert.match(wsStore, /buildProjectCoOwnershipPatch\(/);
  assert.match(wsStore, /export async function setProjectAccountManagers/);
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

  // Verify settings/workspace enforcement in firestore.rules (canAmChooseProjects + canAmUnclaimProjects + co-ownership preservation)
  assert.match(codeOnly, /function workspaceSettingsAllowsClaim\(cfg\)/);
  assert.match(codeOnly, /function workspaceSettingsAllowsUnclaim\(cfg\)/);
  assert.match(codeOnly, /function canAmChooseProjects\(\)/);
  assert.match(codeOnly, /function canAmUnclaimProjects\(\)/);
  assert.match(codeOnly, /isOpsAdmin\(\)\s*&& canAmChooseProjects\(\)\s*&& isOwnedProject\(request\.resource\.data\)\s*&& preservesOtherProjectAms\(resource\.data, request\.resource\.data\)/);
  assert.match(codeOnly, /isOpsAdmin\(\)\s*&& canAmUnclaimProjects\(\)\s*&& isOwnedProject\(resource\.data\)\s*&& !isOwnedProject\(request\.resource\.data\)\s*&& preservesOtherProjectAmsOnRelease\(resource\.data, request\.resource\.data\)/);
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
  assert.equal(withSuper[2].name, "Sherif");
  assert.equal(navMod.formatAdminDisplayName("admin@mft.com"), "Sherif");
  assert.equal(navMod.getAdminRoleMeta("super_admin").label, "Sherif · Super Admin");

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

  // ops_admin MUST remain blocked from ALL other studio-wide & HR management routes
  for (const blocked of [
    "/admin",
    "/admin/tasks",
    "/admin/client-portal",
    "/admin/submissions",
    "/admin/hr",
    "/admin/workers",
    "/admin/work-sessions",
    "/admin/exceptions",
    "/admin/reimbursements",
    "/admin/reports",
  ]) {
    assert.equal(
      navMod.isPathAllowedForRole(blocked, "ops_admin"),
      false,
      `ops_admin must be blocked from ${blocked}`,
    );
  }

  assert.equal(navMod.isPathAllowedForRole("/admin/my-requests", "ops_admin"), true);
  assert.equal(navMod.isPathAllowedForRole("/admin/my-requests", "hr_admin"), true);

  const opsItems = navMod.getNavItemsForRole("ops_admin");
  assert.deepEqual(
    opsItems.map((i) => i.href),
    ["/admin/workspace", "/admin/projects", "/admin/my-requests"],
    "ops_admin must see ONLY My Workspace, Projects, and My Requests in sidebar",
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
  assert.equal(byBareSuper.label, "Sherif");

  const byBareSherif = attrMod.resolveTaskAssigner({ createdByName: "Sherif" }, workers);
  assert.equal(byBareSherif.key, "admin@mft.com");
  assert.equal(byBareSherif.label, "Sherif");

  const byLegacySuperAdmin = attrMod.resolveTaskAssigner({ createdByName: "Super Admin" }, workers);
  assert.equal(byLegacySuperAdmin.key, "admin@mft.com");
  assert.equal(byLegacySuperAdmin.label, "Sherif");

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
  assert.equal(backfilled.assignedByName, "Sherif");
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

await test("Multi-AM co-ownership patches & computeSharedAccountsAndProjects detect same-name, shared-project, both, & standalone overlaps", () => {
  // 1. Additive co-ownership join preserves existing AM + legacy single fields synced to index 0
  const gloriaProj = {
    id: "p_shared",
    name: "Silk Meadow Reels",
    clientName: "Silk Meadow",
    accountId: "acc_gloria",
    accountManagerEmail: "gloria@mft.com",
    accountManagerName: "Gloria",
  };
  const joinedPatch = wsMod.buildProjectCoOwnershipPatch(gloriaProj, {
    addEmails: ["doaa@mft.com"],
    addAccountIds: ["acc_doaa"],
  });
  assert.deepEqual(joinedPatch.accountManagerEmails, ["gloria@mft.com", "doaa@mft.com"]);
  assert.deepEqual(joinedPatch.accountManagerNames, ["Gloria", "Doaa"]);
  assert.deepEqual(joinedPatch.accountIds, ["acc_gloria", "acc_doaa"]);
  assert.equal(joinedPatch.accountManagerEmail, "gloria@mft.com");
  assert.equal(joinedPatch.accountId, "acc_gloria");

  const sharedProj = { ...gloriaProj, ...joinedPatch };
  assert.equal(wsMod.isProjectShared(sharedProj), true);
  assert.equal(wsMod.isProjectManagedByAm(sharedProj, "doaa@mft.com"), true);
  assert.equal(wsMod.isProjectManagedByAm(sharedProj, "gloria@mft.com"), true);
  assert.equal(wsMod.isSoleProjectOwner(sharedProj, "doaa@mft.com"), false, "Shared project has NO sole AM owner");
  assert.equal(wsMod.isSoleProjectOwner(sharedProj, "gloria@mft.com"), false);

  // 2. Release removes ONLY the leaving AM + their accountId, preserving the other AM!
  const releasedPatch = wsMod.buildProjectCoOwnershipPatch(sharedProj, {
    removeEmails: ["gloria@mft.com"],
    removeAccountIds: ["acc_gloria"],
  });
  assert.deepEqual(releasedPatch.accountManagerEmails, ["doaa@mft.com"]);
  assert.deepEqual(releasedPatch.accountIds, ["acc_doaa"]);
  assert.equal(releasedPatch.accountManagerEmail, "doaa@mft.com");
  assert.equal(releasedPatch.accountId, "acc_doaa");
  assert.equal(wsMod.isSoleProjectOwner({ ...sharedProj, ...releasedPatch }, "doaa@mft.com"), true);

  // 3. computeSharedAccountsAndProjects across ALL 4 overlap scenarios + per-AM tasks breakdown
  const accounts = [
    // Scenario A: Same normalized account name ONLY (separate projects)
    { id: "a1", name: "Nile Roasters", status: "active" as const, priority: "normal" as const, ownerEmail: "doaa@mft.com", ownerName: "Doaa", linkedProjectIds: ["p_nile_1"] },
    { id: "a2", name: "  nile   roasters ", status: "active" as const, priority: "normal" as const, ownerEmail: "gloria@mft.com", ownerName: "Gloria", linkedProjectIds: ["p_nile_2"] },
    // Scenario B: Same account name AND shared project ("both")
    { id: "a3", name: "Silk Meadow", status: "active" as const, priority: "high" as const, ownerEmail: "doaa@mft.com", ownerName: "Doaa", linkedProjectIds: ["p_silk"] },
    { id: "a4", name: "Silk Meadow", status: "active" as const, priority: "high" as const, ownerEmail: "gloria@mft.com", ownerName: "Gloria", linkedProjectIds: ["p_silk"] },
    // Scenario C: Different account names linked to the same project ("shared_projects")
    { id: "a5", name: "ARC Egypt", status: "active" as const, priority: "normal" as const, ownerEmail: "doaa@mft.com", ownerName: "Doaa", linkedProjectIds: ["p_arc"] },
    { id: "a6", name: "ARC Motors", status: "active" as const, priority: "normal" as const, ownerEmail: "gloria@mft.com", ownerName: "Gloria", linkedProjectIds: ["p_arc"] },
  ];
  const projects = [
    { id: "p_nile_1", name: "Nile Web", clientName: "Nile Roasters", accountIds: ["a1"], accountManagerEmails: ["doaa@mft.com"] },
    { id: "p_nile_2", name: "Nile Social", clientName: "Nile Roasters", accountIds: ["a2"], accountManagerEmails: ["gloria@mft.com"] },
    { id: "p_silk", name: "Silk Launch", clientName: "Silk Meadow", accountIds: ["a3", "a4"], accountManagerEmails: ["doaa@mft.com", "gloria@mft.com"] },
    { id: "p_arc", name: "ARC Q4", clientName: "ARC", accountIds: ["a5", "a6"], accountManagerEmails: ["doaa@mft.com", "gloria@mft.com"] },
    // Scenario D: Standalone shared project (no workspaceAccount yet)
    { id: "p_standalone", name: "Oasis Shoot", clientName: "Oasis Co", accountManagerEmails: ["doaa@mft.com", "gloria@mft.com"] },
  ];
  const tasks = [
    { id: "t1", title: "Silk Hero", projectId: "p_silk", status: "in-progress", assignedByEmail: "doaa@mft.com" },
    { id: "t2", title: "Silk Copy", projectId: "p_silk", status: "completed", assignedByEmail: "doaa@mft.com" },
    { id: "t3", title: "Silk Reel", projectId: "p_silk", status: "assigned", assignedByEmail: "gloria@mft.com" },
    { id: "t4", title: "Oasis Prep", projectId: "p_standalone", status: "assigned", assignedByEmail: "gloria@mft.com" },
  ];

  const { workloads, sharedAccounts, sharedProjects } = wsMod.computeAmWorkloads({
    accounts,
    projects,
    tasks,
    todayYmd: "2026-11-30",
  });
  assert.equal(sharedProjects.length, 3, "Expected 3 shared projects (p_silk, p_arc, p_standalone)");
  assert.equal(sharedAccounts.length, 4, "Expected 4 shared account clusters");

  const silk = sharedAccounts.find((s) => s.displayName === "Silk Meadow")!;
  assert.ok(silk, "Silk Meadow shared cluster must exist");
  assert.equal(silk.matchReason, "both");
  assert.deepEqual(silk.ownerEmails, ["doaa@mft.com", "gloria@mft.com"]);
  assert.deepEqual(silk.sharedProjectIds, ["p_silk"]);
  assert.equal(silk.openTasksCount, 2);
  assert.equal(silk.tasksByAm["doaa@mft.com"], 2);
  assert.equal(silk.tasksByAm["gloria@mft.com"], 1);

  const nile = sharedAccounts.find((s) => s.displayName === "Nile Roasters")!;
  assert.ok(nile, "Nile Roasters same-name cluster must exist");
  assert.equal(nile.matchReason, "same_account_name");

  const arc = sharedAccounts.find((s) => s.sharedProjectIds.includes("p_arc"))!;
  assert.ok(arc, "ARC shared-project cluster must exist");
  assert.equal(arc.matchReason, "shared_projects");

  const oasis = sharedAccounts.find((s) => s.sharedProjectIds.includes("p_standalone"))!;
  assert.ok(oasis, "Standalone Oasis shared project cluster must exist");
  assert.equal(oasis.tasksByAm["gloria@mft.com"], 1);

  // Shared projects count for BOTH Doaa & Gloria in workloads
  const doaaWl = workloads.find((w) => w.profile.email === "doaa@mft.com")!;
  const gloriaWl = workloads.find((w) => w.profile.email === "gloria@mft.com")!;
  assert.equal(doaaWl.sharedProjectsCount, 3);
  assert.equal(gloriaWl.sharedProjectsCount, 3);
  assert.equal(doaaWl.linkedProjectsCount, 4);
  assert.equal(gloriaWl.linkedProjectsCount, 4);
});

await test("WS-2 & WS-3: findStaleAccountProjectLinks deduplicates SAME owner ONLY (never steals across AMs) & taskDueYmd uses Africa/Cairo", () => {
  const allAccounts = [
    {
      id: "acc_doaa_1",
      name: "Doaa Old",
      status: "active" as const,
      priority: "normal" as const,
      ownerEmail: "doaa@mft.com",
      ownerName: "Doaa",
      linkedProjectIds: ["p1", "p3"],
      createdByEmail: "doaa@mft.com",
      createdByName: "Doaa",
    },
    {
      id: "acc_doaa_2",
      name: "Doaa New",
      status: "active" as const,
      priority: "normal" as const,
      ownerEmail: "doaa@mft.com",
      ownerName: "Doaa",
      linkedProjectIds: [],
      createdByEmail: "doaa@mft.com",
      createdByName: "Doaa",
    },
    {
      id: "acc_gloria",
      name: "Gloria Account",
      status: "active" as const,
      priority: "normal" as const,
      ownerEmail: "gloria@mft.com",
      ownerName: "Gloria",
      linkedProjectIds: ["p2"],
      createdByEmail: "admin@mft.com",
      createdByName: "Super Admin",
    },
  ];

  // Cross-AM: Gloria linking p1 MUST NEVER strip p1 from Doaa's account!
  const crossAmStale = wsMod.findStaleAccountProjectLinks({
    targetAccountId: "acc_gloria",
    targetOwnerEmail: "gloria@mft.com",
    nextProjectIds: ["p1", "p2"],
    allAccounts,
  });
  assert.deepEqual(crossAmStale, [], "Cross-AM linking MUST NEVER strip another AM's account link");

  // Same-AM: Doaa moving p1 from acc_doaa_1 to acc_doaa_2 DOES deduplicate acc_doaa_1
  const sameAmStale = wsMod.findStaleAccountProjectLinks({
    targetAccountId: "acc_doaa_2",
    targetOwnerEmail: "doaa@mft.com",
    nextProjectIds: ["p1"],
    allAccounts,
  });
  assert.deepEqual(sameAmStale, [
    { accountId: "acc_doaa_1", ownerEmail: "doaa@mft.com", projectIdsToRemove: ["p1"] },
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

await test("computeProjectEditOwnershipSync preserves co-owning AM accountIds on Super Admin edits, drops unchecked AM accounts, and prevents AM divergence", () => {
  const sharedProject = {
    id: "p_shared",
    name: "Silk Meadow Reels",
    accountId: "acc_doaa",
    accountIds: ["acc_doaa", "acc_gloria"],
    accountManagerEmail: "doaa@mft.com",
    accountManagerEmails: ["doaa@mft.com", "gloria@mft.com"],
  };
  const allAccounts = [
    {
      id: "acc_doaa",
      name: "Silk Meadow",
      status: "active" as const,
      priority: "high" as const,
      ownerEmail: "doaa@mft.com",
      ownerName: "Doaa",
      linkedProjectIds: ["p_shared"],
      createdByEmail: "doaa@mft.com",
      createdByName: "Doaa",
    },
    {
      id: "acc_doaa_2",
      name: "Silk Meadow VIP",
      status: "active" as const,
      priority: "normal" as const,
      ownerEmail: "doaa@mft.com",
      ownerName: "Doaa",
      linkedProjectIds: [],
      createdByEmail: "doaa@mft.com",
      createdByName: "Doaa",
    },
    {
      id: "acc_gloria",
      name: "Silk Meadow",
      status: "active" as const,
      priority: "high" as const,
      ownerEmail: "gloria@mft.com",
      ownerName: "Gloria",
      linkedProjectIds: ["p_shared"],
      createdByEmail: "gloria@mft.com",
      createdByName: "Gloria",
    },
  ];

  // 1. Super Admin edits description without changing AMs or primary accountId -> preserves BOTH accountIds, 0 unlinks!
  const superNoop = wsMod.computeProjectEditOwnershipSync({
    existingProject: sharedProject,
    isSuperAdmin: true,
    actorEmail: "admin@mft.com",
    canChooseProjects: true,
    requestedAccountId: "acc_doaa",
    requestedAmEmails: ["doaa@mft.com", "gloria@mft.com"],
    allAccounts,
  });
  assert.deepEqual(superNoop.patch.accountIds, ["acc_doaa", "acc_gloria"]);
  assert.deepEqual(superNoop.patch.accountManagerEmails, ["doaa@mft.com", "gloria@mft.com"]);
  assert.deepEqual(superNoop.accountIdsToUnlink, [], "Editing description MUST NOT unlink Gloria's account");
  assert.deepEqual(superNoop.accountIdsToLink, []);

  // 2. Super Admin unchecks Gloria -> removes ONLY acc_gloria from patch.accountIds AND unlinks ONLY acc_gloria!
  const superRemoveGloria = wsMod.computeProjectEditOwnershipSync({
    existingProject: sharedProject,
    isSuperAdmin: true,
    actorEmail: "admin@mft.com",
    canChooseProjects: true,
    requestedAccountId: "acc_doaa",
    requestedAmEmails: ["doaa@mft.com"],
    allAccounts,
  });
  assert.deepEqual(superRemoveGloria.patch.accountIds, ["acc_doaa"]);
  assert.deepEqual(superRemoveGloria.patch.accountManagerEmails, ["doaa@mft.com"]);
  assert.deepEqual(superRemoveGloria.accountIdsToUnlink, ["acc_gloria"]);
  assert.deepEqual(superRemoveGloria.accountIdsToLink, []);

  // 3. Super Admin unchecks Doaa (after modal switches primary accountId to acc_gloria) -> drops ONLY acc_doaa!
  const superRemoveDoaa = wsMod.computeProjectEditOwnershipSync({
    existingProject: sharedProject,
    isSuperAdmin: true,
    actorEmail: "admin@mft.com",
    canChooseProjects: true,
    requestedAccountId: "acc_gloria",
    requestedAmEmails: ["gloria@mft.com"],
    allAccounts,
  });
  assert.deepEqual(superRemoveDoaa.patch.accountIds, ["acc_gloria"]);
  assert.equal(superRemoveDoaa.patch.accountId, "acc_gloria");
  assert.deepEqual(superRemoveDoaa.patch.accountManagerEmails, ["gloria@mft.com"]);
  assert.deepEqual(superRemoveDoaa.accountIdsToUnlink, ["acc_doaa"]);
  assert.deepEqual(superRemoveDoaa.accountIdsToLink, []);

  // 4. Super Admin switches primary dropdown from acc_doaa to acc_doaa_2 while keeping BOTH AMs -> swaps acc_doaa, keeps acc_gloria!
  const superSwapPrimary = wsMod.computeProjectEditOwnershipSync({
    existingProject: sharedProject,
    isSuperAdmin: true,
    actorEmail: "admin@mft.com",
    canChooseProjects: true,
    requestedAccountId: "acc_doaa_2",
    requestedAmEmails: ["doaa@mft.com", "gloria@mft.com"],
    allAccounts,
  });
  assert.deepEqual(superSwapPrimary.patch.accountIds, ["acc_gloria", "acc_doaa_2"]);
  assert.deepEqual(superSwapPrimary.accountIdsToUnlink, ["acc_doaa"]);
  assert.deepEqual(superSwapPrimary.accountIdsToLink, ["acc_doaa_2"]);

  // 5. Account Manager with canChooseProjects=false editing Gloria's project -> shouldWriteOwnership=false & 0 account link divergence!
  const gloriaOnlyProject = {
    id: "p_gloria",
    name: "Gloria Campaign",
    accountId: "acc_gloria",
    accountIds: ["acc_gloria"],
    accountManagerEmail: "gloria@mft.com",
    accountManagerEmails: ["gloria@mft.com"],
  };
  const lockedAmEdit = wsMod.computeProjectEditOwnershipSync({
    existingProject: gloriaOnlyProject,
    isSuperAdmin: false,
    actorEmail: "doaa@mft.com",
    canChooseProjects: false,
    requestedAccountId: "acc_doaa",
    allAccounts: allAccounts.filter((a) => a.ownerEmail === "doaa@mft.com"),
  });
  assert.equal(lockedAmEdit.shouldWriteOwnership, false);
  assert.deepEqual(lockedAmEdit.accountIdsToLink, [], "Locked AM must NOT write linkedProjectIds when ownership was not modified");
  assert.deepEqual(lockedAmEdit.accountIdsToUnlink, []);
});

/* ─────────────────────────── [5] UI Isolation & Multi-AM Audit ─────────────────────────── */
console.log("\n[5] UI & hook isolation + multi-AM co-ownership audit");

await test("workspace/page.tsx, projects/page.tsx, AccountModalForm & useAdminBadges preserve private accounts while showing all projects & shared AMs", () => {
  const wsPage = fs.readFileSync(
    path.join(rootDir, "src/app/admin/workspace/page.tsx"),
    "utf8",
  );
  assert.match(wsPage, /where\("ownerEmail", "==", currentEmail\)/);
  assert.doesNotMatch(wsPage, /team-accounts|All Team Accounts/);
  assert.match(wsPage, /deleteWorkspaceAccount\(acc, projects, isSuperAdmin, accounts\)/);
  assert.match(wsPage, /computeProjectEditOwnershipSync\(/);
  assert.match(wsPage, /ClaimUnassignedProjectsModal/);
  assert.match(wsPage, /WorkspaceProjectDetail/);
  assert.match(wsPage, /WorkspaceMyTasksTab/);
  assert.match(wsPage, /kpi-shared-both-ams/);
  assert.match(wsPage, /shared-accounts-projects-panel/);
  assert.match(wsPage, /setProjectAccountManagers/);
  // AM-3: `?new=1` URL trigger wired cleanly
  assert.match(wsPage, /useUrlState\("new",\s*""\)/);
  // Multi-AM: AccountModalForm receives all projects when Super Admin or canChooseProjects
  assert.match(wsPage, /projects=\{isSuperAdmin \|\| canChooseProjects \? projects : myProjects\}/);
  // AM-5: UTC-noon dates prevent -1 day timezone shift
  assert.match(wsPage, /new Date\(`\$\{formData\.startDate\}T12:00:00Z`\)/);
  assert.match(wsPage, /new Date\(`\$\{formData\.dueDate\}T12:00:00Z`\)/);

  const accModal = fs.readFileSync(
    path.join(rootDir, "src/components/admin/workspace/AccountModalForm.tsx"),
    "utf8",
  );
  assert.match(accModal, /Also with /);
  assert.doesNotMatch(accModal, /isForeignProject/, "AccountModalForm must allow both AMs to link/co-work without foreign lockout");

  const badges = fs.readFileSync(
    path.join(rootDir, "src/lib/admin/useAdminBadges.ts"),
    "utf8",
  );
  assert.match(badges, /where\("ownerEmail", "==", currentEmail\)/);
  assert.match(badges, /if \(isSuper\) \{[\s\S]*?collection\(db, "submissions"\)/);
  // AM-4: Initial-load toast race prevented by waiting for all 3 ownership snapshots
  assert.match(badges, /accountsReady && projectsReady && tasksReady/);
  // Multi-AM accountIds & accountManagerEmails included in ownedProjectIds (matches firestore.rules isOwnedProject)
  assert.match(badges, /p\.ownerEmails\.includes\(currentEmail\)/);
  assert.match(badges, /p\.accountIds\.some\(\(aid\) => ownedAccountIds\.has\(aid\)\)/);

  // /admin/projects shows ALL studio projects for both AMs while keeping workspaceAccounts strictly private
  const projPage = fs.readFileSync(
    path.join(rootDir, "src/app/admin/projects/page.tsx"),
    "utf8",
  );
  assert.match(projPage, /where\("ownerEmail", "==", currentAdminInfo\.email\)/);
  assert.match(projPage, /if \(!authResolved\)/);
  assert.match(projPage, /allProjects=\{projects\}/);
  assert.match(projPage, /projects=\{projects\}/);
  assert.match(projPage, /computeProjectEditOwnershipSync\(/);
  assert.match(projPage, /isSoleProjectOwner\(/);
  assert.match(projPage, /claimProjectsForAm\(/);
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

/* ─────────────────────────── [6] Round-13 Crash-Safety & Task Assigner Notifications ─────────────────────────── */
console.log("\n[6] Round-13: Workspace Project Crash-Safety & Task Assigner Notifications");

await test("crash-safety: getWorkerSortKey & getWorkerDisplayName never throw on missing/null/malformed worker names", () => {
  const dirtyWorkers = [
    { id: "w1", firstName: undefined, lastName: undefined, email: "zeta@mft.com" },
    { id: "w2", firstName: null, lastName: "Ali", email: null },
    { id: "w3", firstName: "Ahmed", lastName: "Hassan", email: "ahmed@mft.com" },
    { id: "w4", firstName: 12345, lastName: {}, email: undefined },
    { id: "w5" },
  ] as unknown as Array<{ id: string; firstName?: string | null; lastName?: string | null; email?: string | null }>;

  const sorted = [...dirtyWorkers].sort((a, b) =>
    projTypesMod.getWorkerSortKey(a).localeCompare(projTypesMod.getWorkerSortKey(b)),
  );
  assert.equal(sorted.length, 5);
  assert.equal(projTypesMod.getWorkerDisplayName(dirtyWorkers[2]), "Ahmed Hassan");
  assert.equal(projTypesMod.getWorkerDisplayName(dirtyWorkers[0]), "zeta@mft.com");
  assert.equal(projTypesMod.getWorkerDisplayName(dirtyWorkers[1]), "Ali");
  assert.equal(projTypesMod.getWorkerDisplayName(dirtyWorkers[4]), "w5");
  assert.equal(projTypesMod.getWorkerDisplayName(null, "Fallback"), "Fallback");
});

await test("crash-safety: parseDate handles Firestore Timestamps, serialized {seconds}, epoch ms, and never returns Invalid Date", () => {
  const fromToDate = projTypesMod.parseDate({ toDate: () => new Date("2026-05-01T10:00:00Z") });
  assert.ok(fromToDate instanceof Date && !Number.isNaN(fromToDate.getTime()));

  const fromSeconds = projTypesMod.parseDate({ seconds: 1767225600, nanoseconds: 0 });
  assert.ok(fromSeconds instanceof Date && fromSeconds.getUTCFullYear() === 2026);

  const fromUnderscoreSeconds = projTypesMod.parseDate({ _seconds: 1767225600, _nanoseconds: 500_000_000 });
  assert.ok(fromUnderscoreSeconds instanceof Date && fromUnderscoreSeconds.getUTCFullYear() === 2026);

  const fromThrowingToDate = projTypesMod.parseDate({
    toDate: () => {
      throw new Error("corrupt timestamp");
    },
  });
  assert.equal(fromThrowingToDate, null);

  assert.equal(projTypesMod.parseDate("not-a-valid-date"), null);
  assert.equal(projTypesMod.parseDate(new Date("invalid")), null);
  assert.equal(projTypesMod.parseDate(Number.NaN), null);
  assert.equal(projTypesMod.parseDate(null), null);
  assert.equal(projTypesMod.parseDate(undefined), null);
});

await test("crash-safety: sanitizeSubtasks, getProjectAmProfiles, and resolveTaskAssigner tolerate corrupted/non-string Firestore values", () => {
  const cleanSubs = projTypesMod.sanitizeSubtasks([
    null,
    undefined,
    { id: 42, title: "Valid Step", completed: true },
    { title: "   " },
  ] as unknown as Parameters<typeof projTypesMod.sanitizeSubtasks>[0]);
  assert.equal(cleanSubs.length, 1);
  assert.equal(cleanSubs[0].title, "Valid Step");
  assert.equal(cleanSubs[0].completed, true);

  const profiles = wsMod.getProjectAmProfiles({
    id: "p-corrupt",
    name: null as unknown as string,
    accountManagerEmail: 999 as unknown as string,
    accountManagerEmails: [null, 42, "doaa@mft.com"] as unknown as string[],
    accountId: {} as unknown as string,
    accountIds: [null, undefined] as unknown as string[],
  });
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0].name, "Doaa");

  const resolved = attrMod.resolveTaskAssigner({
    assignedByName: 123 as unknown as string,
    assignedByEmail: {} as unknown as string,
    createdByEmail: "gloria@mft.com",
  });
  assert.equal(resolved.label, "Gloria");
  assert.equal(resolved.isLegacy, false);
});

await test("crash-safety: /admin/error.tsx boundary exists and zero unguarded firstName.localeCompare remain in workspace views", () => {
  const errBoundaryPath = path.join(rootDir, "src/app/admin/error.tsx");
  assert.ok(fs.existsSync(errBoundaryPath), "src/app/admin/error.tsx must exist");
  const errSrc = fs.readFileSync(errBoundaryPath, "utf8");
  assert.match(errSrc, /"use client"/);
  assert.match(errSrc, /reset\(\)/);
  assert.match(errSrc, /\/admin\/workspace/);

  for (const rel of [
    "src/components/admin/workspace/WorkspaceProjectDetail.tsx",
    "src/components/admin/workspace/WorkspaceMyTasksTab.tsx",
    "src/components/admin/workspace/AccountDetailDrawer.tsx",
    "src/components/admin/workspace/TaskAttributionLedger.tsx",
  ]) {
    const src = fs.readFileSync(path.join(rootDir, rel), "utf8");
    assert.doesNotMatch(
      src,
      /a\.firstName\.localeCompare\(/,
      `${rel} must never call unguarded a.firstName.localeCompare(...)`,
    );
  }
});

await test("formatTaskAssignAlertCopy always includes actorName in alertTitle, alertMessage, pushTitle, and pushBody across all actions", () => {
  const actors = ["Doaa", "Gloria", "Super Admin"];
  const actions: Array<"assigned" | "reassigned" | "updated" | "status" | "approved" | "rejected"> = [
    "assigned",
    "reassigned",
    "updated",
    "status",
    "approved",
    "rejected",
  ];

  for (const actorName of actors) {
    for (const action of actions) {
      const standard = attrMod.formatTaskAssignAlertCopy({
        actorName,
        taskTitle: "Design Eid Reel",
        projectName: "Lumina Campaign",
        action,
      });
      for (const field of [standard.alertTitle, standard.alertMessage, standard.pushTitle, standard.pushBody]) {
        assert.ok(
          field.includes(actorName),
          `Expected "${field}" to include "${actorName}" for action="${action}"`,
        );
      }

      const withCustom = attrMod.formatTaskAssignAlertCopy({
        actorName,
        taskTitle: "Design Eid Reel",
        projectName: "Lumina Campaign",
        customMessage: "Urgent before 5 PM",
        action,
      });
      for (const field of [withCustom.alertTitle, withCustom.alertMessage, withCustom.pushTitle, withCustom.pushBody]) {
        assert.ok(
          field.includes(actorName),
          `Expected custom-message "${field}" to still include "${actorName}" for action="${action}"`,
        );
      }
      assert.ok(withCustom.alertMessage.includes("Urgent before 5 PM"));
      assert.ok(withCustom.pushBody.includes("Urgent before 5 PM"));
    }
  }
});

await test("firestore.rules allows worker alerts creation for task_assigned alongside schedule while blocking penalty spoofing", () => {
  const rules = fs.readFileSync(path.join(rootDir, "firestore.rules"), "utf8");
  const alertsBlock = rules.match(/match \/alerts\/\{id\}\s*\{[\s\S]*?\n    \}/);
  assert.ok(alertsBlock, "match /alerts/{id} rule block must exist");
  const body = alertsBlock![0];
  assert.match(body, /request\.resource\.data\.get\('type', ''\) in \['schedule', 'task_assigned'\]/);
  assert.match(body, /request\.resource\.data\.get\('hasPenalty', false\) == false/);
  assert.match(body, /!\('penaltyApplied' in request\.resource\.data\)/);
});

await test("all 6 admin task write sites + admin notification stack propagate & render assigning Account Manager", () => {
  const writeSites = [
    "src/app/admin/workspace/page.tsx",
    "src/app/admin/projects/page.tsx",
    "src/app/admin/tasks/page.tsx",
    "src/app/admin/workers/page.tsx",
    "src/components/admin/workspace/AccountDetailDrawer.tsx",
    "src/components/admin/AdminAiDrawer.tsx",
  ];
  for (const rel of writeSites) {
    const src = fs.readFileSync(path.join(rootDir, rel), "utf8");
    assert.match(src, /formatTaskAssignAlertCopy\(/, `${rel} must use formatTaskAssignAlertCopy`);
    assert.match(src, /type:\s*(?:"task_assigned"|assigneesChanged \? "task_assigned")/, `${rel} must write type: "task_assigned" alerts`);
    assert.match(src, /assignedByName:/, `${rel} must stamp assignedByName on alerts & adminNotifications`);
    assert.match(src, /assignedByEmail:/, `${rel} must stamp assignedByEmail on alerts & adminNotifications`);
    assert.match(src, /assignedByRole:/, `${rel} must stamp assignedByRole on worker alerts`);
  }

  const adminNotif = fs.readFileSync(path.join(rootDir, "src/lib/adminNotifications.ts"), "utf8");
  assert.match(adminNotif, /assignedByName\?: string \| null/);
  assert.match(adminNotif, /assignedByEmail\?: string \| null/);

  const notifCenter = fs.readFileSync(path.join(rootDir, "src/components/admin/NotificationCenter.tsx"), "utf8");
  assert.match(notifCenter, /Assigned by \{assignerLabel\}/);
  assert.match(notifCenter, /Assigned by \{t\.assignedByName\}/);

  const badgesHook = fs.readFileSync(path.join(rootDir, "src/lib/admin/useAdminBadges.ts"), "utf8");
  assert.match(badgesHook, /formatAdminNotificationBodyWithAssigner/);
  assert.match(badgesHook, /Assigned by \$\{assigner\}/);
});

/* ─────────────────────────── [7] Round-15 5-Stage Sherif Workflow & Completion Lock ─────────────────────────── */
console.log("\n[7] Round-15: 5-Stage Sherif Workflow, Brief & Strategy, Submissions, Edits by Sherif & Completion Lock");

await test("sanitizeHttpUrl strictly permits http/https and blocks javascript/data/vbscript/file XSS URLs", () => {
  assert.equal(projTypesMod.sanitizeHttpUrl("https://figma.com/file/abc"), "https://figma.com/file/abc");
  assert.equal(projTypesMod.sanitizeHttpUrl("http://localhost:3000/preview"), "http://localhost:3000/preview");
  assert.equal(projTypesMod.sanitizeHttpUrl("  https://drive.google.com/doc  "), "https://drive.google.com/doc");
  assert.equal(projTypesMod.sanitizeHttpUrl("javascript:alert(1)"), undefined);
  assert.equal(projTypesMod.sanitizeHttpUrl("JAVASCRIPT:alert(document.cookie)"), undefined);
  assert.equal(projTypesMod.sanitizeHttpUrl("data:text/html,<script>alert(1)</script>"), undefined);
  assert.equal(projTypesMod.sanitizeHttpUrl("vbscript:msgbox(1)"), undefined);
  assert.equal(projTypesMod.sanitizeHttpUrl("file:///etc/passwd"), undefined);
  assert.equal(projTypesMod.sanitizeHttpUrl("/relative/path"), undefined);
  assert.equal(projTypesMod.sanitizeHttpUrl(""), undefined);
  assert.equal(projTypesMod.sanitizeHttpUrl(null), undefined);
});

await test("Brief & Strategy (legacy subtasks fallback), Task Submissions, & File-Specific Edits by Sherif helpers", () => {
  // Legacy fallback when briefItems is missing
  const legacyBrief = projTypesMod.getTaskBriefItems({
    subtasks: [
      { id: "s1", title: "Brand Guidelines", completed: false },
      { id: "s2", title: "Color Palette", completed: true },
    ],
  });
  assert.equal(legacyBrief.length, 2);
  assert.equal(legacyBrief[0].title, "Brand Guidelines");
  assert.equal(legacyBrief[1].title, "Color Palette");

  // Explicit briefItems takes precedence & sanitizes XSS links
  const explicitBrief = projTypesMod.getTaskBriefItems({
    briefItems: [
      { id: "b1", title: "Campaign Brief", link: "https://notion.so/brief", description: "Target Q2 KPIs" },
      { id: "b2", title: "Unsafe Link", link: "javascript:alert(1)", description: "Should strip link" },
    ],
    subtasks: [{ id: "s1", title: "Ignored Legacy", completed: false }],
  });
  assert.equal(explicitBrief.length, 2);
  assert.equal(explicitBrief[0].link, "https://notion.so/brief");
  assert.equal(explicitBrief[1].link, undefined);

  // Submissions sanitize links & normalize ISO timestamps
  const subs = projTypesMod.sanitizeSubmissions([
    {
      id: "sub_1",
      title: "Hero Reel v1.mp4",
      link: "https://drive.google.com/file/1",
      description: "9:16 final export",
      submittedByName: "Ahmed Ali",
      submittedAt: "2026-11-25T10:00:00.000Z",
    },
    {
      id: "sub_2",
      title: "XSS Reel",
      link: "javascript:void(0)",
    },
  ]);
  assert.equal(subs.length, 2);
  assert.equal(subs[0].link, "https://drive.google.com/file/1");
  assert.equal(subs[1].link, undefined);

  // Edits by Sherif helpers
  const edits = projTypesMod.sanitizeTaskEdits([
    {
      id: "e1",
      submissionId: "sub_1",
      fileName: "Hero Reel v1.mp4",
      fileLink: "https://drive.google.com/file/1",
      notes: "Fix logo timing at 0:04",
      byName: "Sherif",
      byEmail: "admin@mft.com",
      byRole: "super_admin",
      createdAt: "2026-11-25T12:00:00.000Z",
      resolved: false,
    },
    {
      id: "e2",
      submissionId: "sub_1",
      fileName: "Hero Reel v1.mp4",
      notes: "Already done tweak",
      byName: "Sherif",
      byRole: "super_admin",
      createdAt: "2026-11-25T11:00:00.000Z",
      resolved: true,
    },
    {
      id: "e3",
      fileName: "Copy Doc",
      notes: "AM note",
      byName: "Doaa",
      byRole: "ops_admin",
      createdAt: "2026-11-25T11:30:00.000Z",
      resolved: false,
    },
  ]);
  assert.equal(edits.length, 3);
  assert.equal(projTypesMod.isSherifEdit(edits[0]), true);
  assert.equal(projTypesMod.isSherifEdit(edits[2]), false);
  assert.equal(projTypesMod.getUnresolvedSherifEdits({ edits }).length, 1);
  assert.equal(projTypesMod.getUnresolvedSherifEdits({ edits })[0].id, "e1");
  assert.equal(projTypesMod.getTaskEditsForSubmission({ edits }, subs[0]).length, 2);
  assert.equal(projTypesMod.hasPendingSherifEdits({ status: "edit", edits }), true);
  assert.equal(projTypesMod.hasPendingSherifEdits({ status: "edit", returnedBySherif: true, edits: [] }), true);
  assert.equal(projTypesMod.hasPendingSherifEdits({ status: "completed", returnedBySherif: true, edits }), false);
});

await test("5-Stage Task Pipeline & Sherif-Only Completion Lock helpers (types.ts + firestore.rules + taskWorkflow.ts)", () => {
  assert.deepEqual(projTypesMod.TASK_STAGE_ORDER, [
    "assigned",
    "in-progress",
    "edit",
    "pending-approval",
    "completed",
  ]);
  assert.equal(projTypesMod.STATUS_CONFIG.edit.label, "AM EDIT");
  assert.equal(projTypesMod.STATUS_CONFIG["pending-approval"].label, "REVIEW BY SHERIF");

  // Role completion lock
  assert.equal(projTypesMod.canRoleMarkTaskCompleted("super_admin"), true);
  assert.equal(projTypesMod.canRoleMarkTaskCompleted("ops_admin"), false);
  assert.equal(projTypesMod.canRoleMarkTaskCompleted("hr_admin"), false);
  assert.equal(projTypesMod.canRoleMarkTaskCompleted(null), false);

  assert.deepEqual(projTypesMod.getAllowedTaskStatusesForRole("super_admin"), [
    "assigned",
    "in-progress",
    "edit",
    "pending-approval",
    "completed",
  ]);
  assert.deepEqual(projTypesMod.getAllowedTaskStatusesForRole("ops_admin"), [
    "assigned",
    "in-progress",
    "edit",
    "pending-approval",
  ]);

  // firestore.rules strictly locks status == 'completed' to isSuperAdmin()
  const rules = fs.readFileSync(path.join(rootDir, "firestore.rules"), "utf8");
  const tasksBlock = rules.match(/match \/tasks\/\{id\}\s*\{[\s\S]*?match \/messages\/\{msgId\}/);
  assert.ok(tasksBlock, "match /tasks/{id} block must exist");
  const body = tasksBlock![0];
  assert.match(
    body,
    /function validWorkerTaskStatus\(\)\s*\{[\s\S]*?in \['assigned', 'in-progress', 'edit', 'pending-approval'\]/,
    "validWorkerTaskStatus() must allow edit & pending-approval and forbid completed",
  );
  const opsStatusLocks = body.match(/request\.resource\.data\.get\('status', '(?:assigned|)'\) in \['assigned', 'in-progress', 'edit', 'pending-approval'\]/g) ?? [];
  assert.ok(opsStatusLocks.length >= 2, "Both ops_admin create & update rules MUST restrict status away from 'completed'");

  const changedOnlyMatch = body.match(/changedOnly\(\[[\s\S]*?\]\)/);
  assert.ok(changedOnlyMatch, "worker changedOnly list must exist");
  for (const allowedField of ["'briefItems'", "'submissions'", "'edits'", "'finishedAt'", "'finishedByName'", "'finishedByUid'", "'submittedForEditAt'"]) {
    assert.ok(changedOnlyMatch![0].includes(allowedField), `Worker changedOnly MUST include ${allowedField}`);
  }
  for (const sherifOnlyField of ["'approvedAt'", "'approvedBy'", "'returnedBySherif'", "'sherifReviewedAt'", "'sherifReviewedBy'", "'sentToSherifReviewAt'", "'lastSherifReminderAt'"]) {
    assert.equal(changedOnlyMatch![0].includes(sherifOnlyField), false, `Worker changedOnly MUST NEVER include Sherif-only field ${sherifOnlyField}`);
  }

  // formatTaskAssignAlertCopy supports all 3 new workflow actions
  for (const action of ["submitted_to_edit", "sent_to_sherif", "edits_by_sherif"] as const) {
    const copy = attrMod.formatTaskAssignAlertCopy({
      actorName: "Sherif",
      taskTitle: "Launch Reel",
      projectName: "Nile Co",
      action,
    });
    assert.ok(copy.alertTitle.includes("Sherif") && copy.pushBody.includes("Sherif"), `Action ${action} must include actorName`);
  }

  // Static wiring audit for taskWorkflow.ts, Checkpoint Card, URL sync race fix, & Hub deep-link
  const wfSrc = fs.readFileSync(path.join(rootDir, "src/lib/admin/taskWorkflow.ts"), "utf8");
  assert.match(wfSrc, /if \(callerRole !== "super_admin"\)/, "approveTaskBySherif MUST guard callerRole === super_admin");
  assert.match(wfSrc, /returnedBySherif:\s*(?:true|isSherif)/);
  assert.match(wfSrc, /sentToSherifReviewAt:\s*serverTimestamp\(\)/);

  const cardSrc = fs.readFileSync(path.join(rootDir, "src/components/admin/TaskCheckpointNotificationCard.tsx"), "utf8");
  assert.match(cardSrc, /TaskCheckpointStepper/);
  assert.match(cardSrc, /Edits by Sherif/);

  const urlStateSrc = fs.readFileSync(path.join(rootDir, "src/lib/admin/useUrlState.ts"), "utf8");
  assert.match(urlStateSrc, /export function dispatchUrlSync/);
  assert.match(urlStateSrc, /detail\?\.search/);

  const layoutSrc = fs.readFileSync(path.join(rootDir, "src/app/admin/layout.tsx"), "utf8");
  assert.match(layoutSrc, /dispatchUrlSync\(target\.search\)/);
  assert.match(layoutSrc, /Tasks in AM Edit/);
  assert.match(layoutSrc, /Review by Sherif waiting/);

  const projPageSrc = fs.readFileSync(path.join(rootDir, "src/app/admin/projects/page.tsx"), "utf8");
  assert.match(projPageSrc, /Direct \?task=<id> Deep-Link Drawer/);
  assert.ok(
    (projPageSrc.match(/callerRole=\{currentAdminInfo\.isSuperAdmin \? "super_admin" : "ops_admin"\}/g) ?? []).length >= 7,
    "projects/page.tsx MUST pass callerRole to List, Board, Overview, DetailDrawer (detail + hub), and both TaskModalForms",
  );
  const wsDetailSrc = fs.readFileSync(
    path.join(rootDir, "src/components/admin/workspace/WorkspaceProjectDetail.tsx"),
    "utf8",
  );
  assert.match(wsDetailSrc, /callerRole\s*=\s*"ops_admin"/);
  assert.ok((wsDetailSrc.match(/callerRole=\{callerRole\}/g) ?? []).length >= 2);
});

/* ─────────────────────────── [8] Round-16 Project Client Data Vault ─────────────────────────── */
console.log("\n[8] Round-16: Project Client Data Vault (Smart Search, Platforms, Audit Trail & Firestore Rules)");

await test("detectVaultPlatformFromUrl, formatVaultMonthLabel, & resolveVaultCategory detect all platforms & months cleanly", () => {
  assert.equal(vaultMod.detectVaultPlatformFromUrl("https://www.canva.com/design/DAG123/edit"), "canva");
  assert.equal(vaultMod.detectVaultPlatformFromUrl("https://drive.google.com/drive/folders/abc"), "drive");
  assert.equal(vaultMod.detectVaultPlatformFromUrl("https://docs.google.com/document/d/123"), "drive");
  assert.equal(vaultMod.detectVaultPlatformFromUrl("https://sheets.google.com/spreadsheets/d/123"), "drive");
  assert.equal(vaultMod.detectVaultPlatformFromUrl("https://slides.google.com/presentation/d/123"), "drive");
  assert.equal(vaultMod.detectVaultPlatformFromUrl("https://www.figma.com/file/xyz/Moodboard"), "figma");
  assert.equal(vaultMod.detectVaultPlatformFromUrl("https://mft.notion.site/Strategy-Deck"), "notion");
  assert.equal(vaultMod.detectVaultPlatformFromUrl("https://www.loom.com/share/abc123"), "loom");
  assert.equal(vaultMod.detectVaultPlatformFromUrl("https://www.instagram.com/silkmeadow/"), "social");
  assert.equal(vaultMod.detectVaultPlatformFromUrl("https://www.tiktok.com/@silkmeadow"), "social");
  assert.equal(vaultMod.detectVaultPlatformFromUrl("https://dropbox.com/sh/abc"), "other");
  assert.equal(vaultMod.detectVaultPlatformFromUrl("javascript:alert(1)"), "other");

  assert.equal(vaultMod.formatVaultMonthLabel("2026-11"), "Nov 2026");
  assert.equal(vaultMod.formatVaultMonthLabel("2026-01"), "Jan 2026");
  assert.equal(vaultMod.formatVaultMonthLabel("2026-12"), "Dec 2026");
  assert.equal(vaultMod.formatVaultMonthLabel("evergreen"), "Evergreen");
  assert.equal(vaultMod.formatVaultMonthLabel(""), "Evergreen");

  assert.deepEqual(vaultMod.resolveVaultCategory("mood-boards"), {
    category: "mood-boards",
    categoryLabel: "Mood Boards",
  });
  assert.deepEqual(vaultMod.resolveVaultCategory("Photoshoot Briefs", "Photoshoot Briefs"), {
    category: "photoshoot-briefs",
    categoryLabel: "Photoshoot Briefs",
  });
});

await test("smartSearchVaultItems handles exact, Arabic synonyms, typo tolerance ('stratgey silk medow nov', 'canva moad boadrs'), & filters", () => {
  const sampleItems: Array<import("../src/lib/admin/projectVault.ts").ProjectVaultItem> = [
    {
      id: "v1",
      projectId: "p_silk",
      projectName: "Silk Meadow",
      clientName: "Silk Meadow Skincare",
      platform: "canva",
      category: "strategy",
      categoryLabel: "Strategy",
      monthKey: "2026-11",
      monthLabel: "Nov 2026",
      title: "Strategy Silk Meadow Nov",
      url: "https://www.canva.com/design/silk-nov/edit",
      description: "Monthly social & campaign strategy deck",
      tags: ["campaign", "q4"],
      createdByUid: "u_doaa",
      createdByEmail: "doaa@mft.com",
      createdByName: "Doaa",
      createdByRole: "ops_admin",
      updatedByUid: "u_doaa",
      updatedByEmail: "doaa@mft.com",
      updatedByName: "Doaa",
      updatedByRole: "ops_admin",
    },
    {
      id: "v2",
      projectId: "p_silk",
      projectName: "Silk Meadow",
      clientName: "Silk Meadow Skincare",
      platform: "canva",
      category: "mood-boards",
      categoryLabel: "Mood Boards",
      monthKey: "2026-11",
      monthLabel: "Nov 2026",
      title: "Winter Glow Mood Boards",
      url: "https://www.canva.com/design/silk-mood/edit",
      description: "Visual tone and art direction references",
      tags: ["visual", "winter"],
      createdByUid: "u_worker",
      createdByEmail: "ahmed@mft.com",
      createdByName: "Ahmed Ali",
      createdByRole: "worker",
      updatedByUid: "u_worker",
      updatedByEmail: "ahmed@mft.com",
      updatedByName: "Ahmed Ali",
      updatedByRole: "worker",
    },
    {
      id: "v3",
      projectId: "p_67",
      projectName: "67 Studio",
      clientName: "67 Studio",
      platform: "drive",
      category: "calendar",
      categoryLabel: "Calendar",
      monthKey: "2026-11",
      monthLabel: "Nov 2026",
      title: "Content Calendar Nov 2026",
      url: "https://sheets.google.com/spreadsheets/d/67-cal",
      description: "Approved posting schedule",
      tags: ["reels", "posts"],
      createdByUid: "u_gloria",
      createdByEmail: "gloria@mft.com",
      createdByName: "Gloria",
      createdByRole: "ops_admin",
      updatedByUid: "u_gloria",
      updatedByEmail: "gloria@mft.com",
      updatedByName: "Gloria",
      updatedByRole: "ops_admin",
    },
    {
      id: "v4",
      projectId: "p_arc",
      projectName: "ARC Motors",
      clientName: "ARC",
      platform: "drive",
      category: "references",
      categoryLabel: "References",
      monthKey: "evergreen",
      monthLabel: "Evergreen",
      title: "Brand Shoot References Folder",
      url: "https://drive.google.com/drive/folders/arc-ref",
      description: "Always-on brand visual references",
      tags: ["brand", "guidelines"],
      createdByUid: "u_sherif",
      createdByEmail: "admin@mft.com",
      createdByName: "Sherif",
      createdByRole: "super_admin",
      updatedByUid: "u_sherif",
      updatedByEmail: "admin@mft.com",
      updatedByName: "Sherif",
      updatedByRole: "super_admin",
    },
  ];

  // Typo-tolerant multi-token query -> Strategy Silk Meadow Nov MUST rank #1!
  const typoStrategy = vaultMod.smartSearchVaultItems(sampleItems, "stratgey silk medow nov");
  assert.ok(typoStrategy.length >= 1, "Expected typo query to find Strategy Silk Meadow Nov");
  assert.equal(typoStrategy[0].item.id, "v1", `Expected v1 #1, got ${typoStrategy[0].item.id}`);

  // Typo-tolerant transposed query -> Canva Mood Boards MUST rank #1!
  const typoMood = vaultMod.smartSearchVaultItems(sampleItems, "canva moad boadrs");
  assert.ok(typoMood.length >= 1, "Expected typo query to find Mood Boards");
  assert.equal(typoMood[0].item.id, "v2", `Expected v2 #1, got ${typoMood[0].item.id}`);

  // Arabic synonym queries
  const arCalendar = vaultMod.smartSearchVaultItems(sampleItems, "كالندر نوفمبر");
  assert.ok(arCalendar.length >= 1);
  assert.equal(arCalendar[0].item.id, "v3", "Arabic 'كالندر نوفمبر' must rank Nov Calendar #1");

  const arStrategy = vaultMod.smartSearchVaultItems(sampleItems, "استراتيجي كانفا");
  assert.ok(arStrategy.length >= 1);
  assert.equal(arStrategy[0].item.id, "v1", "Arabic 'استراتيجي كانفا' must rank Canva Strategy #1");

  const driveRef = vaultMod.smartSearchVaultItems(sampleItems, "drive ref");
  assert.ok(driveRef.length >= 1);
  assert.equal(driveRef[0].item.id, "v4", "'drive ref' must rank Drive References #1");

  // Platform / Category / Month / Project filters
  const driveOnly = vaultMod.smartSearchVaultItems(sampleItems, "", { platform: "drive" });
  assert.deepEqual(driveOnly.map((r) => r.item.id).sort(), ["v3", "v4"]);

  const evergreenOnly = vaultMod.smartSearchVaultItems(sampleItems, "", { monthKey: "evergreen" });
  assert.deepEqual(evergreenOnly.map((r) => r.item.id), ["v4"]);

  const silkMoodOnly = vaultMod.smartSearchVaultItems(sampleItems, "", {
    projectId: "p_silk",
    category: "mood-boards",
  });
  assert.deepEqual(silkMoodOnly.map((r) => r.item.id), ["v2"]);
});

await test("buildVaultEditSummary diff tracking, 15-entry editHistory cap, & javascript: URL rejection", async () => {
  const existing = {
    title: "Strategy Silk Meadow Oct",
    url: "https://www.canva.com/design/old",
    platform: "canva" as const,
    platformLabel: null,
    category: "references",
    categoryLabel: "References",
    monthKey: "2026-10",
    monthLabel: "Oct 2026",
    description: "Old notes",
    tags: ["v1"],
  };
  const summary = vaultMod.buildVaultEditSummary(existing, {
    url: "https://www.canva.com/design/new",
    category: "strategy",
    categoryLabel: "Strategy",
    monthKey: "2026-11",
    monthLabel: "Nov 2026",
  });
  assert.match(summary, /link/);
  assert.match(summary, /category \(References → Strategy\)/);
  assert.match(summary, /month \(Oct 2026 → Nov 2026\)/);

  // 15-entry editHistory cap
  let history: import("../src/lib/admin/projectVault.ts").VaultEditHistoryEntry[] = [];
  for (let i = 1; i <= 18; i++) {
    history = vaultMod.appendVaultEditHistory(history, {
      action: i === 1 ? "created" : "edited",
      byUid: `u${i}`,
      byEmail: `u${i}@mft.com`,
      byName: `User ${i}`,
      byRole: "worker",
      at: `2026-11-${String(i).padStart(2, "0")}T10:00:00.000Z`,
      summary: `Edit #${i}`,
    });
  }
  assert.equal(history.length, 15, "editHistory MUST be capped strictly to 15 entries");
  assert.equal(history[0].summary, "Edit #4", "Oldest entries 1..3 must be dropped");
  assert.equal(history[14].summary, "Edit #18");

  // createProjectVaultItem rejects javascript: XSS URLs before touching Firestore
  await assert.rejects(
    () =>
      vaultMod.createProjectVaultItem(
        {} as unknown as Parameters<typeof vaultMod.createProjectVaultItem>[0],
        {
          projectId: "p1",
          projectName: "Silk Meadow",
          platform: "canva",
          category: "strategy",
          monthKey: "2026-11",
          title: "Bad XSS Link",
          url: "javascript:alert(1)",
        },
        { uid: "u1", email: "doaa@mft.com", name: "Doaa", role: "ops_admin" },
      ),
    /http:\/\/ or https:\/\//i,
  );
});

await test("firestore.rules enforces vaultItems collection-group read, isVaultWriter(), https-only URLs & anti-spoofing, and UI mounts vault cleanly", () => {
  const rules = fs.readFileSync(path.join(rootDir, "firestore.rules"), "utf8");
  assert.match(
    rules,
    /match \/\{path=\*\*\}\/vaultItems\/\{itemId\}\s*\{\s*allow read:\s*if isSignedIn\(\);\s*\}/,
    "Collection-group read rule for vaultItems must exist",
  );
  const nestedVault = rules.match(/match \/vaultItems\/\{itemId\}\s*\{[\s\S]*?\n      \}/);
  assert.ok(nestedVault, "Nested projects/{id}/vaultItems/{itemId} rule must exist");
  const body = nestedVault![0];
  assert.match(body, /function isVaultWriter\(\)/);
  assert.match(body, /request\.resource\.data\.get\('url', ''\)\.matches\('\^https\?:\/\/\.\*'\)/);
  assert.match(body, /request\.resource\.data\.get\('projectId', ''\) == id/);
  assert.match(body, /request\.resource\.data\.get\('createdByUid', ''\) == request\.auth\.uid/);
  assert.match(body, /lowerStr\(request\.resource\.data, 'createdByEmail'\) == authEmail\(\)/);
  assert.match(body, /request\.resource\.data\.get\('updatedByUid', ''\) == request\.auth\.uid/);
  assert.match(body, /lowerStr\(request\.resource\.data, 'updatedByEmail'\) == authEmail\(\)/);
  assert.match(body, /request\.resource\.data\.get\('createdByUid', ''\) == resource\.data\.get\('createdByUid', ''\)/);
  assert.match(body, /allow delete:\s*if isSuperAdmin\(\)/);

  // Verify zero serverTimestamp() inside editHistory array in projectVault.ts
  const vaultSrc = fs.readFileSync(path.join(rootDir, "src/lib/admin/projectVault.ts"), "utf8");
  assert.match(vaultSrc, /editHistory:\s*initialHistory/);
  assert.match(vaultSrc, /editHistory:\s*nextHistory/);
  assert.doesNotMatch(vaultSrc, /at:\s*serverTimestamp\(\)/, "NEVER put serverTimestamp() inside editHistory array");

  // UI mount checks
  assert.match(fs.readFileSync(path.join(rootDir, "src/components/admin/projects/ProjectHeaderBar.tsx"), "utf8"), /id:\s*"vault"/);
  assert.match(fs.readFileSync(path.join(rootDir, "src/components/admin/projects/ProjectsHubView.tsx"), "utf8"), /Smart Vault Search/);
  assert.match(fs.readFileSync(path.join(rootDir, "src/components/admin/projects/GlobalVaultSearchModal.tsx"), "utf8"), /collectionGroup\(db,\s*"vaultItems"\)/);
  assert.match(fs.readFileSync(path.join(rootDir, "src/components/admin/projects/ProjectClientVaultView.tsx"), "utf8"), /Recent Vault Activity \(Sherif Audit\)/);
  assert.match(fs.readFileSync(path.join(rootDir, "src/components/admin/workspace/WorkspaceProjectDetail.tsx"), "utf8"), /ProjectClientVaultView/);
  assert.match(fs.readFileSync(path.join(rootDir, "src/app/admin/projects/page.tsx"), "utf8"), /ProjectClientVaultView/);
  assert.match(fs.readFileSync(path.join(rootDir, "src/app/admin/projects/page.tsx"), "utf8"), /GlobalVaultSearchModal/);
  assert.match(fs.readFileSync(path.join(rootDir, "src/components/admin/CommandPalette.tsx"), "utf8"), /Search Client Vault/);
});

await test("All <ModalPortal> wrappers in projects/ & workspace/ supply a viewport fixed inset-0 overlay (prevents off-screen modals)", () => {
  const dirs = [
    path.join(rootDir, "src/components/admin/projects"),
    path.join(rootDir, "src/components/admin/workspace"),
  ];
  const checked: string[] = [];
  for (const dir of dirs) {
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith(".tsx")) continue;
      const fullPath = path.join(dir, entry);
      const src = fs.readFileSync(fullPath, "utf8");
      const portalMatches = [...src.matchAll(/<ModalPortal\b[^>]*>([\s\S]{0,600})/g)];
      for (const m of portalMatches) {
        checked.push(entry);
        const snippet = m[1];
        assert.match(
          snippet,
          /\bfixed\s+inset-0\b/,
          `${entry} renders <ModalPortal> without a "fixed inset-0" viewport overlay — modal would mount off-screen below document.body`,
        );
      }
    }
  }
  assert.ok(checked.includes("ProjectClientVaultView.tsx"), "ProjectClientVaultView.tsx must be checked");
  assert.ok(checked.includes("GlobalVaultSearchModal.tsx"), "GlobalVaultSearchModal.tsx must be checked");
  assert.ok(checked.length >= 8, `Expected at least 8 ModalPortal usages across projects/ & workspace/, found ${checked.length}`);

  // Vault modals specifically enforce dialog ARIA semantics and backdrop dismissal
  for (const rel of [
    "src/components/admin/projects/ProjectClientVaultView.tsx",
    "src/components/admin/projects/GlobalVaultSearchModal.tsx",
  ]) {
    const src = fs.readFileSync(path.join(rootDir, rel), "utf8");
    const portalBlock = src.match(/<ModalPortal\b[^>]*>([\s\S]{0,600})/);
    assert.ok(portalBlock, `${rel} must use <ModalPortal>`);
    assert.match(portalBlock![1], /role="dialog"/, `${rel} modal backdrop must declare role="dialog"`);
    assert.match(portalBlock![1], /aria-modal="true"/, `${rel} modal backdrop must declare aria-modal="true"`);
    assert.match(portalBlock![1], /onMouseDown=/, `${rel} modal backdrop must support click-outside dismissal`);
  }
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("Failed:\n - " + failures.join("\n - "));
  process.exit(1);
}
