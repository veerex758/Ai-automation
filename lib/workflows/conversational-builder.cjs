/* global module */
const GOOGLE_NODE_PRODUCTS = {
  gmail: "gmail",
  google_sheets: "sheets",
  google_drive: "drive",
  google_calendar: "calendar",
  google_docs: "docs",
  google_forms: "forms",
  youtube: "youtube",
  google_contacts: "contacts",
};
const GOOGLE_PRODUCT_ALIASES = {
  gmail: "gmail", sheets: "sheets", drive: "drive", calendar: "calendar",
  docs: "docs", forms: "forms", youtube: "youtube", contacts: "contacts",
};
const GOOGLE_PRODUCTS = new Set(Object.values(GOOGLE_NODE_PRODUCTS));
function googleProductForNode(nodeId) {
  return GOOGLE_NODE_PRODUCTS[nodeId] || GOOGLE_PRODUCT_ALIASES[nodeId] || null;
}
const CONNECTION_ALIASES = { email: "resend", http_request: "http" };
const CONNECTION_LABELS = { resend: "Resend", http: "HTTP API" };
const START_SIGNAL = /\b(when|whenever|upon|after|once|every|daily|weekly|hourly|each time|new|incoming|created|updated|submitted|received|arrives|is added|added to|starts|scheduled|schedule|at \d{1,2}(:\d{2})?)\b/i;
const SOURCES = /\b(website|web form|form|webhook|gmail|inbox|google sheets|spreadsheet|sheets|crm|pipedrive|zoho|freshsales|hubspot|salesforce|shopify|stripe|slack|whatsapp|telegram|typeform|calendly|calendar|database|postgres|mysql|mongodb|airtable|manual|schedule|scheduled|email inbox)\b/i;
const ACTIONS = /\b(send|notify|alert|post|create|update|save|sync|assign|reply|respond|follow[ -]?up|qualify|categorize|classify|route|book|schedule|summarize|generate|store|write|copy|move|approve|review|remind|extract|enrich|report)\b/i;
const DESTINATIONS = /\b(gmail|google sheets|sheets|slack|whatsapp|resend|email|hubspot|salesforce|pipedrive|zoho|freshsales|notion|shopify|stripe|discord|telegram|teams|airtable|postgres|mysql|mongodb|http api|webhook|calendar|calendly|dropbox|github|jira|asana|trello|clickup|monday|sendgrid|mailchimp|typeform)\b/i;
const DEFAULTS = /\b(choose a sensible default|use a default|you decide|decide for me|choose for me|use your judgement|use your judgment)\b/i;

function getClarificationQuestions(prompt) {
  const text = typeof prompt === "string" ? prompt.trim() : "";
  if (!text || text.length < 12) return [{
    id: "automation_goal",
    question: "What task do you want Rexnora to automate?",
    hint: "Describe what happens, what Rexnora should do, and the result you expect.",
  }];
  if (DEFAULTS.test(text)) return [];
  const questions = [];
  if (!START_SIGNAL.test(text) || !SOURCES.test(text)) questions.push({
    id: "trigger_source",
    question: "What should start this automation, and where does that event come from?",
    hint: "For example: a website form submission, an incoming Gmail message, a new CRM record, or a daily schedule.",
  });
  if (!ACTIONS.test(text)) questions.push({
    id: "desired_action",
    question: "After it starts, what should Rexnora do?",
    hint: "For example: qualify a lead, notify your team, update a CRM, or send a follow-up.",
  });
  else if (!DESTINATIONS.test(text)) questions.push({
    id: "destination",
    question: "Which app or destination should receive the result?",
    hint: "For example: Resend email, Slack, WhatsApp Business, Google Sheets, or your CRM.",
  });
  return questions.slice(0, 2);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isPlaceholder(value) {
  if (typeof value !== "string") return value === null || value === undefined;
  const text = value.trim();
  if (!text) return true;
  return /^(?:your\b|replace\b|todo\b|placeholder\b|example\b|<[^>]+>|\[[^\]]+\])/i.test(text) ||
    /\bexample\.(?:com|org|net)\b/i.test(text) ||
    /\b(?:replace_me|change_me|your_email|your_api_key)\b/i.test(text);
}

function connectionStatus(args, provider) {
  if (GOOGLE_PRODUCTS.has(provider)) {
    if (args.googleConnectionsAvailable !== true) return null;
    return (args.googleConnections || []).some((item) =>
      item && item.product === provider && item.status === "connected" && item.last_test_status === "passed"
    );
  }
  if (args.workspaceConnectionsAvailable !== true) return null;
  return (args.integrations || []).some((item) =>
    item && item.provider === provider && item.status === "connected" && item.last_test_status === "passed"
  );
}

