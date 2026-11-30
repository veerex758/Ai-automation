declare const mockTest: {
  createMockLeadInput(definition: {
    nodes?: Array<{
      id: string;
      type: "trigger" | "action" | "condition";
      title?: string;
      settings?: Record<string, string | undefined>;
      registryNodeId?: string;
      registryOperationId?: string;
      registryInput?: Record<string, unknown>;
    }>;
    edges?: Array<{ id: string; source: string; target: string; label: "true" | "false" | "next" }>;
  }): Record<string, unknown>;
  validateWorkflowForMockTest(
    definition: any,
    catalog: any[],
    mockInput: Record<string, unknown>,
  ): Array<{ nodeId: string; field: string; message: string }>;
  validateVariableReferences(
    definition: any,
    mockInput: Record<string, unknown>,
  ): Array<{ nodeId: string; field: string; message: string }>;
  buildEmailDraftPreviews(
    definition: any,
    mockInput: Record<string, unknown>,
  ): Array<{ nodeId: string; to: string; subject: string; text: string; unresolved: string[] }>;
};
export = mockTest;