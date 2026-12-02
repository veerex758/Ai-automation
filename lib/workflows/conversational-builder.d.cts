type ClarificationQuestion = { id: string; question: string; hint: string };
type AnalysisArgs = {
  registrySteps: Array<{ id: string; nodeId: string; operationId: string; kind: "trigger" | "action"; input: Record<string, unknown> }>;
  registryNodes: Array<Record<string, unknown>>;
  integrations: Array<Record<string, unknown>>;
  googleConnections: Array<Record<string, unknown>>;
  workspaceConnectionsAvailable: boolean;
  googleConnectionsAvailable: boolean;
};
declare const builderUtils: {
  getClarificationQuestions(prompt: string): ClarificationQuestion[];
  analyzeDraftRequirements(args: AnalysisArgs): {
    missingConnections: Array<{ provider: string; nodeId: string; name: string }>;
    missingVariables: Array<{ stepId: string; nodeId: string; operationId: string; field: string; label: string; required: boolean }>;
    connectionStatusAvailable: boolean;
  };
  createDraftSavePayload(args: {
    name: string; description: string; definition: Record<string, unknown>;
    registrySteps: Array<Record<string, unknown>>;
  }): { name: string; description: string; status: "draft"; definition: Record<string, unknown>; registrySteps: Array<Record<string, unknown>> };
};
export = builderUtils;
