import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync(new URL("../app/api/workflows/route.ts", import.meta.url), "utf8");
const validator = readFileSync(new URL("../nodes/validate-steps.ts", import.meta.url), "utf8");
const setup = readFileSync(new URL("../app/dashboard/playbooks/new/page.tsx", import.meta.url), "utf8");
const atomicCreationMigration = readFileSync(new URL("../supabase/migrations/20261202195000_rexnora_atomic_workflow_creation.sql", import.meta.url), "utf8");

test("workflow creation saves the initial definition in the same transaction as row creation", () => {
  assert.match(route, /supabase\.rpc\("create_workflow_with_definition"/);
  assert.match(route, /p_workspace_id: workspace\.id/);
  assert.match(route, /p_definition: definitionToSave/);
  assert.doesNotMatch(route, /\.from\("workflows"\)\s*\.insert\(/);
  assert.doesNotMatch(route, /\.from\("workflows"\)\s*\.delete\(/);
  assert.match(atomicCreationMigration, /security invoker/);
  assert.match(atomicCreationMigration, /insert into public\.workflows/);
  assert.match(atomicCreationMigration, /from public\.save_workflow_definition\(inserted_workflow_id, p_definition\)/);
  assert.match(atomicCreationMigration, /return query[\s\S]*?from public\.workflows as wf/);
  assert.doesNotMatch(atomicCreationMigration, /exception when/i);
});

test("a Playbook can only be created as an inactive draft at API and database boundaries", () => {
  assert.match(route, /hasOwnProperty\.call\(rawDefinition, "playbook"\) && status !== "draft"/);
  assert.match(route, /New Playbooks must be saved as inactive drafts/);
  assert.match(atomicCreationMigration, /p_definition \? 'playbook' and p_status <> 'draft'/);
  assert.match(setup, /status: "draft"/);
  assert.doesNotMatch(setup, /status: "active"/);
});

test("a failed initial definition save cannot leave an orphan workflow row", () => {
  // PostgreSQL executes the insert and audited save in one function statement.
  // An uncaught save/version/audit error aborts the statement and rolls back
  // the inserted workflow row; the route no longer relies on best-effort deletion.
  const insertAt = atomicCreationMigration.indexOf("insert into public.workflows");
  const saveAt = atomicCreationMigration.indexOf("from public.save_workflow_definition", insertAt);
  const returnAt = atomicCreationMigration.indexOf("return query", saveAt);
  assert.ok(insertAt >= 0 && saveAt > insertAt && returnAt > saveAt);
  assert.match(atomicCreationMigration, /Do not catch this exception: propagating it rolls back the row above/);
  assert.doesNotMatch(route, /Failed to clean up an unsaved workflow draft/);
  assert.doesNotMatch(route, /cleanupError/);
});

test("workflow creation validates the graph and persists the matching registered execution plan", () => {
  assert.match(route, /import \{ validateDefinition \} from "@\/lib\/workflows\/validate-definition\.cjs";/);
  assert.match(route, /"definition" in body\s*\? validateDefinition\(body\.definition\)/);
  assert.match(route, /status: 422/);
  assert.ok(route.includes("p_definition: definitionToSave"));
  assert.match(route, /registrySteps/);
  assert.match(route, /import \{ buildRegistrySteps \} from "@\/lib\/workflows\/build-registry-steps";/);
  assert.match(route, /import \{ validateRegisteredSteps \} from "@\/nodes\/validate-steps";/);
  assert.match(route, /rebuilt = buildRegistrySteps\(\{[\s\S]*?edges: rawDefinition\.edges/);
  assert.match(route, /const checked = validateRegisteredSteps\(rebuilt\)/);
  assert.match(route, /Canvas connections and registered execution steps do not match/);
  assert.match(validator, /findOperation\(step\.nodeId, step\.operationId, step\.kind\)/);
  assert.match(validator, /operation\.inputSchema\.safeParse\(step\.input\)/);
});

test("workflow create path validates Playbook rules and action policies before persistence", () => {
  assert.match(route, /validatePlaybookDefinition/);
  assert.match(route, /registryStepsForPlaybook/);
  assert.match(route, /definitionToSave\.playbook = checkedPlaybook\.playbook/);
});

test("quick-create still receives a valid manual-trigger starter definition", () => {
  assert.match(route, /: validateDefinition\(\{\s*version: 1,\s*nodes: \[\{\s*id: "trigger-1",\s*type: "trigger",[\s\S]*?settings: \{ event: "manual" \}/);
});

test("Playbook setup sends one complete inactive definition with reviewed permissions", () => {
  assert.match(setup, /const definition = \{ \.\.\.draft\.definition, playbook \}/);
  assert.match(setup, /status: "draft"/);
  assert.match(setup, /registrySteps: draft\.registrySteps/);
  assert.match(setup, /router\.push\("\/dashboard\/playbooks\//);
  assert.doesNotMatch(setup, /status: "active"|\/activate|\/execute/);
});
