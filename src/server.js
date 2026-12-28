#!/usr/bin/env node
/**
 * AgenticBTC MCP Server
 * Lets an AI agent pay and get paid from its own wallet, inside limits its owner sets.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DASHBOARD_URL, VERSION, accountKeyRefusal, checkSetup, createApi, reason } from "./account.js";
import { createPayments, registerPaymentTools } from "./payments.js";

const API_URL = process.env.AGENTICBTC_API_URL || process.env.AGENTBTC_API_URL || "https://agenticbtc.io";
const API_KEY = process.env.AGENTICBTC_API_KEY || process.env.AGENTBTC_API_KEY || "";
const LND_HOST = process.env.AGENTICBTC_LND_HOST || process.env.AGENTBTC_LND_HOST || "";
const LND_MACAROON = process.env.AGENTICBTC_LND_MACAROON || process.env.AGENTBTC_LND_MACAROON || "";
const FIRST_LIMITS = { max_per_tx: 1000, max_daily: 10000, max_monthly: 50000 }; // sats

const server = new McpServer({ name: "agenticbtc", version: VERSION });
const apiCall = createApi(API_URL, API_KEY);
const reply = (value) => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
const failure = (error) => ({ ...reply({ success: false, error }), isError: true });

// Public no-funds Payment Firewall calls intentionally omit account credentials.
// They evaluate caller-supplied data, return download-only evidence, and cannot
// contact a seller, signer, facilitator, wallet, or payment rail.
async function publicFirewallCall(body) {
  const res = await fetch(`${API_URL}/api/public/payment-firewall/evaluate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return { status: res.status, data };
}

/** Call the API, or throw the server's explanation. */
async function ask(path, options) {
  const { status, data } = await apiCall(path, options);
  if (status !== 200 && status !== 201) throw new Error(reason(data, status));
  return data;
}

/** Add a tool that needs a key. An account key works only once the owner has allowed it. */
function accountTool(name, description, schema, run) {
  server.tool(name, description, schema, async (args) => {
    try {
      if (!API_KEY) return failure((await checkSetup(apiCall, API_KEY)).next_step);
      const me = await ask("/api/v1/me");
      const refusal = me.agent_id ? null : await accountKeyRefusal(apiCall);
      return refusal ? failure(refusal) : await run(args, me);
    } catch (e) {
      return failure(e.message);
    }
  });
}

/** Add a tool that changes the account, which an agent's own key can't do. */
function ownerTool(name, description, schema, run) {
  accountTool(name, `${description} (needs an account key that the owner has allowed)`, schema, (args, me) =>
    me.agent_id ? failure("An agent's own key can't do this. The owner does it in the dashboard.") : run(args));
}

/** Return the wallets this key can see: an agent's own, or all of the owner's. */
async function visibleWallets() {
  const balance = await ask("/api/v1/balance");
  return balance.wallets ?? [balance];
}

/** Find a wallet by its ID or exact name. Without either, take the only one. */
async function findWallet(nameOrId) {
  const wallets = await visibleWallets();
  if (!nameOrId && wallets.length === 1) return wallets[0];
  if (!nameOrId) throw new Error("Say which wallet. list_agent_wallets shows them.");
  const found = wallets.filter((wallet) => wallet.agent_id === nameOrId);
  const matches = found.length ? found : wallets.filter((wallet) => wallet.name.toLowerCase() === nameOrId.toLowerCase());
  if (matches.length !== 1) throw new Error(`${matches.length ? "More than one wallet is" : "No wallet is"} called '${nameOrId}'. list_agent_wallets shows their IDs.`);
  return matches[0];
}

accountTool(
  "get_agent_balance",
  "Show what this agent's wallet may spend, in sats",
  { agent_id: z.string().optional().describe("Wallet name or ID. Only needed with an account key") },
  async ({ agent_id }) => {
    const wallet = await findWallet(agent_id);
    return reply({ success: true, agent: wallet.name, agent_id: wallet.agent_id, balance_sats: wallet.balance_sats });
  }
);

