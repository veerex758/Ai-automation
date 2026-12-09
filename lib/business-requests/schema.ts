import { z } from "zod";

const contactFields = {
  source: z.enum(["manual", "web_form", "webhook"]).default("manual"),
  sourceEventId: z.string().trim().min(1).max(200).optional(),
  customerName: z.string().trim().min(1).max(160),
  email: z.string().trim().email().max(254).optional(),
  phone: z.string().trim().min(7).max(40).regex(/^\+?[0-9][0-9() -]{5,38}$/).optional(),
  contactPreference: z.enum(["email", "phone", "whatsapp"]).default("email"),
  consentStatus: z.enum(["unknown", "granted", "withdrawn"]).default("unknown"),
  consentAt: z.string().datetime({ offset: true }).optional(),
  consentText: z.string().trim().min(1).max(500).optional(),
};

function validateCommon(
  value: {
    email?: string;
    phone?: string;
    contactPreference: "email" | "phone" | "whatsapp";
    consentStatus: "unknown" | "granted" | "withdrawn";
    consentAt?: string;
    consentText?: string;
  },
  context: z.RefinementCtx,
) {
  if (!value.email && !value.phone) {
    context.addIssue({ code: "custom", path: ["email"], message: "Provide an email address or phone number." });
  }
  if (value.contactPreference === "email" && !value.email) {
    context.addIssue({ code: "custom", path: ["contactPreference"], message: "Email contact requires an email address." });
  }
  if ((value.contactPreference === "phone" || value.contactPreference === "whatsapp") && !value.phone) {
    context.addIssue({ code: "custom", path: ["contactPreference"], message: "Phone or WhatsApp contact requires a phone number." });
  }
  if (value.consentStatus === "unknown" && (value.consentAt || value.consentText)) {
    context.addIssue({ code: "custom", path: ["consentStatus"], message: "Unknown consent cannot contain a consent record." });
  }
  if (value.consentStatus === "granted" && (!value.consentAt || !value.consentText)) {
    context.addIssue({ code: "custom", path: ["consentStatus"], message: "Granted consent requires its timestamp and exact consent wording." });
  }
  if (value.consentStatus === "withdrawn" && !value.consentAt) {
    context.addIssue({ code: "custom", path: ["consentAt"], message: "Withdrawn consent requires the withdrawal timestamp." });
  }
}

const homeServicesRequestSchema = z.object({
  ...contactFields,
  industry: z.literal("home_services"),
  requestType: z.enum(["service_request", "estimate_request", "inspection_request", "callback_request"]),
  requestedService: z.enum(["hvac", "roofing", "plumbing", "solar"]),
  // A customer-reported routing signal only. "emergency" always requires
  // staff assessment; it is not triage or an authorization to execute.
  urgency: z.enum(["standard", "urgent", "emergency"]).default("standard"),
  serviceArea: z.string().trim().min(1).max(200).optional(),
  requestSummary: z.string().trim().min(1).max(1000).optional(),
  preferredAppointmentAt: z.never().optional(),
}).strict().superRefine(validateCommon);

const privateClinicRequestSchema = z.object({
  ...contactFields,
  industry: z.literal("private_clinic"),
  requestType: z.enum(["appointment_request", "callback_request"]),
  requestedService: z.enum(["dental", "medspa", "physiotherapy", "general_appointment"]),
  preferredAppointmentAt: z.string().datetime({ offset: true }).optional(),
}).strict().superRefine((value, context) => {
  validateCommon(value, context);
  if (value.requestType !== "appointment_request" && value.preferredAppointmentAt) {
    context.addIssue({
      code: "custom",
      path: ["preferredAppointmentAt"],
      message: "Only appointment requests can include a preferred appointment time.",
    });
  }
});

/**
 * Strict common intake contract for the first two Rexnora verticals.
 * It deliberately has no generic notes/raw-payload field: clinic submissions
 * cannot carry symptoms, diagnoses, medication or other free-text clinical data.
 */
export const businessRequestInputSchema = z.discriminatedUnion("industry", [
  homeServicesRequestSchema,
  privateClinicRequestSchema,
]);

export type BusinessRequestInput = z.infer<typeof businessRequestInputSchema>;