function analyzeDraftRequirements(args) {
  const registryNodes = Array.isArray(args.registryNodes) ? args.registryNodes : [];
  const steps = Array.isArray(args.registrySteps) ? args.registrySteps : [];
  const byNodeId = new Map(registryNodes.filter(isRecord).map((node) => [node.id, node]));
  const missingConnections = [];
  const seenProviders = new Set();
  const missingVariables = [];
  const seenVariables = new Set();
  let allStatusesAvailable = true;

  function inspectSchema(step, schema, value, prefix) {
    if (!isRecord(schema)) return;
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    for (const [field, propertySchema] of Object.entries(properties)) {
      const path = prefix ? prefix + "." + field : field;
      const hasValue = isRecord(value) && Object.prototype.hasOwnProperty.call(value, field);
      const fieldValue = hasValue ? value[field] : undefined;
      if ((!hasValue && required.has(field)) || (hasValue && isPlaceholder(fieldValue))) {
        const key = String(step.id) + ":" + path;
        if (!seenVariables.has(key)) {
          seenVariables.add(key);
          missingVariables.push({
            stepId: step.id,
            nodeId: step.nodeId,
            operationId: step.operationId,
            field: path,
            label: isRecord(propertySchema) && typeof propertySchema.title === "string" ? propertySchema.title : path,
            required: required.has(field),
          });
        }
      } else if (isRecord(propertySchema) && isRecord(propertySchema.properties) && isRecord(fieldValue)) {
        inspectSchema(step, propertySchema, fieldValue, path);
      }
    }
  }

  for (const step of steps) {
    if (!isRecord(step)) continue;
    const node = byNodeId.get(step.nodeId);
    if (!node) continue;
    const authType = isRecord(node.auth) ? node.auth.type : "none";
    if (authType && authType !== "none") {
      const provider = CONNECTION_ALIASES[step.nodeId] || googleProductForNode(step.nodeId) || step.nodeId;
      if (!seenProviders.has(provider)) {
        seenProviders.add(provider);
        const status = connectionStatus(args, provider);
        if (status === null) allStatusesAvailable = false;
        else if (status === false) missingConnections.push({
          provider,
          nodeId: step.nodeId,
          name: CONNECTION_LABELS[provider] || node.name || provider,
        });
      }
    }
    const operations = step.kind === "trigger" ? node.triggers : node.actions;
    const operation = Array.isArray(operations) ? operations.find((candidate) => candidate && candidate.id === step.operationId) : null;
    if (operation && isRecord(operation.inputSchema)) {
      inspectSchema(step, operation.inputSchema, isRecord(step.input) ? step.input : {}, "");
    }
  }

  const usesGoogle = steps.some((step) => step && googleProductForNode(step.nodeId) !== null);
  const connectionStatusAvailable = args.workspaceConnectionsAvailable === true &&
    (!usesGoogle || args.googleConnectionsAvailable === true) && allStatusesAvailable;
  return { missingConnections, missingVariables, connectionStatusAvailable };
}


const COMPLEXITY_LIMITS = Object.freeze({
  steps: 18,
  branches: 6,
  loops: 2,
  externalApps: 6,
});

function assessWorkflowFeasibility(args) {
  const steps = Array.isArray(args?.steps) ? args.steps.filter(isRecord) : [];
  const stepCount = steps.length;
  const branchCount = steps.filter((step) => /^(if|switch|condition|router)$/i.test(String(step.nodeId || ""))).length;
  const loopCount = steps.filter((step) => /^(loop|for_each|iterator)$/i.test(String(step.nodeId || ""))).length;
  const internalNodes = new Set(["manual", "schedule", "if", "switch", "condition", "loop", "wait", "merge", "javascript", "data", "logic"]);
  const externalApps = new Set(steps
    .map((step) => String(step.nodeId || "").trim())
    .filter((nodeId) => nodeId && !internalNodes.has(nodeId)));
  const reasons = [];
  if (stepCount > COMPLEXITY_LIMITS.steps) reasons.push("The plan contains too many individual steps for a dependable first workflow.");
  if (branchCount > COMPLEXITY_LIMITS.branches) reasons.push("The plan contains too many decision branches to review and test reliably as one workflow.");
  if (loopCount > COMPLEXITY_LIMITS.loops) reasons.push("The plan contains multiple looping stages that should be separated and tested independently.");
  if (externalApps.size > COMPLEXITY_LIMITS.externalApps) reasons.push("The plan depends on too many external applications and connection points at once.");
  const feasible = reasons.length === 0;
  return {
    status: feasible ? "within_current_scope" : "too_complex",
    feasible,
    metrics: { steps: stepCount, branches: branchCount, loops: loopCount, externalApps: externalApps.size },
    reasons,
    ...(feasible ? {} : {
      recommendation: "Build this in smaller stages: start with one trigger, one primary action, and one recorded outcome. Test that path first, then add the remaining branches, loops, and app connections as separate workflows.",
      suggestedSimplification: "Create a first workflow that handles the single most important end-to-end outcome. Move secondary notifications, follow-ups, reporting, and complex branching into separate workflows after the first one is reliable.",
    }),
  };
}

function createDraftSavePayload(args) {
  return {
    name: String(args.name || "").trim().slice(0, 80) || "Untitled automation",
    description: String(args.description || "").trim().slice(0, 500),
    status: "draft",
    definition: args.definition,
    registrySteps: args.registrySteps,
  };
}

module.exports = { getClarificationQuestions, analyzeDraftRequirements, assessWorkflowFeasibility, createDraftSavePayload };
