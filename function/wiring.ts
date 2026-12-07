/**
 * k9o-sendgrid: the production dependencies of the send path (src/send.ts) and the direct routes (src/routes.ts).
 *
 * Calls to SendGrid go through `k9o.credentials.send` on the `sendgrid-api` role: core adds the credential. The install's settings
 * are read per request from the install's own config route with the dispatch's plugin token (function/config-reader.ts); when
 * they cannot be read the call refuses. A request body never supplies one.
 */
import type { DispatchContext, ExtensionClient } from "@k9o/extension-runtime";
import { emitOutboundCall } from "../src/audit.ts";
import { credentialsFetch, type CredentialsClient } from "../src/credentials.ts";
import type { DepsFor } from "../src/routes.ts";
import type { SendDeps, SendTables } from "../src/send.ts";
import type { SettingsReader } from "../src/settings.ts";
import { configSettingsReader, type FetchFn } from "./config-reader.ts";

export type SettingsFor = (ctx: DispatchContext) => SettingsReader;

export const defaultSettingsFor = (extensionSlug: string, fetchFn?: FetchFn): SettingsFor => (ctx) =>
  configSettingsReader(
    {
      baseUrl: ctx.client.baseUrl ?? "",
      projectSlug: ctx.client.projectSlug ?? "",
      extensionSlug: ctx.client.extensionSlug ?? extensionSlug,
      pluginToken: ctx.client.pluginToken ?? "",
    },
    fetchFn,
  );

export function routeDepsFor(settingsFor: SettingsFor = defaultSettingsFor("sendgrid")): DepsFor {
  return (ctx) => ({ settings: settingsFor(ctx) });
}

export function sendDepsFor(client: ExtensionClient, ctx: DispatchContext, settingsFor: SettingsFor = defaultSettingsFor("sendgrid")): SendDeps {
  return {
    fetch: credentialsFetch((client as unknown as { credentials: CredentialsClient }).credentials),
    tables: client.tables as unknown as SendTables,
    settings: settingsFor(ctx),
    audit: (e) => emitOutboundCall(client.audit, e),
  };
}
