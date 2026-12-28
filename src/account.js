/** What a key is, what it may be used for, and what is still missing before an agent can pay. */

import { readFileSync } from "node:fs";

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
export const DASHBOARD_URL = "https://agenticbtc.io/dashboard";

/** Return a function that calls the AgenticBTC API and answers with { status, data }. */
export function createApi(apiUrl, apiKey) {
  return async (path, options = {}) => {
    const response = await fetch(`${apiUrl}${path}`, {
      ...options,
      headers: { "X-API-Key": apiKey, "Content-Type": "application/json", ...options.headers },
    });
    return { status: response.status, data: await response.json() };
  };
}

/** Return the server's own explanation of an error. */
export function reason(data, status) {
  const detail = data?.detail ?? data?.error ?? data?.message;
  return (typeof detail === "string" ? detail : detail?.message) || `The AgenticBTC server answered with an error (${status}).`;
}

const sentence = (text) => (/[.!?]$/.test(text) ? text : `${text}.`);

/**
 * Return why an agent may not work with this account key, or null.
 *
 * An account key has full control, so the owner must allow it in the dashboard first. The hosted
 * connection enforces that and shows the owner that an agent asked, so it is asked here too.
 */
export async function accountKeyRefusal(api) {
  const { status, data } = await api("/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  return status === 200 ? null : reason(data, status);
}

/** Check what really works with this key, and name the next step. Never sends anything. */
export async function checkSetup(api, apiKey) {
  if (!apiKey) return { ready_to_pay: false, next_step: `Add the agent's own key. The owner makes one in the dashboard, under Integrations: ${DASHBOARD_URL}` };
  const { status, data: me } = await api("/api/v1/me");
  if (status !== 200) {
    return { ready_to_pay: false, next_step: `The API key was not accepted: ${sentence(reason(me, status))} The owner can make a new one in the dashboard: ${DASHBOARD_URL}` };
  }
  if (!me.agent_id) {
    return {
      key_type: "account", ready_to_pay: false,
      next_step: "This is an account key. Paying needs an agent's own key: in the dashboard, under Integrations, create an integration key for the wallet and use that one.",
    };
  }
  const [rails, balance, settings] = await Promise.all([
    api("/api/v1/payments/rails"), api("/api/v1/balance"), api(`/api/v1/agents/${me.agent_id}/payment-settings`),
  ]);
  const failed = [rails, balance, settings].find((answer) => answer.status !== 200);
  if (failed) return { key_type: "agent", wallet: me.name, ready_to_pay: false, next_step: `Try again. ${reason(failed.data, failed.status)}` };

  const connected = rails.data.rails.filter((rail) => rail.connected).map((rail) => rail.rail);
  let next = null;
  if (!connected.length) next = "The owner connects Strike, an NWC wallet or Coinbase in the dashboard, under Payment Rails.";
  else if (settings.data.blocked_reason) next = `${sentence(settings.data.blocked_reason)} The owner does this in the dashboard, in the wallet's settings.`;
  else if (!balance.data.balance_sats) next = "The owner allots some sats to this wallet in the dashboard.";
  return {
    key_type: "agent", wallet: me.name, connected_payment_accounts: connected, balance_sats: balance.data.balance_sats,
    ready_to_pay: !next, next_step: next || "Everything is set up. Try estimate_payment, then send_payment.",
  };
}
