/* global module */
// eslint-disable-next-line @typescript-eslint/no-require-imports -- This validator is CommonJS and consumes the shared CommonJS catalog.
const { findAction } = require("./action-catalog.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- This validator is CommonJS and shares its condition contract with the builder.
const { isConditionSettingOperator, conditionRequiresComparisonValue } = require("./condition-operators.cjs");
const nodeTypes = new Set(["trigger", "action", "condition"]);
const idPattern = /^[a-zA-Z0-9_-]{1,64}$/;
const maxNodes = 30;
const edgeLabels = new Set(["true", "false", "next"]);

/**
 * @typedef {{ id: string, type: "trigger" | "action" | "condition", title: string, description: string, settings: Record<string, string>, position?: { x: number, y: number } }} WorkflowNode
 * @typedef {{ id: string, source: string, target: string, label?: "true" | "false" | "next" }} WorkflowEdge
 * @typedef {{ definition?: { version: 1, nodes: WorkflowNode[], edges: WorkflowEdge[] }, error?: string }} ValidationResult
 */

/** @param {unknown} value @returns {ValidationResult} */
function validateDefinition(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "Workflow definition must be an object." };
  const input = /** @type {Record<string, unknown>} */ (value);
  if (input.version !== 1 || !Array.isArray(input.nodes)) return { error: "Use workflow definition version 1 with a nodes array." };
  if (input.nodes.length === 0) return { error: "Add a trigger before saving this workflow." };
  if (input.nodes.length > maxNodes) return { error: `A workflow can contain at most ${maxNodes} steps.` };

  const ids = new Set();
  /** @type {WorkflowNode[]} */
  const nodes = [];
  for (const candidate of input.nodes) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return { error: "Each workflow step must be an object." };
    const node = /** @type {Record<string, unknown>} */ (candidate);
    if (typeof node.id !== "string" || !idPattern.test(node.id) || ids.has(node.id)) return { error: "Each step needs a unique, valid ID." };
    if (typeof node.type !== "string" || !nodeTypes.has(node.type)) return { error: "Each step must be a trigger, action, or condition." };
    if (typeof node.title !== "string" || node.title.trim().length < 1 || node.title.trim().length > 80) return { error: "Step titles must be between 1 and 80 characters." };
    if (typeof node.description !== "string" || node.description.trim().length > 240) return { error: "Step descriptions cannot exceed 240 characters." };
    const type = /** @type {WorkflowNode["type"]} */ (node.type);
    const rawSettings = node.settings === undefined ? {} : node.settings;
    if (!rawSettings || typeof rawSettings !== "object" || Array.isArray(rawSettings)) return { error: "Step settings must be an object." };
    const allowedSettings = type === "action"
      ? ["provider", "operation", "recipient", "message", "url", "delay"]
      : type === "condition"
        ? ["field", "operator", "value"]
        : ["event", "source"];
    /** @type {Record<string, string>} */
    const settings = {};
    for (const [key, settingValue] of Object.entries(/** @type {Record<string, unknown>} */ (rawSettings))) {
      if (!allowedSettings.includes(key) || typeof settingValue !== "string" || settingValue.length > 500) {
        return { error: "Step settings contain an unsupported field or an invalid value." };
      }
      settings[key] = settingValue.trim();
    }
    if (type === "trigger") {
      if (settings.event && !["manual", "schedule", "webhook", "record_created"].includes(settings.event)) return { error: "Choose a supported trigger event." };
      if (!settings.event) return { error: "Choose what starts this workflow." };
    }
    if (type === "action") {
      if (settings.delay && !["immediate", "15_minutes", "1_hour", "1_day"].includes(settings.delay)) return { error: "Choose a supported follow-up delay." };
      if (settings.provider && !["email", "slack", "webhook", "internal", "ai"].includes(settings.provider)) return { error: "Choose a supported action provider." };
      if (settings.operation && !["send_email", "send_message", "http_request", "create_task", "generate_text"].includes(settings.operation)) return { error: "Choose a supported action operation." };
      const provider = settings.provider ?? "internal";
      const operation = settings.operation ?? "create_task";
      // Provider-neutral AI is executable only through the registered workspace gateway node.
      // It deliberately bypasses the legacy provider-specific action catalog.
      const isWorkspaceGatewayAction = provider === "ai" && operation === "generate_text";
      if (!findAction(provider, operation) && !isWorkspaceGatewayAction) return { error: "Choose an operation that matches the selected service." };
      if (operation === "send_email") {
        if (!settings.recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(settings.recipient)) return { error: "Enter a valid recipient email address." };
      }
      if (operation === "send_message" && !settings.recipient) return { error: "Enter a Slack channel or recipient." };
      if (operation === "http_request") {
        if (!settings.url) return { error: "Enter a request URL." };
        try { const url = new URL(settings.url); if (url.protocol !== "https:") return { error: "Request URLs must use HTTPS." }; } catch { return { error: "Enter a valid HTTPS request URL." }; }
      }
    }
    if (type === "condition") {
      if (settings.operator && !isConditionSettingOperator(settings.operator)) return { error: "Choose a supported condition operator." };
      if (!settings.field) return { error: "Enter the field this condition should check." };
      if (conditionRequiresComparisonValue(settings.operator ?? "equals") && !settings.value) return { error: "Enter an expected value for this condition." };
    }
    let position;
    if (node.position !== undefined) {
      if (!node.position || typeof node.position !== "object" || Array.isArray(node.position)) return { error: "Node positions must contain finite x and y coordinates." };
      const rawPosition = /** @type {Record<string, unknown>} */ (node.position);
      if (typeof rawPosition.x !== "number" || !Number.isFinite(rawPosition.x) || rawPosition.x < 0 || rawPosition.x > 2000 || typeof rawPosition.y !== "number" || !Number.isFinite(rawPosition.y) || rawPosition.y < 0 || rawPosition.y > 2000) return { error: "Node positions must be finite coordinates between 0 and 2000." };
      position = { x: rawPosition.x, y: rawPosition.y };
    }
    ids.add(node.id);
    nodes.push({ id: node.id, type, title: node.title.trim(), description: node.description.trim(), settings, ...(position ? { position } : {}) });
  }
  if (nodes[0].type !== "trigger") return { error: "The first step must be a trigger." };
  if (nodes.filter((node) => node.type === "trigger").length > 1) return { error: "A workflow can only have one trigger." };

  const hasExplicitEdges = input.edges !== undefined;
  const rawEdges = input.edges === undefined
    ? nodes.slice(1).map((node, index) => ({ id: "edge-" + (index + 1), source: nodes[index].id, target: node.id, label: "next" }))
    : input.edges;
  if (!Array.isArray(rawEdges) || rawEdges.length > maxNodes * 2) return { error: "Workflow edges must be an array with at most 60 connections." };
  /** @type {WorkflowEdge[]} */
  const edges = [];
  const edgeIds = new Set();
  const pairs = new Set();
  const outgoing = new Map(nodes.map((node) => [node.id, []]));
  const incoming = new Map(nodes.map((node) => [node.id, []]));
  for (const candidate of rawEdges) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return { error: "Each workflow edge must be an object." };
    const edge = /** @type {Record<string, unknown>} */ (candidate);
    if (typeof edge.id !== "string" || !idPattern.test(edge.id) || edgeIds.has(edge.id)) return { error: "Each connection needs a unique, valid ID." };
    if (typeof edge.source !== "string" || typeof edge.target !== "string" || !ids.has(edge.source) || !ids.has(edge.target) || edge.source === edge.target) return { error: "Each connection must link two different existing steps." };
    const label = edge.label === undefined ? "next" : edge.label;
    if (typeof label !== "string" || !edgeLabels.has(label)) return { error: "Connections must be labelled true, false, or next." };
    const sourceNode = nodes.find((node) => node.id === edge.source);
    if (label !== "next" && sourceNode?.type !== "condition") return { error: "Only condition steps can have true or false branches." };
    const pair = edge.source + "->" + edge.target + "->" + label;
    if (pairs.has(pair)) return { error: "Duplicate connections are not allowed." };
    edgeIds.add(edge.id); pairs.add(pair);
    edges.push({ id: edge.id, source: edge.source, target: edge.target, label });
    outgoing.get(edge.source).push({ target: edge.target, label });
    incoming.get(edge.target).push(edge.source);
  }

  // A single-rooted directed acyclic graph prevents unreachable and looping steps.
  const rootId = nodes[0].id;
  if (incoming.get(rootId).length > 0) return { error: "The trigger cannot have an incoming connection." };
  for (const node of nodes.slice(1)) if (incoming.get(node.id).length === 0) return { error: "Every step must be connected to the workflow trigger." };
  // Conditions must explicitly model both outcomes; all other nodes are linear.
  // This keeps branching semantics unambiguous for the runner and canvas editor.
  for (const node of nodes) {
    const branches = outgoing.get(node.id);
    // Older v1 definitions have no graph edges and remain linear-compatible.
    if (!hasExplicitEdges) continue;
    if (node.type === "condition") {
      const labels = new Set(branches.map((edge) => edge.label));
      if (branches.length !== 2 || !labels.has("true") || !labels.has("false")) {
        return { error: "A condition must have exactly one true and one false branch." };
      }
    } else {
      if (branches.length > 1) return { error: "Only condition steps can have multiple outgoing connections." };
      if (branches.some((edge) => edge.label !== "next")) return { error: "Only condition steps can branch." };
    }
  }
  const visiting = new Set();
  const visited = new Set();
  function visit(id) {
    if (visiting.has(id)) return false;
    if (visited.has(id)) return true;
    visiting.add(id);
    for (const edge of outgoing.get(id)) if (!visit(edge.target)) return false;
    visiting.delete(id); visited.add(id); return true;
  }
  if (!visit(rootId)) return { error: "Workflow connections cannot contain a cycle." };
  if (visited.size !== nodes.length) return { error: "Every step must be reachable from the trigger." };

  return { definition: { version: 1, nodes, edges } };
}

module.exports = { validateDefinition };
