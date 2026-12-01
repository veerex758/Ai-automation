import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const pipeline = read("../lib/real-estate/pipeline.ts");
const migration = read("../supabase/migrations/20261120104000_real_estate_pipeline_delivery.sql");
const gatewayTerminalMigration = read("../supabase/migrations/20261130092937_rexnora_real_estate_gateway_terminal_notifications.sql");
const workspaceGateway = read("../lib/ai/workspace-gateway.ts");
const activationRoute = read("../app/api/workflows/[workflowId]/route.ts");
const pilotMigration = read("../supabase/migrations/20261124170000_rexnora_real_estate_crm_and_whatsapp_retries.sql");
const playbookDefinition = read("../lib/playbooks/definition.cjs");
const intake = read("../app/api/real-estate/intake/[publicKey]/route.ts");
const manualLead = read("../app/api/real-estate/leads/route.ts");
const serviceClient = read("../lib/real-estate/server.ts");
const followups = read("../lib/real-estate/followups.ts");
const realEstatePage = read("../app/dashboard/real-estate/page.tsx");
const playbookPage = read("../app/dashboard/playbooks/new/page.tsx");
const playbookGenerator = read("../lib/workflows/ai-workflow-generator.cjs");
const sectionPage = read("../app/dashboard/section-page.tsx");
const inspectionRequest = read("../app/api/real-estate/inspections/route.ts");
const inspectionApproval = read("../app/api/real-estate/inspections/[bookingId]/approve/route.ts");
const leadScoring = read("../lib/real-estate/lead-scoring.ts");
const followupsRoute = read("../app/api/cron/real-estate-followups/route.ts");
const pipelineWorker = read("../app/api/cron/real-estate-pipeline/route.ts");
const emailNode = read("../nodes/email.ts");

test("real-estate service client skips empty Supabase placeholders and falls back to integration keys", () => {
  assert.match(
    serviceClient,
    /const key = process\.env\.SUPABASE_SECRET_KEY \|\| process\.env\.SUPABASE_SERVICE_ROLE_KEY \|\|\s*process\.env\.CODED_SUPABASE_SERVICE_ROLE_KEY \|\| process\.env\.CODED_SUPABASE_SECRET_KEY;/
  );
});

test("lead pipeline requires a tested workspace connection and an operation-specific approval", () => {
  assert.match(pipeline, /status !== "connected"/);
  assert.match(pipeline, /last_test_status !== "passed"/);
  assert.match(pipeline, /approval\?\.decision !== "approved"/);
  assert.match(pipeline, /workspace_provider_operation_approvals/);
  assert.match(pipeline, /workspace_integration_secrets/);
  assert.match(pipeline, /decryptWorkspaceCredentials/);
});

test("Playbook execution uses the exact provider account selected and checked at activation", () => {
  assert.match(pipeline, /selectedConnectionId/);
  assert.match(pipeline, /integrationQuery = integrationQuery\.eq\("id", selectedConnectionId\)/);
  assert.match(pipeline, /requireSelectedConnection && !selectedConnectionId/);
  assert.match(pipeline, /emailStep\?\.connectionId/);
  assert.match(pipeline, /createWorkspaceAIGateway/);
  assert.match(pipeline, /runtime\.mode === "playbook"/);
});