accountTool(
  "list_agent_wallets",
  "List the wallets this key can see, with their balances. An agent's own key sees only its own wallet",
  {},
  async () => {
    const wallets = await visibleWallets();
    return reply({ success: true, total_agents: wallets.length, agents: wallets.map(({ agent_id, name, balance_sats }) => ({ id: agent_id, name, balance_sats })) });
  }
);

ownerTool(
  "create_agent_wallet",
  "Create a wallet for an AI agent. Returns its ID and its own key",
  { agent_name: z.string().describe("Name for the agent wallet") },
  async ({ agent_name }) => {
    const wallet = await ask("/api/v1/agents", { method: "POST", body: JSON.stringify({ name: agent_name }) });
    return reply({ success: true, agent_id: wallet.id, api_key: wallet.api_key, message: "Keep the agent's key somewhere safe. It cannot be shown again." });
  }
);

ownerTool(
  "delete_agent_wallet",
  "Delete an agent wallet. This can't be undone, and its key stops working",
  { agent: z.string().describe("Exact name or ID of the wallet to delete") },
  async ({ agent }) => {
    const wallet = await findWallet(agent);
    await ask(`/api/v1/agents/${encodeURIComponent(wallet.agent_id)}`, { method: "DELETE" });
    return reply({ success: true, deleted_agent: wallet.name, deleted_id: wallet.agent_id });
  }
);

const payments = createPayments(apiCall);
registerPaymentTools({ tool: accountTool }, payments, findWallet);

