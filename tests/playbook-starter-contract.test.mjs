import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const playbookPage = readFileSync(new URL("../app/dashboard/playbooks/new/page.tsx", import.meta.url), "utf8");
const generationRoute = readFileSync(new URL("../app/api/ai/generate-workflow/route.ts", import.meta.url), "utf8");
const playbookStyles = readFileSync(new URL("../app/dashboard/playbooks/playbooks.css", import.meta.url), "utf8");
const conditionOperators = readFileSync(new URL("../lib/workflows/condition-operators.cjs", import.meta.url), "utf8");
const registryBuilder = readFileSync(new URL("../lib/workflows/build-registry-steps.ts", import.meta.url), "utf8");

test("real-estate Playbook outcome remains limited to 240 characters and sends no inline technical prompt", () => {
  assert.match(playbookPage, /maxLength=\{240\}/);
  assert.match(playbookPage, /generateDraft\(outcome\.trim\(\), crmProvider\)/);
  assert.match(playbookPage, /prompt:\s*prompt\.trim\(\),\s*starterType:\s*"real_estate",\s*crmProvider:\s*selectedCrmProvider,/);
  assert.doesNotMatch(playbookPage, /const prompt = \[/);
});

test("generation API applies the 240-character real-estate limit and preserves the generic limit", () => {
  assert.match(generationRoute, /const MAX_REAL_ESTATE_OUTCOME_LENGTH = 240;/);
  assert.match(generationRoute, /starterType === "real_estate" \? MAX_REAL_ESTATE_OUTCOME_LENGTH : MAX_PROMPT_LENGTH/);
  assert.match(generationRoute, /Keep the business outcome to \$\{MAX_REAL_ESTATE_OUTCOME_LENGTH\} characters or fewer\./);
  assert.match(generationRoute, /Keep the description to \$\{MAX_PROMPT_LENGTH\} characters or fewer\./);
});

test("Playbook panel headings explicitly reset inherited global letter spacing", () => {
  const headingRule = playbookStyles.match(/\.playbook-panel-heading h2,\.playbook-panel-heading h3\{[^}]*\}/)?.[0];
  assert.ok(headingRule, "Expected a local Playbook panel heading rule.");
  assert.match(headingRule, /letter-spacing:\s*normal/);
});

test("real-estate starter keeps WhatsApp optional and reports the exact missing contract parts", () => {
  const requiredStart = playbookPage.indexOf("const requiredActionsPresent =");
  const requiredEnd = playbookPage.indexOf(";", requiredStart);
  assert.ok(requiredStart >= 0 && requiredEnd > requiredStart, "Expected a required-action contract block.");
  const requiredBlock = playbookPage.slice(requiredStart, requiredEnd);
  assert.doesNotMatch(requiredBlock, /whatsapp_business/);
  assert.ok(playbookPage.includes("const optionalWhatsAppValid = whatsappSteps.length === 0"));
  assert.ok(playbookPage.includes("const missingRequirements: string[] = []"));
  assert.ok(playbookPage.includes("WhatsApp is optional"));
});


test("real-estate generated IF operators are normalized to the same registered execution contract", () => {
  assert.match(generationRoute, /conditionOperatorToSetting\(step\.input\.operator\)/);
  assert.match(generationRoute, /conditionValueToSetting\(step\.input\.compareTo\)/);
  assert.match(generationRoute, /registryInput: step\.input/);
  assert.match(conditionOperators, /is_set:\s*"exists"/);
  assert.match(conditionOperators, /greater_or_equal:\s*"greater_or_equal"/);
  assert.match(conditionOperators, /less_or_equal:\s*"less_or_equal"/);
  assert.match(registryBuilder, /normalizeConditionOperator\(rawOperator\)/);
  assert.match(registryBuilder, /registeredInputMatchesSettings/);
  assert.match(registryBuilder, /conditionValueToSetting\(registeredInput\.compareTo\)/);
});

test("real-estate Playbook generation remains an unsaved draft and includes its registered steps", () => {
  assert.match(playbookPage, /setDraft\(generated\)/);
  assert.match(playbookPage, /status: "draft"/);
  assert.match(playbookPage, /registrySteps: draft\.registrySteps/);
  assert.match(playbookPage, /No Playbook draft was saved/);
  assert.doesNotMatch(playbookPage, /status:\s*"active"/);
});
