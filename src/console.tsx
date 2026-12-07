/**
 * sendgrid: Console UI, served as an iframe from the extension's static bundle (`iframe/console/index.html`).
 *
 * Two views, chosen from the `route` the Console sends in its host context (the tail after /extensions/<slug>/):
 *   install                         -> InstallWizard          (how the install is connected: nothing is entered here)
 *   accounts/:account_id/state       -> AccountStateDashboard  (also the default for an empty or unknown route)
 *
 * The look is the Console's (src/ui: tokens, Button, Pill, Panel, Stat, EmptyState). Calls to this extension's
 * API go through the Console (`host.api`), which makes them as the operator; the iframe holds no token. Outcomes of an
 * action are Console toasts; what stays true on the page is shown in the page.
 */

import { useCallback, useEffect, useState, type FC } from "react";
import { ApiError, type Host } from "./ui/host.ts";
import { Button, EmptyState, Loading, Notice, PageHeader, Panel, Pill, Stat, type PillVariant } from "./ui/kit.tsx";

export type ConsoleRouteProps = {
  host: Host;
  params: Record<string, string>;
  searchParams: URLSearchParams;
};

type ConsoleRouteMap = Record<string, FC<ConsoleRouteProps>>;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// Connect
// ---------------------------------------------------------------------------

/** The connection page. The SendGrid key is bound in the Console, never entered here; this page reads and writes nothing. */
const InstallWizard: FC<ConsoleRouteProps> = () => (
  <main className="k9o-page k9o-page--narrow">
    <PageHeader
      title="Connect SendGrid"
      sub="Send email through your SendGrid account and record delivery events in this project."
    />
    <Panel>
      <div className="k9o-stack">
        <ul className="k9o-list">
          <li>Bind a SendGrid API key to this install in the Console. Use a restricted key that can send mail and read verified senders and authenticated domains.</li>
          <li>Set the Email From address in the install settings. It is checked against your SendGrid account when you save it.</li>
          <li>Turn on Email sending in the install settings when you want email to go out. It is off until you do.</li>
          <li>Delivery events arrive through the SendGrid Event Webhook, which the platform verifies before they are recorded.</li>
        </ul>
        <p className="k9o-page-sub">Delivery counts are on the account state page.</p>
      </div>
    </Panel>
  </main>
);

// ---------------------------------------------------------------------------
// Account state
// ---------------------------------------------------------------------------

type BackfillStatus = "idle" | "queued" | "running" | "completed" | "failed";

export type SuppressionCounts = {
  bounce: number;
  unsubscribe: number;
  spam_report: number;
};

export type EngagementSummary = {
  total_messages: number;
  total_delivered: number;
  total_opened: number;
  total_clicked: number;
  total_bounced: number;
  total_unsubscribed: number;
};

/** The backfill pill for a status, or none when the state route reports no backfill (it omits the field). */
export function _backfillPill(status: BackfillStatus | undefined): { variant: PillVariant; label: string } | null {
  if (!status) return null;
  return BACKFILL_PILL[status] ?? { variant: "default" as PillVariant, label: `Backfill ${status}` };
}

export type AccountSyncState = {
  account_id: string;
  installed_at: number;
  last_event_at: number | null;
  total_events_seen: number;
  /** Absent while nothing runs or records a backfill (the state route omits these three). */
  backfillStatus?: BackfillStatus;
  backfillEventsProcessed?: number;
  backfillLastCursor?: string | null;
};

export type AccountStateData = {
  sync_state: AccountSyncState;
  engagement: EngagementSummary;
  suppressions: SuppressionCounts;
};

type DashboardState =
  | { status: "loading" }
  | { status: "loaded"; data: AccountStateData; rateLimited?: { resetAt?: string | undefined }; quotaExceeded?: boolean }
  | { status: "error"; message: string };

const BACKFILL_PILL: Record<BackfillStatus, { variant: PillVariant; label: string }> = {
  idle: { variant: "default", label: "Backfill idle" },
  queued: { variant: "info", label: "Backfill queued" },
  running: { variant: "primary", label: "Backfill running" },
  completed: { variant: "success", label: "Backfill completed" },
  failed: { variant: "danger", label: "Backfill failed" },
};

export function _fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  return new Date(ms).toLocaleString();
}

const num = (n: number): string => n.toLocaleString();

/** The time SendGrid says the rate limit resets, from a 503 answer's error context. */
export function _retryAfter(e: ApiError): string | undefined {
  const ctx = e.context as { retryAfter?: unknown } | null | undefined;
  return typeof ctx?.retryAfter === "string" && ctx.retryAfter ? ctx.retryAfter : undefined;
}

const CountTable: FC<{ head: string; rows: [string, number][] }> = ({ head, rows }) => (
  <table className="k9o-table">
    <thead>
      <tr>
        <th scope="col">{head}</th>
        <th scope="col" className="k9o-num">Total</th>
      </tr>
    </thead>
    <tbody>
      {rows.map(([label, n]) => (
        <tr key={label}>
          <td className="k9o-primary">{label}</td>
          <td className="k9o-num">{num(n)}</td>
        </tr>
      ))}
    </tbody>
  </table>
);

/** True when no account id is selected: the dashboard must make no API call and show the empty state. */
export function _needsSelection(id: string | undefined): boolean {
  return !id || id.trim() === "";
}

