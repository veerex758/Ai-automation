export type AgentToolDefinition = {
  id: string;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

/** Canonical read-only tools exposed to workspace agents and their quality benchmarks. */
const definitions: AgentToolDefinition[] = [
  {
    id: "workflow.list",
    name: "workflow_list",
    description: "List workflows in the current workspace. Read-only.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        status: { type: "string", enum: ["draft", "active", "paused", "archived"], description: "Optional workflow status filter." },
      },
    },
  },
  {
    id: "workflow.get",
    name: "workflow_get",
    description: "Read one workflow in the current workspace by its UUID. Read-only.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: { workflow_id: { type: "string", description: "Workflow UUID." } },
      required: ["workflow_id"],
    },
  },
  {
    id: "integrations.list",
    name: "integration_list",
    description: "List connected integrations and verification status for the current workspace. Never returns credentials or tokens.",
    parameters: { type: "object", additionalProperties: false, properties: {} },
  },
];

const byId = new Map(definitions.map((tool) => [tool.id, tool]));
const byName = new Map(definitions.map((tool) => [tool.name, tool]));

export function getAgentTools(ids: string[]): AgentToolDefinition[] {
  const selected = [...new Set(ids)];
  const unknown = selected.filter((id) => !byId.has(id));
  if (unknown.length) throw new Error("AGENT_TOOL_NOT_ALLOWED");
  return selected.map((id) => byId.get(id)!);
}

export function getAgentToolByName(name: string): AgentToolDefinition | undefined {
  return byName.get(name);
}
