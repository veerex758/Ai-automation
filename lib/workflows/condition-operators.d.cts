export const conditionOperators: Readonly<Record<string, string>>;
export function normalizeConditionOperator(value: unknown): string | null;
export function conditionOperatorToSetting(value: unknown): string | null;
export function isConditionSettingOperator(value: unknown): boolean;
export function conditionRequiresComparisonValue(value: unknown): boolean;
export function conditionValueToSetting(value: unknown): string;