test("Gemini qualification receives no direct contact identifiers and redacts contact details in free text", () => {
  const start = pipeline.indexOf("function qualificationInput(");
  const end = pipeline.indexOf("\nfunction mergeQualification(", start);
  const helper = pipeline.slice(start, end);
  const payload = helper.slice(helper.indexOf("return JSON.stringify({"));
  assert.doesNotMatch(payload, /lead\.full_name|lead\.email|lead\.phone/);
  assert.match(helper, /redacted email/);
  assert.match(helper, /redacted phone/);
  assert.match(helper, /redacted name/);
  const gemini = read("../nodes/gemini.ts");
  assert.doesNotMatch(gemini, /fullName: z\.string|email: z\.string|phone: z\.string/);
  assert.doesNotMatch(gemini, /fullName: \{ type: "STRING"|email: \{ type: "STRING"|phone: \{ type: "STRING"/);
});

test("lead qualification uses the shared Gemini/Groq/Cloudflare workspace gateway and keeps Resend as a registered operation", () => {
  assert.match(pipeline, /createWorkspaceAIGateway\(lead\.workspace_id\)/);
  assert.match(pipeline, /task: "lead_qualification"/);
  assert.match(workspaceGateway, /AI_FAILOVER_ORDER/);
  assert.match(pipeline, /recordAIProviderAttemptMetric/);
  assert.doesNotMatch(pipeline, /findOperation\("gemini", "qualify_real_estate_lead", "action"\)/);
  assert.match(workspaceGateway, /getWorkspaceAIProviderSettings/);
  assert.match(workspaceGateway, /createAIGateway/);
  assert.match(activationRoute, /AI_QUALIFICATION_PROVIDER_NOT_CONFIGURED/);
  assert.match(activationRoute, /isGatewayQualification/);
  assert.match(pipeline, /findOperation\("email", "send_email", "action"\)/);
  assert.match(emailNode, /idempotencyKey/);
  assert.match(emailNode, /"Idempotency-Key"/);
});

test("pipeline claims are workspace-scoped and recover expired worker leases", () => {
  assert.match(migration, /for update skip locked/i);
  assert.match(migration, /pipeline_lease_until <= now\(\)/i);
  assert.match(migration, /p_workspace_id uuid default null/i);
  assert.match(pipeline, /claim_due_real_estate_lead_pipeline/);
  assert.match(pipeline, /p_workspace_id: options\.workspaceId/);
  assert.match(pipeline, /pipeline_lease_token/);
});

test("numeric scores are calculated by the deterministic scorer, not Gemini temperature", () => {
  assert.match(pipeline, /scoreRealEstateLead\(/);
  assert.match(pipeline, /lead_score: score\.score/);
  assert.match(pipeline, /lead_temperature: score\.temperature/);
  assert.doesNotMatch(pipeline, /qualification\.temperature\s*\)/);
  assert.doesNotMatch(pipeline, /lead_score:\s*qualification\.temperature/);
});

test("AI follow-up drafts are persisted only for email leads with recorded consent", () => {
  assert.match(pipeline, /!lead\.consent_to_contact \|\| !lead\.consent_at \|\| !lead\.consent_text \|\| lead\.contact_preference !== "email" \|\| !lead\.email/);
  assert.match(pipeline, /qualification\.followupMessages\[index\]/);
  assert.match(pipeline, /eq\("status", "pending"\)/);
});

test("agent alerts use an explicit agency allowlist and stable recipient idempotency", () => {
  assert.match(pipeline, /real_estate_notification_recipients/);
  assert.match(pipeline, /eq\("active", true\)/);
  assert.match(pipeline, /AGENCY_NOTIFICATION_RECIPIENT_NOT_APPROVED/);
  assert.match(pipeline, /real-estate-agent-alert:/);
  assert.match(pipeline, /agent_notification_accepted_recipient_hashes/);
  assert.match(migration, /agent_notification_accepted_recipient_hashes jsonb/i);
});

test("follow-up delivery goes through the registered Resend operation with a stable idempotency key", () => {
  assert.match(followups, /findOperation\("email", "send_email", "action"\)/);
  assert.match(followups, /idempotencyKey: "real-estate-followup:"/);
  assert.doesNotMatch(followups, /fetch\("https:\/\/api\.resend\.com\/emails"/);
  assert.match(emailNode, /EMAIL_CONNECTION_REQUIRED/);
  assert.match(emailNode, /EMAIL_PROVIDER_TRANSIENT_FAILURE/);
  assert.match(emailNode, /EMAIL_PROVIDER_REJECTED/);
});

test("public and authenticated lead creation trigger the durable pipeline and repair duplicate side effects", () => {
  assert.match(intake, /processRealEstateLeadPipeline/);
  assert.match(intake, /ensurePublicLeadSideEffects/);
  assert.match(manualLead, /processRealEstateLeadPipeline/);
  assert.match(manualLead, /ensureLeadSideEffects/);
});

test("both public-form and manual leads bind to the exact active Playbook version", () => {
  for (const route of [intake, manualLead]) {
    assert.match(route, /\.eq\("status",\s*"active"\)/);
    assert.match(route, /schema:\s*"rexnora\.playbook"/);
    assert.match(route, /workflow_id:\s*activePlaybook\?\.id\s*\?\?\s*null/);
    assert.match(route, /playbook_version:\s*activePlaybook\?\.version\s*\?\?\s*null/);
  }
});

test("scheduled workers are authenticated and remain behind explicit live-execution switches", () => {
  assert.match(pipelineWorker, /timingSafeEqual/);
  assert.match(pipelineWorker, /REAL_ESTATE_PIPELINE_ENABLED/);
  assert.match(pipelineWorker, /AIVANTA_LIVE_EXECUTION_ENABLED/);
  assert.match(followupsRoute, /timingSafeEqual/);
  assert.match(followupsRoute, /processDueRealEstateFollowups/);
  assert.match(followups, /REAL_ESTATE_FOLLOWUPS_ENABLED/);
  assert.match(followups, /AIVANTA_LIVE_EXECUTION_ENABLED/);
});

test("duplicate public intake acknowledgements do not disclose an existing lead profile", () => {
  const start = intake.indexOf("if(prior){");
  const end = intake.indexOf("\n  const budgetMin", start);
  const duplicateBranch = intake.slice(start, end);
  assert.match(duplicateBranch, /return NextResponse\.json\(\{accepted:true,duplicate:true\}/);
  assert.doesNotMatch(duplicateBranch, /full_name:prior\.full_name|lead_score:prior\.lead_score|lead_temperature:prior\.lead_temperature|pipeline\},\{status:200/);
});


test("WhatsApp live dispatch requires channel-specific consent, an approved template and a durable no-blind-resend ledger", () => {
  assert.match(playbookDefinition, /whatsapp_business.*send_template/);
  assert.match(pipeline, /isProviderLiveEnabled\("whatsapp_business"/);
  assert.match(pipeline, /!\/whatsapp\/i\.test\(lead\.consent_text\)/);
  assert.match(pipeline, /contact_preference !== "whatsapp"/);
  assert.match(pipeline, /real_estate_channel_deliveries/);
  assert.match(pipeline, /existing\?\.status === "unknown" \|\| existing\?\.status === "sending"/);
  assert.match(pipeline, /RATE_LIMITED/);
  assert.match(pilotMigration, /attempt_count smallint not null default 0/);
});

test("CRM sync searches exact email before creating and stops on uncertain or ambiguous outcomes", () => {
  const searchIndex = pipeline.indexOf("searchOperation.run(");
  const createIndex = pipeline.indexOf("createOperation.run(");
  assert.ok(searchIndex > 0 && createIndex > searchIndex);
  assert.match(playbookDefinition, /pipedrive.*search_contacts.*execute/);
  assert.match(playbookDefinition, /zoho_crm.*search_contacts.*execute/);
  assert.match(playbookDefinition, /freshsales.*search_contacts.*execute/);
  assert.match(pipeline, /CRM_SEARCH_RESULT_NEEDS_REVIEW/);
  assert.match(pipeline, /prior && \["unknown", "creating"\]\.includes\(prior\.status\)/);
  assert.match(pipeline, /real_estate_crm_syncs/);
  assert.match(pilotMigration, /create table if not exists public\.real_estate_crm_syncs/);
});

test("back-office task and CRM/WhatsApp outcomes are recorded with durable pipeline side effects", () => {
  assert.match(pipeline, /ensureBackOfficeTask\(db, lead\)/);
  assert.match(pipeline, /lead\.back_office_task_created/);
  assert.match(pipeline, /lead\.crm_contact_created/);
  assert.match(pipeline, /lead\.whatsapp_template_accepted/);
  assert.match(pipeline, /status: "accepted"/);
});

test("follow-up worker rechecks timestamped consent before every customer email", () => {
  assert.match(followups, /consent_text,consent_at/);
  assert.match(followups, /!lead\.consent_at \|\| !lead\.consent_text/);
});


test("public and manual intake require recorded channel consent before creating follow-up work", () => {
  const enumIndex = intake.indexOf("const enumValue=");
  const preferenceIndex = intake.indexOf("const contactPreference=enumValue");
  assert.ok(enumIndex >= 0 && preferenceIndex > enumIndex);
  assert.match(intake, /contactPreference==="whatsapp" && !\/whatsapp\/i\.test\(consentText\)/);
  assert.match(intake, /!lead\.consent_at\|\|!lead\.consent_text/);
  assert.match(manualLead, /contactPreference === "whatsapp" && !\/whatsapp\/i\.test\(consentText\)/);
  assert.match(manualLead, /!lead\.consent_at \|\| !lead\.consent_text/);
});

test("Playbook policy validation evaluates all IF rules before CRM writes", () => {
  assert.match(playbookDefinition, /\.{3}\s*crmActions/);
  assert.match(playbookDefinition, /Every deterministic Playbook rule must be evaluated before customer communication or CRM writes/);
});


test("90-day follow-up schedule has five consent-gated email checkpoints and durable outcomes", () => {
  assert.match(leadScoring, /sequence: 1, ms: 0, delayLabel: "Immediately"/);
  assert.match(leadScoring, /sequence: 2, ms: 1 \* 24 \* 60 \* 60 \* 1000, delayLabel: "1 day"/);
  assert.match(leadScoring, /sequence: 3, ms: 7 \* 24 \* 60 \* 60 \* 1000, delayLabel: "7 days"/);
  assert.match(leadScoring, /sequence: 4, ms: 30 \* 24 \* 60 \* 60 \* 1000, delayLabel: "30 days"/);
  assert.match(leadScoring, /sequence: 5, ms: 90 \* 24 \* 60 \* 60 \* 1000, delayLabel: "90 days"/);
  assert.match(followups, /finish_real_estate_followup/);
  assert.match(followups, /followup\.email_accepted/);
  assert.match(followups, /providerMessageId: messageId/);
  assert.match(followups, /idempotencyKey: "real-estate-followup:"/);
});

test("all four real-estate starter cards route to the dedicated runtime workflows", () => {
  assert.match(sectionPage, /name:"Instant Speed-to-Lead & Qualification"/);
  assert.ok(sectionPage.includes('href:"/dashboard/playbooks/new#speed-to-lead"'));
  assert.match(sectionPage, /name:"Property Inspection & Calendar Booking"/);
  assert.ok(sectionPage.includes('href:"/dashboard/real-estate/operations"'));
  assert.match(sectionPage, /name:"90-Day Buyer & Investor Follow-Up"/);
  assert.ok(sectionPage.includes('href:"/dashboard/real-estate#followups"'));
  assert.match(sectionPage, /name:"Real Estate Back-Office Automation"/);
  assert.ok(sectionPage.includes('href:"/dashboard/real-estate/operations#tasks"'));
});

test("inspection booking separates availability and reservation from owner-approved Calendar writes", () => {
  assert.ok(inspectionRequest.includes('"operations.manage"'));
  assert.ok(inspectionRequest.includes("workspace_provider_operation_approvals"));
  assert.ok(inspectionRequest.includes('operationApproved(db, workspace.id, "execute")'));
  assert.ok(inspectionRequest.includes('findOperation("google_calendar", "execute", "action")'));
  assert.ok(inspectionRequest.includes("reserve_real_estate_inspection_booking"));
  assert.ok(inspectionRequest.includes("p_customer_invite_email"));
  assert.ok(!inspectionRequest.includes('findOperation("google_calendar", "create_event"'));

  assert.ok(inspectionApproval.includes("workspaceRow?.owner_id !== user.id"));
  assert.ok(inspectionApproval.includes('["owner", "admin"]'));
  assert.ok(inspectionApproval.includes('eq("operation_id", "create_event")'));
  assert.ok(inspectionApproval.includes("begin_real_estate_inspection_booking"));
  assert.ok(inspectionApproval.includes('findOperation("google_calendar", "create_event", "action")'));
  assert.ok(inspectionApproval.includes('booking.id.replaceAll("-", "").toLowerCase()'));
});

test("manual lead UI records the customer's actual words and never synthesizes channel consent", () => {
  assert.match(realEstatePage, /consentText:""/);
  assert.match(realEstatePage, /leadForm\.consentText\.trim\(\)/);
  assert.match(realEstatePage, /Record the customer’s actual consent wording/);
  assert.match(realEstatePage, /For WhatsApp, the wording must explicitly mention WhatsApp/);
  assert.doesNotMatch(realEstatePage, /Customer explicitly agreed to follow-up contact by/);
});

test("real-estate starter requires core actions and one selected CRM while keeping WhatsApp optional", () => {
  assert.match(playbookPage, /useState<"pipedrive" \| "zoho_crm" \| "freshsales">\("pipedrive"\)/);
  assert.match(playbookPage, /hasStep\("gemini", "qualify_real_estate_lead", "action"\)/);
  assert.match(playbookPage, /hasStep\("if", "evaluate", "action"\)/);
  assert.match(playbookPage, /hasStep\("email", "send_email", "action"\)/);
  const requiredStart = playbookPage.indexOf("const requiredActionsPresent =");
  const requiredEnd = playbookPage.indexOf(";", requiredStart);
  assert.ok(requiredStart >= 0 && requiredEnd > requiredStart);
  assert.doesNotMatch(playbookPage.slice(requiredStart, requiredEnd), /whatsapp_business/);
  assert.ok(playbookPage.includes("const optionalWhatsAppValid = whatsappSteps.length === 0"));
  assert.ok(playbookPage.includes('whatsappSteps[0].operationId === "send_template"'));
  assert.match(playbookPage, /crmSteps\.length !== 2/);
  assert.match(playbookPage, /crmCreateIndex <= crmSearchIndex/);
  assert.match(playbookPage, /WhatsApp is optional/);
  assert.match(playbookPage, /No draft was saved/);
  assert.match(playbookPage, /Create full starter draft/);
  assert.match(playbookGenerator, /never activate or execute anything/i);
  assert.match(playbookGenerator, /TRUSTED REAL-ESTATE STARTER CONTRACT/);
  assert.match(playbookGenerator, /timestamped recorded consent/);
  assert.match(playbookGenerator, /approved agency recipient allowlist/);
});

test("routed qualification records the actual provider, model and fallback outcome without exposing lead contact data", () => {
  assert.match(pipeline, /qualification_provider: route\?\.provider/);
  assert.match(pipeline, /qualification_model: route\?\.model/);
  assert.match(pipeline, /qualification_fallback_used: route\?\.fallbackUsed/);
  assert.match(pipeline, /source: lead\.qualification_provider/);
  assert.match(pipeline, /fallbackUsed: lead\.qualification_fallback_used/);
  assert.match(pipeline, /redacted email/);
  assert.match(pipeline, /redacted phone/);
  assert.match(pipeline, /redacted name/);
});

test("terminal failure notifications reuse the existing lead lease, approved Resend connection and active agency allowlist", () => {
  assert.match(gatewayTerminalMigration, /terminal_failure_notification_attempt_count/);
  assert.match(gatewayTerminalMigration, /'terminal_failure_notification'/);
  assert.match(gatewayTerminalMigration, /for update skip locked/i);
  assert.match(gatewayTerminalMigration, /pipeline_attempt_count >= 20/);
  assert.match(gatewayTerminalMigration, /terminal_failure_notification_attempt_count < 5/);
  assert.match(pipeline, /processTerminalFailureNotification/);
  assert.match(pipeline, /retryTerminalFailureNotification/);
  assert.match(pipeline, /approvedCredentials\([\s\S]*?"resend", "email", "send_email"/);
  assert.match(pipeline, /workspaceNotificationRecipients\(db, claim\.workspace_id\)/);
  assert.match(pipeline, /eq\("active", true\)/);
  assert.match(pipeline, /real-estate-terminal-failure:/);
  assert.match(pipeline, /terminal_failure_notification_accepted_recipient_hashes/);
  assert.match(pipeline, /lead\.pipeline_terminal_failure_notification_accepted/);
  assert.match(pipeline, /No customer-facing follow-up is being sent by this alert/);
});

test("terminal notifications contain no direct lead contact identifiers and accepted deliveries are not repeated", () => {
  const start = pipeline.indexOf("async function processTerminalFailureNotification(");
  const end = pipeline.indexOf("\nasync function retryTerminalFailureNotification(", start);
  const helper = pipeline.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.doesNotMatch(helper, /lead\.full_name|lead\.email|lead\.phone/);
  assert.match(helper, /acceptedHashes\.has\(hash\)/);
  assert.match(helper, /providerMessageId/);
  assert.match(helper, /terminal_failure_notification_status: "accepted"/);
  assert.match(helper, /terminal_failure_notified_at/);
});

test("terminal notification pgTAP covers claim deduplication, expired lease recovery and max-attempt stop", () => {
  const terminalTests = read("../supabase/tests/database/real_estate_pipeline_terminal_notifications.test.sql");
  assert.match(terminalTests, /an active lease prevents a second worker/);
  assert.match(terminalTests, /an expired terminal-alert lease is recovered/);
  assert.match(terminalTests, /terminal notification retries stop after five attempts/);
  assert.match(terminalTests, /accepted terminal notification is not queued again/);
});

test("Resend idempotency is passed through NodeContext and not as an unsupported strict input field", () => {
  assert.match(pipeline, /idempotencyKey\?: string/);
  assert.match(pipeline, /\.\.\.\(idempotencyKey \? \{ idempotencyKey \} : \{\}\)/);
  assert.match(pipeline, /"real-estate-agent-alert:" \+ lead\.id/);
  assert.match(pipeline, /"real-estate-terminal-failure:" \+ lead\.id/);
  assert.match(emailNode, /ctx\.idempotencyKey/);
  assert.match(emailNode, /"Idempotency-Key"/);
});