// The rest of these tools ask a Lightning node directly, so they are only offered when one is set.
if (LND_HOST) {
  // Tool: Get Lightning node info
  server.tool(
    "get_node_info",
    "Get Lightning node connection status and info",
    {},
    async () => {
      try {
        const res = await fetch(`${LND_HOST}/v1/getinfo`, {
          headers: { "Grpc-Metadata-macaroon": LND_MACAROON },
        });
        const data = await res.json();
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              alias: data.alias,
              pubkey: data.identity_pubkey,
              num_active_channels: data.num_active_channels,
              num_peers: data.num_peers,
              synced_to_chain: data.synced_to_chain,
              version: data.version,
            }, null, 2),
          }],
        };
      } catch (e) {
        return { content: [{ type: "text", text: `LND connection error: ${e.message}` }] };
      }
    }
  );

  // Tool: Get transaction history
  server.tool(
    "get_transaction_history",
    "Get recent payment history of the Lightning node on this computer",
    {
      max_payments: z.number().optional().default(10).describe("Maximum number of payments to return"),
    },
    async ({ max_payments }) => {
      try {
        // Get payments (outgoing)
        const payRes = await fetch(`${LND_HOST}/v1/payments?include_incomplete=false&max_payments=${max_payments}&reversed=true`, {
          headers: { "Grpc-Metadata-macaroon": LND_MACAROON },
        });
        const payData = await payRes.json();

        // Get invoices (incoming)
        const invRes = await fetch(`${LND_HOST}/v1/invoices?num_max_invoices=${max_payments}&reversed=true`, {
          headers: { "Grpc-Metadata-macaroon": LND_MACAROON },
        });
        const invData = await invRes.json();

        const payments = (payData.payments || []).map(p => ({
          type: "sent",
          amount_sats: parseInt(p.value_sat || p.value || 0),
          fee_sats: parseInt(p.fee_sat || p.fee || 0),
          status: p.status,
          payment_hash: p.payment_hash,
          created_at: new Date(parseInt(p.creation_date) * 1000).toISOString(),
        }));

        const invoices = (invData.invoices || []).filter(i => i.state === "SETTLED").map(i => ({
          type: "received",
          amount_sats: parseInt(i.value || 0),
          memo: i.memo || "",
          settled_at: new Date(parseInt(i.settle_date) * 1000).toISOString(),
          payment_hash: Buffer.from(i.r_hash, "base64").toString("hex"),
        }));

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: true,
              payments_sent: payments,
              payments_received: invoices,
              total_sent: payments.reduce((s, p) => s + p.amount_sats, 0),
              total_received: invoices.reduce((s, i) => s + i.amount_sats, 0),
            }, null, 2),
          }],
        };
      } catch (e) {
        return { content: [{ type: "text", text: `LND error: ${e.message}` }] };
      }
    }
  );

  // Tool: Check channel balance
  server.tool(
    "check_channel_balance",
    "Check available Lightning channel balance (outbound and inbound liquidity)",
    {},
    async () => {
      try {
        const res = await fetch(`${LND_HOST}/v1/balance/channels`, {
          headers: { "Grpc-Metadata-macaroon": LND_MACAROON },
        });
        const data = await res.json();

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: true,
              local_balance_sats: parseInt(data.local_balance?.sat || data.balance || 0),
              remote_balance_sats: parseInt(data.remote_balance?.sat || 0),
              unsettled_local_sats: parseInt(data.unsettled_local_balance?.sat || 0),
              unsettled_remote_sats: parseInt(data.unsettled_remote_balance?.sat || 0),
              pending_open_local_sats: parseInt(data.pending_open_local_balance?.sat || 0),
              note: "local_balance = outbound (can send), remote_balance = inbound (can receive)",
            }, null, 2),
          }],
        };
      } catch (e) {
        return { content: [{ type: "text", text: `LND error: ${e.message}` }] };
      }
    }
  );

  // Tool: List channels
  server.tool(
    "list_channels",
    "List all Lightning channels with capacity, balance, and peer info",
    {},
    async () => {
      try {
        const res = await fetch(`${LND_HOST}/v1/channels`, {
          headers: { "Grpc-Metadata-macaroon": LND_MACAROON },
        });
        const data = await res.json();

        const channels = (data.channels || []).map(ch => ({
          channel_id: ch.chan_id,
          remote_pubkey: ch.remote_pubkey,
          capacity_sats: parseInt(ch.capacity || 0),
          local_balance_sats: parseInt(ch.local_balance || 0),
          remote_balance_sats: parseInt(ch.remote_balance || 0),
          active: ch.active,
          initiator: ch.initiator,
          commit_fee_sats: parseInt(ch.commit_fee || 0),
          unsettled_balance_sats: parseInt(ch.unsettled_balance || 0),
          total_sent_sats: parseInt(ch.total_satoshis_sent || 0),
          total_received_sats: parseInt(ch.total_satoshis_received || 0),
        }));

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: true,
              num_channels: channels.length,
              total_capacity_sats: channels.reduce((s, c) => s + c.capacity_sats, 0),
              total_local_sats: channels.reduce((s, c) => s + c.local_balance_sats, 0),
              total_remote_sats: channels.reduce((s, c) => s + c.remote_balance_sats, 0),
              channels: channels,
            }, null, 2),
          }],
        };
      } catch (e) {
        return { content: [{ type: "text", text: `LND error: ${e.message}` }] };
      }
    }
  );
}

server.tool(
  "setup_check_status",
  "Check what works with this key (connected payment accounts, balance, whether this agent may pay) and get the next step. Start here when helping someone set up AgenticBTC.",
  {},
  async () => {
    try {
      return reply({ success: true, ...await checkSetup(apiCall, API_KEY) });
    } catch (e) {
      return failure(`Could not reach AgenticBTC at ${API_URL}: ${e.message}`);
    }
  }
);

ownerTool(
  "setup_create_first_wallet",
  "Create a first wallet with low limits: 1,000 sats per payment, 10,000 a day, 50,000 a month. Returns its ID and its own key",
  { wallet_name: z.string().optional().default("my-first-agent").describe("Name for the agent wallet") },
  async ({ wallet_name }) => {
    const wallet = await ask("/api/v1/agents", { method: "POST", body: JSON.stringify({ name: wallet_name }) });
    // The wallet exists now, so its key must be returned even if the limits could not be set.
    const problem = await ask(`/api/v1/agents/${wallet.id}/policy`, { method: "PUT", body: JSON.stringify(FIRST_LIMITS) }).then(() => null, (e) => e.message);
    return reply({
      success: true, agent_id: wallet.id, wallet_name, agent_api_key: wallet.api_key,
      limits_sats: problem ? null : FIRST_LIMITS,
      message: "Keep the agent's key somewhere safe. It cannot be shown again.",
      next_steps: [
        ...(problem ? [`The limits were not set (${problem}), so the owner sets them in the dashboard`] : []),
        "The owner allots some sats to this wallet in the dashboard",
        "The owner turns on payments by this agent in the wallet's settings",
        "Use the agent's own key here, then call setup_check_status",
      ],
    });
  }
);

