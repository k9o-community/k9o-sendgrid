/**
 * k9o-sendgrid: the audit event for an outbound call, content-free and best effort.
 *
 * One event after each SendGrid call attempt: the route name and the status class (`2xx`, `4xx`, `5xx`, or `unsent` when core
 * wrote no request). Never an address, subject, body, template value or any SendGrid answer. A failed or refused emit never
 * fails the call (the caller swallows it).
 */
import type { ExtensionClient } from "@k9o/extension-runtime";

type AuditNamespace = ExtensionClient["audit"];

export type AuditEvent = { route: string; status_class: string };

export const OUTBOUND_CALL_EVENT = "extension.sendgrid.outbound_call";

/** The closed payload: exactly these keys, nothing else is copied from the event. */
export function outboundCallPayload(e: AuditEvent): Record<string, unknown> {
  return { route: e.route, status_class: e.status_class };
}

export function emitOutboundCall(audit: AuditNamespace, e: AuditEvent): Promise<void> {
  return audit.emit(OUTBOUND_CALL_EVENT, outboundCallPayload(e));
}
