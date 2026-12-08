import test from "node:test";
import assert from "node:assert/strict";
import { businessRequestInputSchema } from "../lib/business-requests/schema";

const base = {
  source: "web_form",
  customerName: "Alex Example",
  email: "alex@example.com",
  contactPreference: "email",
  consentStatus: "unknown",
  requestedService: "hvac",
};

test("accepts a bounded Home Services service request", () => {
  const result = businessRequestInputSchema.parse({
    ...base,
    industry: "home_services",
    requestType: "service_request",
    serviceArea: "Central district",
    requestSummary: "Air conditioner is not cooling.",
  });
  assert.equal(result.industry, "home_services");
  assert.equal(result.urgency, "standard");
});

test("accepts a minimal Private Clinic appointment request", () => {
  const result = businessRequestInputSchema.parse({
    ...base,
    industry: "private_clinic",
    requestedService: "dental",
    requestType: "appointment_request",
    preferredAppointmentAt: "2026-12-18T10:00:00+01:00",
  });
  assert.equal(result.industry, "private_clinic");
});

test("clinic submissions reject free-text clinical notes and unknown fields", () => {
  const result = businessRequestInputSchema.safeParse({
    ...base,
    industry: "private_clinic",
    requestedService: "dental",
    requestType: "appointment_request",
    symptoms: "untrusted free-text health detail",
  });
  assert.equal(result.success, false);
});

test("clinic service category cannot contain free-text clinical information", () => {
  const result = businessRequestInputSchema.safeParse({
    ...base,
    industry: "private_clinic",
    requestedService: "tooth pain and medication",
    requestType: "appointment_request",
  });
  assert.equal(result.success, false);
});

test("clinic requests cannot provide Home Services urgency", () => {
  const result = businessRequestInputSchema.safeParse({
    ...base,
    industry: "private_clinic",
    requestedService: "dental",
    requestType: "appointment_request",
    urgency: "emergency",
  });
  assert.equal(result.success, false);
});

test("clinic submissions cannot use Home Services-only description and location fields", () => {
  const result = businessRequestInputSchema.safeParse({
    ...base,
    industry: "private_clinic",
    requestedService: "physiotherapy",
    requestType: "appointment_request",
    serviceArea: "Area 1",
    requestSummary: "Pain description",
  });
  assert.equal(result.success, false);
});

test("requires at least one reachable contact method", () => {
  const result = businessRequestInputSchema.safeParse({
    industry: "home_services",
    requestType: "callback_request",
    customerName: "Alex Example",
    requestedService: "plumbing",
    contactPreference: "phone",
    consentStatus: "unknown",
  });
  assert.equal(result.success, false);
});

test("contact preference must match available contact details", () => {
  const result = businessRequestInputSchema.safeParse({
    ...base,
    industry: "home_services",
    requestType: "callback_request",
    contactPreference: "whatsapp",
  });
  assert.equal(result.success, false);
});

test("granted consent requires timestamp and exact consent wording", () => {
  const result = businessRequestInputSchema.safeParse({
    ...base,
    industry: "home_services",
    requestType: "service_request",
    consentStatus: "granted",
    consentAt: "2026-12-08T12:00:00Z",
  });
  assert.equal(result.success, false);
});

test("withdrawn consent requires a timestamp", () => {
  const result = businessRequestInputSchema.safeParse({
    ...base,
    industry: "home_services",
    requestType: "callback_request",
    consentStatus: "withdrawn",
  });
  assert.equal(result.success, false);
});

test("industry-specific request types are enforced", () => {
  const result = businessRequestInputSchema.safeParse({
    ...base,
    industry: "private_clinic",
    requestedService: "dental",
    requestType: "estimate_request",
  });
  assert.equal(result.success, false);
});

test("callback requests cannot claim a preferred appointment slot", () => {
  const result = businessRequestInputSchema.safeParse({
    ...base,
    industry: "private_clinic",
    requestedService: "dental",
    requestType: "callback_request",
    preferredAppointmentAt: "2026-12-18T10:00:00Z",
  });
  assert.equal(result.success, false);
});

test("preferred appointment date is clinic-only and timezone-aware", () => {
  const homeRequest = businessRequestInputSchema.safeParse({
    ...base,
    industry: "home_services",
    requestType: "inspection_request",
    preferredAppointmentAt: "2026-12-18T10:00:00Z",
  });
  const clinicRequest = businessRequestInputSchema.safeParse({
    ...base,
    industry: "private_clinic",
    requestedService: "dental",
    requestType: "appointment_request",
    preferredAppointmentAt: "not-a-date",
  });
  assert.equal(homeRequest.success, false);
  assert.equal(clinicRequest.success, false);
});