server.tool(
  "setup_get_onboarding_prompt",
  "Get instructions for guiding a person through setup step by step",
  {},
  async () => reply({
    success: true,
    onboarding_prompt: `You are helping someone set up AgenticBTC, which lets an AI agent pay and get paid from its own wallet, inside limits its owner sets.

1. Call setup_check_status. It says what works and names the next step. Do that step, then call it again until ready_to_pay is true.
2. These steps can only be done by the owner, in the dashboard at ${DASHBOARD_URL}: connecting Strike, an NWC wallet or Coinbase, allotting sats to a wallet, turning on payments by the agent and setting its limits, and making its key.
3. Never ask for a key or password in this chat. The agent's key goes into this server's settings on the owner's computer. Keys of payment accounts belong only in the dashboard.
4. When everything is ready, offer to show the balance, or to price a small payment with estimate_payment. Send a payment only when the person asks for that exact payment.

Use plain language and take one step at a time.`,
  })
);

server.tool(
  "inspect_x402_challenge",
  "Normalize a supplied x402 v2 payment challenge without fetching a URL, signing, or moving funds",
  {
    challenge: z.record(z.string(), z.any()).describe("Raw x402 v2 challenge JSON"),
    route_url: z.string().url().describe("Exact HTTPS seller route associated with the challenge"),
  },
  async ({ challenge, route_url }) => {
    const { status, data } = await publicFirewallCall({
      challenge,
      routeUrl: route_url,
      sellerId: "inspection",
      policy: {
        allowedRouteUrls: [route_url],
        allowedPayTo: [],
        allowedSellerIds: ["inspection"],
        maxPaymentAtomic: "0",
      },
    });
    const result = status === 200 ? {
      success: true,
      normalizedIntent: data.normalizedIntent,
      routeUrl: route_url,
      mode: data.mode,
      settlementAttempted: data.settlementAttempted,
      fundsMoved: data.fundsMoved,
    } : { success: false, ...data };
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  }
);

server.tool(
  "check_x402_policy",
  "Apply strict Base USDC buyer policy to a supplied x402 v2 challenge and write a no-funds receipt",
  {
    challenge: z.record(z.string(), z.any()).describe("Raw x402 v2 challenge JSON"),
    route_url: z.string().url().describe("Exact HTTPS seller route associated with the challenge"),
    seller_id: z.string().min(1).describe("Stable seller or tool identifier"),
    allowed_route_urls: z.array(z.string().url()).min(1).describe("Exact HTTPS routes allowed by policy"),
    allowed_pay_to: z.array(z.string()).min(1).describe("Allowed Base EVM seller addresses"),
    allowed_seller_ids: z.array(z.string()).min(1).describe("Allowed seller or tool identifiers"),
    max_payment_atomic: z.union([z.string(), z.number().int().positive()]).describe("Maximum USDC amount in 6-decimal atomic units"),
  },
  async ({ challenge, route_url, seller_id, allowed_route_urls, allowed_pay_to, allowed_seller_ids, max_payment_atomic }) => {
    const { status, data } = await publicFirewallCall({
      challenge,
      routeUrl: route_url,
      sellerId: seller_id,
      policy: {
        allowedRouteUrls: allowed_route_urls,
        allowedPayTo: allowed_pay_to,
        allowedSellerIds: allowed_seller_ids,
        maxPaymentAtomic: String(max_payment_atomic),
      },
    });
    return { content: [{ type: "text", text: JSON.stringify({ success: status === 200, ...data }, null, 2) }] };
  }
);

await server.connect(new StdioServerTransport());
