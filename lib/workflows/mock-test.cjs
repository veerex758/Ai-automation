"use strict";

const VARIABLE_PATTERN = /\{\{([a-zA-Z0-9_-]{1,64}(?:\.[a-zA-Z0-9_-]{1,64})*)\}\}/g;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function safePath(path) {
  const parts = String(path || "").split(".");
  return parts.length > 0 && parts.every((part) => /^[a-zA-Z0-9_-]{1,64}$/.test(part) && !FORBIDDEN_SEGMENTS.has(part))
    ? parts : null;
}

function setPath(target, path, value) {
  const parts = safePath(path);
  if (!parts) return false;
  let current = target;
  for (const part of parts.slice(0, -1)) {
    if (!isRecord(current[part])) current[part] = {};
    current = current[part];
  }
  current[parts[parts.length - 1]] = value;
  return true;
}

function getPath(target, path) {
  const parts = safePath(path);
  if (!parts) return undefined;
  let current = target;
  for (const part of parts) {
    if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

function fieldPathForPayload(rawField, triggerId) {
  let field = String(rawField || "").trim();
  const wrapped = field.match(/^\{\{([^{}]+)\}\}$/);
  if (wrapped) field = wrapped[1];
  const parts = field.split(".");
  if (parts[0] === triggerId) parts.shift();
  if (parts[0] === "payload") parts.shift();
  return parts.join(".");
}

function mockConditionValue(node) {
  const settings = node.settings || {};
  const operator = String(settings.operator || "equals");
  const expected = settings.value ?? "qualified";
  const numeric = Number(expected);
  switch (operator) {
    case "is_empty": return "";
    case "exists":
    case "is_set": return true;
    case "not_equals": return expected === "__rexnora_mock_other__" ? "__rexnora_mock_different__" : "__rexnora_mock_other__";
    case "greater_than": return Number.isFinite(numeric) ? numeric + 1 : 1;
    case "greater_or_equal": return Number.isFinite(numeric) ? numeric : 1;
    case "less_than": return Number.isFinite(numeric) ? numeric - 1 : -1;
    case "less_or_equal": return Number.isFinite(numeric) ? numeric : -1;
    case "contains": return String(expected);
    case "equals":
    default: return expected;
  }
}

function createMockLeadInput(definition) {
  const payload = {
    name: "Rexnora Demo Lead",
    email: "demo.lead@example.test",
    phone: "+2348012345678",
    status: "qualified",
    score: 87,
    budget: 25000000,
    location: "Abuja",
    source: "website",
    consent: true,
    message: "Interested in viewing a property this week.",
    lead: {
      name: "Rexnora Demo Lead",
      email: "demo.lead@example.test",
      phone: "+2348012345678",
      status: "qualified",
      score: 87,
      budget: 25000000,
      location: "Abuja",
      source: "website",
      consent: true,
    },
  };
  const trigger = (definition?.nodes || []).find((node) => node.type === "trigger");
  const triggerId = trigger?.id || "trigger-1";

  for (const node of definition?.nodes || []) {
    if (node.type !== "condition") continue;
    const path = fieldPathForPayload(node.settings?.field, triggerId);
    if (path) setPath(payload, path, mockConditionValue(node));
  }
  return payload;
}

function operationForNode(node, catalog) {
  const nodeId = node.registryNodeId || (
    node.type === "trigger" ? "manual" :
      node.settings?.provider === "email" ? "email" :
      node.settings?.provider === "slack" ? "slack" :
      node.settings?.provider === "openai" ? "openai" :
      node.settings?.provider === "gemini" ? "gemini" : "internal"
  );
  const operationId = node.registryOperationId || (
    node.type === "trigger" ? "start" :
      node.settings?.provider === "email" ? "send_email" :
      node.settings?.provider === "slack" ? "send_message" :
      node.settings?.provider === "openai" || node.settings?.provider === "gemini" ? "generate_text" : "create_task"
  );
  const app = (catalog || []).find((item) => item.id === nodeId);
  const operations = app ? (node.type === "trigger" ? app.triggers : app.actions) : [];
  return {
    nodeId,
    operationId,
    operation: (operations || []).find((item) => item.id === operationId),
  };
}

function walkStrings(value, visit, path = "") {
  if (typeof value === "string") {
    visit(value, path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkStrings(item, visit, path + "[" + index + "]"));
    return;
  }
  if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) walkStrings(item, visit, path ? path + "." + key : key);
  }
}