const AccountStateDashboard: FC<ConsoleRouteProps> = ({ host, params }) => {
  const accountId = params["account_id"] ?? "";
  const [dash, setDash] = useState<DashboardState>({ status: "loading" });
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (_needsSelection(accountId)) return;
    setRefreshing(true);
    try {
      const r = await host.api<AccountStateData>("GET", `/state?account_id=${encodeURIComponent(accountId)}`);
      setDash({ status: "loaded", data: r.data });
    } catch (e) {
      if (e instanceof ApiError && e.status === 503) {
        const resetAt = _retryAfter(e);
        setDash((prev) =>
          prev.status === "loaded"
            ? { ...prev, rateLimited: { resetAt } }
            : { status: "error", message: `SendGrid is rate-limiting requests. ${resetAt ? `Retry after ${resetAt}.` : "Try again shortly."}` },
        );
      } else if (e instanceof ApiError && e.status === 429) {
        setDash((prev) =>
          prev.status === "loaded" ? { ...prev, quotaExceeded: true } : { status: "error", message: "The daily send quota is used up." },
        );
      } else {
        setDash({ status: "error", message: errorText(e) });
      }
    } finally {
      setRefreshing(false);
    }
  }, [host, accountId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Refresh every 30 s while a backfill is queued or running.
  useEffect(() => {
    const id = setInterval(() => {
      if (dash.status === "loaded" && (dash.data.sync_state.backfillStatus === "running" || dash.data.sync_state.backfillStatus === "queued")) void load();
    }, 30_000);
    return () => clearInterval(id);
  }, [dash, load]);

  const d = dash.status === "loaded" ? dash.data : null;
  const bfStatus = d?.sync_state.backfillStatus;
  const backfill = _backfillPill(bfStatus);

  if (_needsSelection(accountId)) {
    return (
      <main className="k9o-page">
        <PageHeader title="Account state" />
        <EmptyState title="No account selected" description="Open one from the Console to see its sync state." />
      </main>
    );
  }

  return (
    <main className="k9o-page">
      <PageHeader
        title="Account state"
        sub={<>Account <code>{accountId}</code></>}
        actions={<Button variant="secondary" loading={refreshing} onClick={load}>Refresh</Button>}
      />

      {dash.status === "error" && <Notice variant="danger" title="Couldn't load the account state">{dash.message}</Notice>}
      {dash.status === "loading" && <Loading>Loading account state…</Loading>}

      {dash.status === "loaded" && dash.rateLimited && (
        <Notice variant="warning" title="SendGrid is rate-limiting requests">
          {dash.rateLimited.resetAt ? `The limit resets at ${dash.rateLimited.resetAt}.` : "Try again shortly."} The figures below are from the last successful load.
        </Notice>
      )}
      {dash.status === "loaded" && dash.quotaExceeded && (
        <Notice variant="warning" title="Daily send quota used up">
          The SendGrid plan's daily send limit has been reached. Outbound sends are blocked until the quota resets.
        </Notice>
      )}

      {d && (
        <>
          {backfill && (
            <div className="k9o-row">
              <Pill variant={backfill.variant}>{backfill.label}</Pill>
            </div>
          )}

          <div className="k9o-stats">
            <Stat text label="Installed" value={_fmtMs(d.sync_state.installed_at)} />
            <Stat text label="Last event" value={_fmtMs(d.sync_state.last_event_at)} />
            <Stat label="Events seen" value={num(d.sync_state.total_events_seen)} />
          </div>

          <Panel title="Engagement" description="Per-message totals rolled up from the events received." flush>
            <CountTable
              head="Measure"
              rows={[
                ["Messages", d.engagement.total_messages],
                ["Delivered", d.engagement.total_delivered],
                ["Opened", d.engagement.total_opened],
                ["Clicked", d.engagement.total_clicked],
                ["Bounced", d.engagement.total_bounced],
                ["Unsubscribed", d.engagement.total_unsubscribed],
              ]}
            />
          </Panel>

          <Panel title="Suppression lists" description="Suppressions mirrored from SendGrid." flush>
            <CountTable
              head="List"
              rows={[
                ["Bounces", d.suppressions.bounce],
                ["Unsubscribes", d.suppressions.unsubscribe],
                ["Spam reports", d.suppressions.spam_report],
              ]}
            />
          </Panel>

          {bfStatus && bfStatus !== "idle" && (
            <Panel title="Backfill progress">
              <div className="k9o-stats">
                <Stat label="Events processed" value={num(d.sync_state.backfillEventsProcessed ?? 0)} />
                <Stat text label="Last cursor" value={d.sync_state.backfillLastCursor ? <code>{d.sync_state.backfillLastCursor}</code> : "—"} />
              </div>
            </Panel>
          )}
        </>
      )}
    </main>
  );
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export const CONSOLE_ROUTES_MAP: ConsoleRouteMap = {
  "/extensions-admin/sendgrid/install": InstallWizard,
  "/extensions-admin/sendgrid/accounts/:account_id/state": AccountStateDashboard,
};

export type ResolvedRoute = { view: "install" | "state"; params: Record<string, string> };

/**
 * Picks the view from the Console's route string. Leading and trailing slashes are ignored. An empty, absent or unknown
 * route is the default screen, the account state dashboard.
 */
export function _resolveRoute(route: string | null | undefined): ResolvedRoute {
  const r = (route ?? "").replace(/^\/+|\/+$/g, "");
  if (r === "install") return { view: "install", params: {} };
  const m = /^accounts\/([^/]+)\/state$/.exec(r);
  if (m) {
    let accountId = m[1] ?? "";
    try {
      accountId = decodeURIComponent(accountId);
    } catch {
      /* keep the raw segment */
    }
    return { view: "state", params: { account_id: accountId } };
  }
  return { view: "state", params: {} };
}

export { InstallWizard, AccountStateDashboard };
export type { BackfillStatus };
