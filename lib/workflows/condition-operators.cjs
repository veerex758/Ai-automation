"use strict";

const conditionOperators = Object.freeze({
  equals: "equals",
  not_equals: "not_equals",
  contains: "contains",
  greater_than: "greater_than",
  greater_or_equal: "greater_or_equal",
  less_than: "less_than",
  less_or_equal: "less_or_equal",
  is_set: "exists",
  exists: "exists",
  is_empty: "is_empty",
});

function normalizeConditionOperator(value) {
  if (typeof value !== "string" || !Object.prototype.hasOwnProperty.call(conditionOperators, value)) {
    return null;
  }
  return conditionOperators[value];
}

function conditionOperatorToSetting(value) {
  const normalized = normalizeConditionOperator(value);
  if (!normalized) return null;
  return normalized === "exists" ? "is_set" : normalized;
}

function isConditionSettingOperator(value) {
  return normalizeConditionOperator(value) !== null;
}

function conditionRequiresComparisonValue(value) {
  const normalized = normalizeConditionOperator(value);
  return normalized !== "exists" && normalized !== "is_empty";
}

function conditionValueToSetting(value) {
  if (typeof value === "string") return value;
  const serialized = JSON.stringify(value);
  return serialized === undefined ? "" : serialized;
}

module.exports = {
  conditionOperators,
  normalizeConditionOperator,
  conditionOperatorToSetting,
  isConditionSettingOperator,
  conditionRequiresComparisonValue,
  conditionValueToSetting,
};
