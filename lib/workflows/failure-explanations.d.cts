declare function extractFailureCode(value: unknown): string | null;
declare function explainWorkflowFailure(...values: unknown[]): {
  title: string;
  summary: string;
  recommendedAction: string;
};
declare const failureExplanations: {
  extractFailureCode: typeof extractFailureCode;
  explainWorkflowFailure: typeof explainWorkflowFailure;
};
export { extractFailureCode, explainWorkflowFailure };
export default failureExplanations;
