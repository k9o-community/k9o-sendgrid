/**
 * SENDGRID_* extension error codes (extension-emitted errors live in the extension's own namespace, SCREAMING_SNAKE slug prefix).
 *
 * Only the codes the code can tell from the HTTP status alone are kept. A daily-quota 429 cannot be told from a rate 429 without
 * reading SendGrid's text, so there is no quota code, and the template, sender and suppressed codes that matched SendGrid's message
 * text are gone: a 400 is `K9O_VALIDATION_ERROR` with fixed text.
 *
 * Platform errors (`K9O_VALIDATION_ERROR`, `K9O_STATE_CONFLICT`, `K9O_UPSTREAM_UNAVAILABLE`, `K9O_FEATURE_DISABLED`, `K9O_RATE_LIMITED`)
 * are the platform's and are not redeclared here.
 */

export const SENDGRID_ERROR_CODE = {
  /** SendGrid answered 429. */
  API_RATE_LIMITED: "SENDGRID_API_RATE_LIMITED",
} as const;

export type SendgridErrorCode = (typeof SENDGRID_ERROR_CODE)[keyof typeof SENDGRID_ERROR_CODE];

/** HTTP status mapping. */
export const SENDGRID_ERROR_HTTP_STATUS: Record<SendgridErrorCode, number> = {
  SENDGRID_API_RATE_LIMITED: 503,
};