function schemaHasPath(schema, pathParts) {
  let current = schema;
  for (const part of pathParts) {
    if (!isRecord(current) || !isRecord(current.properties) || !Object.prototype.hasOwnProperty.call(current.properties, part)) return false;
    current = current.properties[part];
  }
  return true;
}

function validateVariableReferences(definition, mockInput, catalog = []) {
  const nodes = definition?.nodes || [];
  const nodeIds = new Set(nodes.map((node) => node.id));
  const ancestorIdsByNode = new Map(nodes.map((node) => [node.id, new Set()]));
  const incoming = new Map(nodes.map((node) => [node.id, []]));
  for (const edge of definition?.edges || []) {
    if (nodeIds.has(edge.source) && nodeIds.has(edge.target)) incoming.get(edge.target).push(edge.source);
  }
  for (const node of nodes) {
    const ancestors = ancestorIdsByNode.get(node.id);
    const stack = [...incoming.get(node.id)];
    while (stack.length) {
      const sourceId = stack.pop();
      if (ancestors.has(sourceId)) continue;
      ancestors.add(sourceId);
      stack.push(...(incoming.get(sourceId) || []));
    }
  }
  const issues = [];
  const trigger = nodes.find((node) => node.type === "trigger");
  const triggerId = trigger?.id;

  for (const node of nodes) {
    const values = [];
    if (node.registryInput) values.push(["registryInput", node.registryInput]);
    if (node.type === "condition" && node.settings?.field) values.push(["condition.field", node.settings.field]);
    for (const [label, value] of values) {
      walkStrings(value, (raw, propertyPath) => {
        const matches = [...raw.matchAll(VARIABLE_PATTERN)];
        if (raw.includes("{{") && matches.length === 0) {
          issues.push({ nodeId: node.id, field: propertyPath || label, message: "Variable expression is malformed. Use {{stepId.outputField}}." });
          return;
        }
        for (const match of matches) {
          const parts = safePath(match[1]);
          if (!parts || parts.length < 2) {
            issues.push({ nodeId: node.id, field: propertyPath || label, message: "Variable path is invalid or uses a forbidden property." });
            continue;
          }
          const sourceId = parts[0];
          if (!nodeIds.has(sourceId)) {
            issues.push({ nodeId: node.id, field: propertyPath || label, message: "Variable refers to unknown step '" + sourceId + "'." });
            continue;
          }
          if (!ancestorIdsByNode.get(node.id)?.has(sourceId)) {
            issues.push({ nodeId: node.id, field: propertyPath || label, message: "Variable must reference an upstream connected step, not '" + sourceId + "'." });
            continue;
          }
          const sourceNode = nodes.find((item) => item.id === sourceId);
          if (!sourceNode) continue;
          if (sourceId === triggerId && parts[1] === "payload") {
            const payloadPath = parts.slice(2).join(".");
            const mockValue = getPath(mockInput, payloadPath);
            if (mockValue === undefined) {
              issues.push({ nodeId: node.id, field: propertyPath || label, message: "Mock lead data does not provide '" + payloadPath + "'." });
            }
          } else {
            let outputSchema = null;
            if (sourceNode.type === "condition") {
              outputSchema = { properties: { matched: {}, route: {} } };
            } else {
              const selectedSource = operationForNode(sourceNode, catalog);
              outputSchema = selectedSource.operation?.outputSchema || null;
            }
            if (outputSchema && !schemaHasPath(outputSchema, parts.slice(1))) {
              issues.push({
                nodeId: node.id,
                field: propertyPath || label,
                message: "Step '" + sourceId + "' does not provide output '" + parts.slice(1).join(".") + "'. Choose an output from that step.",
              });
            }
          }
        }
      });
    }
  }
  return issues;
}

