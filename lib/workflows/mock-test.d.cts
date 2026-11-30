type MockNode = {
  id: string;
  type: "trigger" | "action" | "condition";
  title?: string;
  settings?: Record<string, string | undefined>;
  registryNodeId?: string;
  registryOperationId?: string;
  registryInput?: Record<string, unknown>;
};
type MockEdge = {
  id: string;
  source: string;
  target: string;
  label: "true" | "false" | "next";
};
type MockWorkflowDefinition = {
  nodes?: MockNode[];
  edges?: MockEdge[];
};
type MockCatalogField = {
  type?: string;
  format?: string;
  title?: string;
  description?: string;
  enum?: unknown[];
};
type MockCatalogOperation = {
  id: string;
  inputSchema?: {
    properties?: Record<string, MockCatalogField>;
    required?: string[];
  };
  outputSchema?: { properties?: Record<string, unknown> };
};
type MockCatalogNode = {
  id: string;
  triggers?: MockCatalogOperation[];
  actions?: MockCatalogOperation[];
};
declare const mockTest: {
  createMockLeadInput(definition: MockWorkflowDefinition): Record<string, unknown>;
  validateWorkflowForMockTest(
    definition: MockWorkflowDefinition,
    catalog: MockCatalogNode[],
    mockInput: Record<string, unknown>,
  ): Array<{ nodeId: string; field: string; message: string }>;
  validateVariableReferences(
    definition: MockWorkflowDefinition,
    mockInput: Record<string, unknown>,
    catalog?: MockCatalogNode[],
  ): Array<{ nodeId: string; field: string; message: string }>;
  buildEmailDraftPreviews(
    definition: MockWorkflowDefinition,
    mockInput: Record<string, unknown>,
  ): Array<{ nodeId: string; to: string; subject: string; text: string; unresolved: string[] }>;
};
export = mockTest;