function validateRequiredValue(value, schema, nodeId, fieldName, issues) {
  const label = schema?.title || fieldName;
  if (value === undefined || value === null || value === "") {
    issues.push({ nodeId, field: fieldName, message: label + " is required." });
    return;
  }
  const isTemplate = typeof value === "string" && /\{\{[^{}]+\}\}/.test(value);
  if (isTemplate) return;
  const type = schema?.type;
  let normalized = value;
  if ((type === "object" || type === "array") && typeof value === "string") {
    try { normalized = JSON.parse(value); } catch {
      issues.push({ nodeId, field: fieldName, message: label + " must contain valid JSON " + type + " data." });
      return;
    }
  }
  if ((type === "string" && typeof normalized !== "string") ||
      ((type === "number" || type === "integer") && (typeof normalized !== "number" || !Number.isFinite(normalized) || (type === "integer" && !Number.isInteger(normalized)))) ||
      (type === "boolean" && typeof normalized !== "boolean") ||
      (type === "object" && !isRecord(normalized)) ||
      (type === "array" && !Array.isArray(normalized))) {
    issues.push({ nodeId, field: fieldName, message: label + " must be a valid " + type + "." });
    return;
  }
  if (typeof normalized === "string" && type === "string" && !normalized.trim()) {
    issues.push({ nodeId, field: fieldName, message: label + " cannot be blank." });
  }
  if (Array.isArray(schema?.enum) && !schema.enum.some((item) => item === normalized)) {
    issues.push({ nodeId, field: fieldName, message: label + " must be one of the available options." });
  }
  if (schema?.format === "email" && typeof normalized === "string" &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    issues.push({ nodeId, field: fieldName, message: label + " must be a valid email address or a mapped variable." });
  }
}

function validateWorkflowForMockTest(definition, catalog, mockInput) {
  const issues = [];
  const nodes = definition?.nodes || [];
  if (!nodes.length) issues.push({ nodeId: "workflow", field: "nodes", message: "Add a trigger before testing." });
  const triggers = nodes.filter((node) => node.type === "trigger");
  if (triggers.length !== 1) issues.push({ nodeId: "workflow", field: "trigger", message: "A workflow must have exactly one trigger." });
  if (triggers.length === 1 && operationForNode(triggers[0], catalog).nodeId === "schedule") {
    issues.push({
      nodeId: triggers[0].id,
      field: "trigger",
      message: "Mock lead testing requires a Manual or Webhook trigger. Scheduled triggers do not accept a lead payload in the current dry-run input contract.",
    });
  }

  for (const node of nodes) {
    if (node.type === "condition") {
      const field = String(node.settings?.field || "").trim();
      const operator = String(node.settings?.operator || "equals");
      if (!field) issues.push({ nodeId: node.id, field: "condition.field", message: "Choose the field this condition should evaluate." });
      if (!["equals", "not_equals", "contains", "greater_than", "greater_or_equal", "less_than", "less_or_equal", "is_set", "exists", "is_empty"].includes(operator)) {
        issues.push({ nodeId: node.id, field: "condition.operator", message: "Choose a supported comparison operator." });
      }
      const compareValue = String(node.settings?.value ?? "").trim();
      if (!["is_set", "exists", "is_empty"].includes(operator) && compareValue === "") {
        issues.push({ nodeId: node.id, field: "condition.value", message: "Enter the value this condition should compare against." });
      }
      if (["greater_than", "greater_or_equal", "less_than", "less_or_equal"].includes(operator) &&
          compareValue !== "" && !Number.isFinite(Number(compareValue))) {
        issues.push({ nodeId: node.id, field: "condition.value", message: "Enter a valid numeric comparison value." });
      }
      if (field && !field.includes("{{")) {
        const triggerId = nodes.find((item) => item.type === "trigger")?.id || "trigger-1";
        const payloadPath = fieldPathForPayload(field, triggerId);
        if (payloadPath && getPath(mockInput || {}, payloadPath) === undefined) {
          issues.push({ nodeId: node.id, field: "condition.field", message: "Mock lead data does not provide the condition field '" + payloadPath + "'." });
        }
      }
      const outgoing = (definition.edges || []).filter((edge) => edge.source === node.id);
      if (
        outgoing.length !== 2 ||
        outgoing.filter((edge) => edge.label === "true").length !== 1 ||
        outgoing.filter((edge) => edge.label === "false").length !== 1
      ) {
        issues.push({ nodeId: node.id, field: "condition.branches", message: "Connect exactly one True path and one False path." });
      }
      continue;
    }
    if (node.type !== "trigger" && node.type !== "action") continue;
    const selected = operationForNode(node, catalog);
    if (!selected.operation) {
      issues.push({ nodeId: node.id, field: "operation", message: "Choose a registered " + node.type + " operation." });
      continue;
    }
    const input = node.registryInput || {};
    const schema = selected.operation.inputSchema || {};
    const properties = schema.properties || {};
    const requiredFields = new Set(schema.required || []);
    for (const [fieldName, fieldSchema] of Object.entries(properties)) {
      const value = input[fieldName];
      if (requiredFields.has(fieldName) || (value !== undefined && value !== null && value !== "")) {
        validateRequiredValue(value, fieldSchema, node.id, fieldName, issues);
      }
    }
    for (const fieldName of Object.keys(input)) {
      if (!Object.prototype.hasOwnProperty.call(properties, fieldName)) {
        issues.push({ nodeId: node.id, field: fieldName, message: "This input is not part of the selected registered operation. Remove it or select a compatible operation." });
      }
    }
  }

  issues.push(...validateVariableReferences(definition, mockInput || {}, catalog));
  return issues;
}

function resolveMockTemplate(value, triggerId, mockInput, unresolved) {
  if (typeof value !== "string") return value;
  return value.replace(VARIABLE_PATTERN, (_match, expression) => {
    const parts = safePath(expression);
    if (!parts || parts.length < 2) {
      unresolved.push(expression);
      return "[unresolved variable]";
    }
    if (parts[0] === triggerId && parts[1] === "payload") {
      const result = getPath(mockInput, parts.slice(2).join("."));
      if (result !== undefined) return typeof result === "string" ? result : JSON.stringify(result);
    }
    unresolved.push(expression);
    return "[unresolved: " + expression + "]";
  });
}

function buildEmailDraftPreviews(definition, mockInput) {
  const trigger = (definition?.nodes || []).find((node) => node.type === "trigger");
  const triggerId = trigger?.id || "trigger-1";
  const previews = [];
  for (const node of definition?.nodes || []) {
    if (node.type !== "action" || node.registryNodeId !== "email" || node.registryOperationId !== "send_email") continue;
    const source = node.registryInput || {};
    const unresolved = [];
    previews.push({
      nodeId: node.id,
      to: resolveMockTemplate(source.to ?? "", triggerId, mockInput, unresolved),
      subject: resolveMockTemplate(source.subject ?? "", triggerId, mockInput, unresolved),
      text: resolveMockTemplate(source.text ?? "", triggerId, mockInput, unresolved),
      unresolved: [...new Set(unresolved)],
    });
  }
  return previews;
}

module.exports = {
  createMockLeadInput,
  validateWorkflowForMockTest,
  validateVariableReferences,
  buildEmailDraftPreviews,
};