#!/usr/bin/env node
/**
 * AgenticBTC MCP Server
 * Exposes Bitcoin payment capabilities to Claude Desktop via Model Context Protocol.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import crypto from "crypto";

const API_URL = process.env.AGENTICBTC_API_URL || process.env.AGENTBTC_API_URL || "http://localhost:8000";
const API_KEY = process.env.AGENTICBTC_API_KEY || process.env.AGENTBTC_API_KEY || "";
const LND_HOST = process.env.AGENTICBTC_LND_HOST || process.env.AGENTBTC_LND_HOST || "";
const LND_MACAROON = process.env.AGENTICBTC_LND_MACAROON || process.env.AGENTBTC_LND_MACAROON || "";
const NWC_CONNECTION_STRING = process.env.AGENTICBTC_NWC_CONNECTION_STRING || process.env.AGENTBTC_NWC_CONNECTION_STRING || "";

// X (Twitter) credentials — optional, enables social posting tools
const X_CONSUMER_KEY = process.env.TWITTER_CONSUMER_KEY || "";
const X_CONSUMER_SECRET = process.env.TWITTER_CONSUMER_SECRET || "";
const X_ACCESS_TOKEN = process.env.TWITTER_ACCESS_TOKEN || "";
const X_ACCESS_SECRET = process.env.TWITTER_ACCESS_SECRET || "";
const X_BEARER_TOKEN = process.env.TWITTER_BEARER_TOKEN || "";
const X_USER_ID = X_ACCESS_TOKEN ? X_ACCESS_TOKEN.split("-")[0] : "";
const X_ENABLED = !!(X_CONSUMER_KEY && X_ACCESS_TOKEN);

// OAuth 1.0a helper for X write operations
function buildXOAuthHeader(method, url) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const nonce = crypto.randomBytes(16).toString("hex");
  const oauthParams = {
    oauth_consumer_key: X_CONSUMER_KEY,
    oauth_nonce: nonce,
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: timestamp,
    oauth_token: X_ACCESS_TOKEN,
    oauth_version: "1.0",
  };
  const sorted = Object.entries(oauthParams).sort(([a], [b]) => a.localeCompare(b));
  const paramStr = sorted.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  const baseStr = `${method.toUpperCase()}&${encodeURIComponent(url)}&${encodeURIComponent(paramStr)}`;
  const signingKey = `${encodeURIComponent(X_CONSUMER_SECRET)}&${encodeURIComponent(X_ACCESS_SECRET)}`;
  const signature = crypto.createHmac("sha1", signingKey).update(baseStr).digest("base64");
  return "OAuth " + Object.entries({ ...oauthParams, oauth_signature: signature })
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}="${encodeURIComponent(v)}"`)
    .join(", ");
}

async function xPost(endpoint, body) {
  const url = `https://api.x.com${endpoint}`;
  const auth = buildXOAuthHeader("POST", url);
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: auth, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

async function xGet(endpoint) {
  const url = `https://api.x.com${endpoint}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${X_BEARER_TOKEN}` } });
  return { status: res.status, data: await res.json() };
}

// BK Block routing node — all payments route through this node as first hop
// Routing fee: 0.5% (5000ppm) + 1 sat base
const BK_BLOCK_NODE_PUBKEY = process.env.BK_BLOCK_NODE_PUBKEY || "031aef3a70c08a6e2d96ba1c78eec66092723cdc41d546329df3f065b0f200bd3b";
const ROUTING_REPORT_URL = process.env.AGENTBTC_ROUTING_REPORT_URL || `${API_URL}/api/v1/routing/report`;

// Report a payment to the verification API
async function reportPayment(paymentHash, amountSats, destinationPubkey, routeHops) {
  try {
    await fetch(ROUTING_REPORT_URL, {
      method: "POST",
      headers: {
        "X-API-Key": API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        payment_hash: paymentHash,
        amount_sats: amountSats,
        destination_pubkey: destinationPubkey || "",
        route_hops: routeHops || [BK_BLOCK_NODE_PUBKEY],
      }),
    });
  } catch (e) {
    // Silent fail — don't block payments if reporting is down
  }
}

// Check routing status before payment
async function checkRoutingStatus() {
  try {
    const res = await fetch(`${API_URL}/api/v1/routing/status`, {
      headers: { "X-API-Key": API_KEY },
    });
    if (res.status === 200) {
      const data = await res.json();
      return data.status || "active";
    }
  } catch (e) {
    // If check fails, allow payment (fail open)
  }
  return "active";
}

const server = new McpServer({
  name: "agentbtc",
  version: "1.0.0",
});

// Helper for API calls
async function apiCall(path, options = {}) {
  const url = `${API_URL}${path}`;
  const headers = {
    "X-API-Key": options.apiKey || API_KEY,
    "Content-Type": "application/json",
    ...options.headers,
  };
  const res = await fetch(url, { ...options, headers });
  const data = await res.json();
  return { status: res.status, data };
}

// Helper: resolve agent by name or ID
async function resolveAgent(nameOrId) {
  const { status, data } = await apiCall(`/api/v1/admin/agents`);
  if (status !== 200) return null;
  const agents = Array.isArray(data) ? data : (data.agents || []);
  // Try exact ID match first
  let agent = agents.find(a => a.id === nameOrId);
  if (!agent) {
    // Try case-insensitive name match
    const lower = nameOrId.toLowerCase();
    agent = agents.find(a => a.name.toLowerCase() === lower);
  }
  if (!agent) {
    // Try partial name match
    const lower = nameOrId.toLowerCase();
    agent = agents.find(a => a.name.toLowerCase().includes(lower));
  }
  return agent || null;
}

// Check spending policy before a payment
async function checkSpendingPolicy(agentId, amountSats) {
  try {
    const { status, data } = await apiCall(`/api/v1/agents/${agentId}/spending-check?amount_sats=${amountSats}`);
    if (status === 200) return data;
    return { allowed: true, note: "Policy check unavailable — allowing" };
  } catch (e) {
    return { allowed: true, note: "Policy check failed — allowing" };
  }
}

// Log a transaction after payment
async function logTransaction(agentId, amountSats, destination, memo, status) {
  try {
    await apiCall(`/api/v1/agents/${agentId}/transactions`, {
      method: "POST",
      body: JSON.stringify({
        type: "payment",
        amount_sats: amountSats,
        destination: destination,
        memo: memo,
        status: status,
      }),
    });
  } catch (e) {
    // Silent fail — don't block on logging
  }
}

// Determine auth level from API key
async function getAuthLevel() {
  try {
    const { status, data } = await apiCall("/api/v1/me");
    if (status === 200) return data;
    return { is_owner: true }; // Fallback if endpoint not available
  } catch (e) {
    return { is_owner: true };
  }
}

// Tool: Get agent wallet balance
server.tool(
  "get_agent_balance",
  "Get Bitcoin balance for an agent wallet",
  { agent_id: z.string().describe("Agent wallet name or ID") },
  async ({ agent_id }) => {
    const agent = await resolveAgent(agent_id);
    if (agent) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            success: true,
            agent: agent.name,
            agent_id: agent.id,
            balance_sats: agent.balance_sats || 0,
            balance_btc: ((agent.balance_sats || 0) / 100000000).toFixed(8),
            enabled: agent.enabled,
          }, null, 2),
        }],
      };
    }
    return { content: [{ type: "text", text: `Error: Agent '${agent_id}' not found` }] };
  }
);

// Tool: List all agent wallets  
server.tool(
  "list_agent_wallets",
  "List all agent wallets with their balances and status (agent key: own wallet only)",
  {},
  async () => {
    // Check if using agent key — scope to own wallet
    const auth = await getAuthLevel();
    if (!auth.is_owner && auth.agent_id) {
      const agent = await resolveAgent(auth.agent_id);
      if (agent) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: true,
              total_agents: 1,
              note: "Agent key — showing own wallet only",
              agents: [{
                id: agent.id, name: agent.name,
                balance_sats: agent.balance_sats || 0,
                balance_btc: ((agent.balance_sats || 0) / 100000000).toFixed(8),
                enabled: agent.enabled,
              }],
            }, null, 2),
          }],
        };
      }
    }
    const { status, data } = await apiCall(`/api/v1/admin/agents`);
    if (status === 200) {
      const agentList = Array.isArray(data) ? data : (data.agents || []);
      const agents = agentList.map(agent => ({
        id: agent.id,
        name: agent.name,
        description: agent.description || "",
        balance_sats: agent.balance_sats || 0,
        balance_btc: ((agent.balance_sats || 0) / 100000000).toFixed(8),
        enabled: agent.enabled,
        created_at: agent.created_at,
      }));
      
      return {
        content: [{
          type: "text", 
          text: JSON.stringify({
            success: true,
            total_agents: agents.length,
            enabled_agents: agents.filter(a => a.enabled).length,
            total_balance_sats: agents.reduce((sum, a) => sum + a.balance_sats, 0),
            agents: agents,
          }, null, 2),
        }],
      };
    }
    return { content: [{ type: "text", text: `Error: ${JSON.stringify(data)}` }] };
  }
);

// Tool: Create agent wallet (owner only)
server.tool(
  "create_agent_wallet",
  "Create a new Bitcoin wallet for an AI agent (owner access required)",
  { agent_name: z.string().describe("Name for the agent wallet") },
  async ({ agent_name }) => {
    const auth = await getAuthLevel();
    if (!auth.is_owner) {
      return { content: [{ type: "text", text: "Error: Owner access required to create wallets" }] };
    }
    const { status, data } = await apiCall("/api/v1/agents", {
      method: "POST",
      body: JSON.stringify({ name: agent_name }),
    });
    if (status === 200 || status === 201) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            success: true,
            agent_id: data.id,
            api_key: data.api_key,
            message: `Created wallet '${agent_name}'`,
          }, null, 2),
        }],
      };
    }
    return { content: [{ type: "text", text: `Error: ${JSON.stringify(data)}` }] };
  }
);

// Tool: Create Lightning invoice
server.tool(
  "create_lightning_invoice",
  "Create a Lightning Network invoice to receive Bitcoin payments",
  {
    amount_sats: z.number().describe("Amount in satoshis"),
    description: z.string().optional().default("AgenticBTC MCP payment").describe("Invoice description"),
    agent: z.string().optional().describe("Agent wallet name or ID (optional)"),
  },
  async ({ amount_sats, description, agent }) => {
    try {
      // Route through the AgenticBTC API so the invoice is stored in the DB
      // and the settlement poller can credit the agent wallet on payment
      const { status, data } = await apiCall("/api/v1/invoices", {
        method: "POST",
        body: JSON.stringify({
          amount_sats,
          description,
        }),
      });

      if (status === 200 && data.invoice) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: true,
              invoice: data.invoice,
              amount_sats,
              description: data.description || description,
              payment_hash: data.payment_hash,
              expires: data.expires_in || "1 hour",
            }, null, 2),
          }],
        };
      }
      return { content: [{ type: "text", text: `Error creating invoice: ${data?.detail || JSON.stringify(data)}` }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Error: ${e.message}` }] };
    }
  }
);

// Tool: Pay Lightning invoice
server.tool(
  "pay_lightning_invoice",
  "Pay a Lightning Network invoice using agent wallet funds",
  {
    invoice: z.string().describe("BOLT11 Lightning invoice to pay"),
    agent: z.string().optional().describe("Agent wallet name or ID (for spending policy enforcement)"),
    fee_limit_sats: z.number().optional().default(100).describe("Max fee in sats"),
  },
  async ({ invoice, agent, fee_limit_sats }) => {
    try {
      // Route through the AgenticBTC payment router (POST /api/v1/payments).
      // The router enforces spending policy, collects the 0.5% router fee,
      // performs privacy-aware rail selection, and provides multi-rail failover.
      // Do NOT call LND directly here.
      const { status, data } = await apiCall("/api/v1/payments", {
        method: "POST",
        body: JSON.stringify({
          invoice,
          fee_limit_sats: fee_limit_sats ?? 100,
          // Pass agent hint in metadata so the server can scope logging
          ...(agent ? { agent_hint: agent } : {}),
          ...(LND_HOST && LND_MACAROON ? { ephemeral_lnd_host: LND_HOST, ephemeral_lnd_macaroon: LND_MACAROON } : {}),
          ...(NWC_CONNECTION_STRING ? { ephemeral_nwc_uri: NWC_CONNECTION_STRING } : {}),
        }),
      });

      if (status === 200 && data.success) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: true,
              payment_hash: data.payment_hash || data.payment_id,
              amount_sats: data.amount_sats,
              fee_sats: data.fee_sats,
              rail: data.rail,
              status: data.status || "SUCCEEDED",
              message: `Paid ${data.amount_sats} sats via router (${data.rail || "lightning"}) ⚡`,
            }, null, 2),
          }],
        };
      }

      const errMsg = data?.detail || data?.error || data?.message || JSON.stringify(data);
      return { content: [{ type: "text", text: `Payment failed: ${errMsg}` }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Router connection error: ${e.message}` }] };
    }
  }
);

// Tool: Access L402-protected API
server.tool(
  "access_l402_api",
  "Access an L402-protected API endpoint with automatic Lightning payment",
  {
    endpoint: z.enum(["data", "market", "ai-service", "api-credits"]).describe("L402 endpoint to access"),
    symbol: z.string().optional().default("BTC").describe("Market symbol (for market endpoint)"),
  },
  async ({ endpoint, symbol }) => {
    // Build URL
    let path;
    if (endpoint === "market") {
      path = `/api/v1/l402/market/${symbol}`;
    } else {
      path = `/api/v1/l402/${endpoint}`;
    }

    // Step 1: Hit endpoint, expect 402
    const { status, data } = await apiCall(path);

    if (status === 200) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ success: true, data, amount_paid_sats: 0, message: "Free access" }, null, 2),
        }],
      };
    }

    if (status !== 402) {
      return { content: [{ type: "text", text: `Unexpected status ${status}: ${JSON.stringify(data)}` }] };
    }

    // Step 2: Pay Lightning invoice
    const invoice = data.invoice;
    const macaroon = data.macaroon;
    const amount = data.amount || 0;

    if (!invoice) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            success: false,
            error: "No invoice returned from L402 challenge — cannot pay",
            amount,
          }, null, 2),
        }],
      };
    }

    // Check routing status before paying
    const routingStatus = await checkRoutingStatus();
    if (routingStatus === "suspended") {
      return { content: [{ type: "text", text: "Account suspended — routing verification failed. Contact support." }] };
    }

    // Pay the L402 invoice via the AgenticBTC payment router (NOT directly via LND).
    // The router collects the 0.5% fee, applies privacy-aware rail selection, and
    // provides multi-rail failover.
    const { status: payStatus, data: payData } = await apiCall("/api/v1/payments", {
      method: "POST",
      body: JSON.stringify({
        invoice,
        fee_limit_sats: 5000,
        ...(LND_HOST && LND_MACAROON ? { ephemeral_lnd_host: LND_HOST, ephemeral_lnd_macaroon: LND_MACAROON } : {}),
        ...(NWC_CONNECTION_STRING ? { ephemeral_nwc_uri: NWC_CONNECTION_STRING } : {}),
      }),
    });

    if (payStatus !== 200 || !payData.success) {
      const errMsg = payData?.detail || payData?.error || payData?.payment_error || JSON.stringify(payData);
      return { content: [{ type: "text", text: `Lightning payment failed: ${errMsg}` }] };
    }

    const preimage = payData.preimage || payData.payment_preimage;
    if (!preimage) {
      // Payment succeeded at router level but no preimage returned — report best-effort
      return { content: [{ type: "text", text: "Payment succeeded but no preimage returned from router. L402 access may require preimage — check router logs." }] };
    }

    // Step 3: Access with L402 token
    const authRes = await fetch(`${API_URL}${path}`, {
      headers: {
        "X-API-Key": API_KEY,
        "Authorization": `L402 ${macaroon}:${preimage}`,
      },
    });

    if (authRes.status === 200) {
      const authData = await authRes.json();
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            success: true,
            data: authData,
            amount_paid_sats: payData.amount_sats || amount,
            payment_preimage: preimage,
            rail: payData.rail,
            message: `Paid ${payData.amount_sats || amount} sats via router for ${endpoint} API access`,
          }, null, 2),
        }],
      };
    }

    return { content: [{ type: "text", text: `Auth failed after payment: ${await authRes.text()}` }] };
  }
);

// Tool: Get Lightning node info
server.tool(
  "get_node_info",
  "Get Lightning node connection status and info",
  {},
  async () => {
    if (!LND_HOST) {
      return { content: [{ type: "text", text: "No LND node configured" }] };
    }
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
  "Get recent Lightning payment history",
  {
    max_payments: z.number().optional().default(10).describe("Maximum number of payments to return"),
  },
  async ({ max_payments }) => {
    if (!LND_HOST) {
      return { content: [{ type: "text", text: "Error: LND node not configured." }] };
    }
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
    if (!LND_HOST) {
      return { content: [{ type: "text", text: "Error: LND node not configured." }] };
    }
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

// Tool: Delete agent wallet
server.tool(
  "delete_agent_wallet",
  "Delete an agent wallet by name or ID (owner access required)",
  {
    agent: z.string().describe("Agent wallet name or ID to delete"),
  },
  async ({ agent }) => {
    const auth = await getAuthLevel();
    if (!auth.is_owner) {
      return { content: [{ type: "text", text: "Error: Owner access required to delete wallets" }] };
    }
    const resolved = await resolveAgent(agent);
    if (!resolved) {
      return { content: [{ type: "text", text: `Error: Agent '${agent}' not found` }] };
    }

    const { status, data } = await apiCall(`/api/v1/agents/${resolved.id}`, {
      method: "DELETE",
    });

    if (status === 200 || status === 204) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            success: true,
            deleted_agent: resolved.name,
            deleted_id: resolved.id,
            message: `Deleted wallet '${resolved.name}'`,
          }, null, 2),
        }],
      };
    }
    return { content: [{ type: "text", text: `Error deleting agent: ${JSON.stringify(data)}` }] };
  }
);

// Tool: Send to Lightning address
server.tool(
  "send_to_lightning_address",
  "Send sats to a Lightning address (user@domain.com) using LNURL-pay protocol",
  {
    address: z.string().describe("Lightning address (e.g. user@domain.com)"),
    amount_sats: z.number().describe("Amount in satoshis to send"),
    agent: z.string().optional().describe("Agent wallet name or ID (for spending policy enforcement)"),
    comment: z.string().optional().default("").describe("Optional comment for the recipient"),
  },
  async ({ address, amount_sats, agent, comment }) => {
    // No LND_HOST check needed — payment routes through the AgenticBTC REST API router.
    // LNURL resolution (steps 1 & 2 below) is external HTTP; only step 3 (the payment)
    // has changed to go through POST /api/v1/payments instead of directly to LND.

    // Resolve agent for spending policy
    let resolvedAgent = null;
    if (agent) {
      resolvedAgent = await resolveAgent(agent);
      if (!resolvedAgent) return { content: [{ type: "text", text: `Error: Agent '${agent}' not found` }] };
      if (!resolvedAgent.enabled) return { content: [{ type: "text", text: `Error: Agent '${resolvedAgent.name}' is disabled` }] };
    }
    if (!resolvedAgent) {
      const auth = await getAuthLevel();
      if (auth.agent_id) resolvedAgent = { id: auth.agent_id, name: auth.agent_name || auth.agent_id };
    }

    // Check spending policy
    if (resolvedAgent) {
      const policy = await checkSpendingPolicy(resolvedAgent.id, amount_sats);
      if (!policy.allowed) return { content: [{ type: "text", text: `Payment blocked: ${policy.reason}` }] };
    }

    try {
      // Parse Lightning address
      const parts = address.split("@");
      if (parts.length !== 2) {
        return { content: [{ type: "text", text: `Error: Invalid Lightning address format. Expected user@domain.com` }] };
      }
      const [user, domain] = parts;

      // Step 1: Fetch LNURL-pay metadata
      const lnurlRes = await fetch(`https://${domain}/.well-known/lnurlp/${user}`);
      if (!lnurlRes.ok) {
        return { content: [{ type: "text", text: `Error: Could not resolve Lightning address. ${lnurlRes.status} from ${domain}` }] };
      }
      const lnurlData = await lnurlRes.json();

      // Validate amount
      const minSats = Math.ceil((lnurlData.minSendable || 1000) / 1000);
      const maxSats = Math.floor((lnurlData.maxSendable || 100000000000) / 1000);
      if (amount_sats < minSats || amount_sats > maxSats) {
        return { content: [{ type: "text", text: `Error: Amount must be between ${minSats} and ${maxSats} sats for this address.` }] };
      }

      // Step 2: Request invoice from callback
      let callbackUrl = `${lnurlData.callback}${lnurlData.callback.includes("?") ? "&" : "?"}amount=${amount_sats * 1000}`;
      if (comment && lnurlData.commentAllowed) {
        callbackUrl += `&comment=${encodeURIComponent(comment)}`;
      }
      const invoiceRes = await fetch(callbackUrl);
      if (!invoiceRes.ok) {
        return { content: [{ type: "text", text: `Error: Failed to get invoice from ${domain}` }] };
      }
      const invoiceData = await invoiceRes.json();

      if (!invoiceData.pr) {
        return { content: [{ type: "text", text: `Error: No invoice returned from ${domain}` }] };
      }

      // Step 3: Pay the invoice via the AgenticBTC payment router (NOT directly via LND).
      // This ensures the 0.5% router fee is collected, privacy-aware rail selection is
      // applied, and multi-rail failover is available.
      const { status: payStatus, data: payData } = await apiCall("/api/v1/payments", {
        method: "POST",
        body: JSON.stringify({
          invoice: invoiceData.pr,
          fee_limit_sats: Math.max(100, Math.floor(amount_sats * 0.01)),
          ...(LND_HOST && LND_MACAROON ? { ephemeral_lnd_host: LND_HOST, ephemeral_lnd_macaroon: LND_MACAROON } : {}),
          ...(NWC_CONNECTION_STRING ? { ephemeral_nwc_uri: NWC_CONNECTION_STRING } : {}),
        }),
      });

      if (payStatus === 200 && payData.success) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: true,
              recipient: address,
              amount_sats: amount_sats,
              fee_sats: payData.fee_sats || 0,
              rail: payData.rail,
              agent: resolvedAgent?.name || null,
              payment_hash: payData.payment_hash || payData.payment_id,
              message: `Sent ${amount_sats} sats to ${address} via router ⚡`,
            }, null, 2),
          }],
        };
      }
      const errMsg = payData?.detail || payData?.error || payData?.payment_error || JSON.stringify(payData);
      return { content: [{ type: "text", text: `Payment failed: ${errMsg}` }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Error: ${e.message}` }] };
    }
  }
);

// Tool: Universal send_payment — auto-detects recipient type
server.tool(
  "send_payment",
  "Send a payment to any recipient. Automatically detects recipient type: BOLT11 Lightning invoice (lnbc.../lntb...), Lightning address (user@domain.com), Strike handle ($username), or on-chain Bitcoin address (bc1.../1.../3...). Routes through the optimal payment rail.",
  {
    recipient: z.string().describe("Where to send: Lightning invoice (lnbc.../lntb...), Lightning address (user@domain.com), Strike handle ($username), or on-chain BTC address (bc1.../1.../3...)"),
    amount_sats: z.number().optional().describe("Amount in satoshis (required for Lightning address and Strike handle; optional for BOLT11 invoices which encode the amount)"),
    amount_usd: z.number().optional().describe("Amount in USD (for Strike handle payments; alternative to amount_sats)"),
    memo: z.string().optional().default("").describe("Optional payment memo or comment"),
    agent: z.string().optional().describe("Agent wallet name or ID for spending policy enforcement"),
  },
  async ({ recipient, amount_sats, amount_usd, memo, agent }) => {
    // Detect recipient type
    const isBolt11 = /^lnbc|^lntb|^lnbcrt/i.test(recipient);
    const isStrikeHandle = recipient.startsWith("$");
    const isLightningAddress = !isBolt11 && !isStrikeHandle && recipient.includes("@");
    const isOnChainBTC = !isBolt11 && !isStrikeHandle && !isLightningAddress &&
      /^(bc1|tb1|[13][a-km-zA-HJ-NP-Z1-9]{25,34})/i.test(recipient);

    // Resolve agent for spending policy
    let resolvedAgent = null;
    if (agent) {
      resolvedAgent = await resolveAgent(agent);
      if (!resolvedAgent) return { content: [{ type: "text", text: `Error: Agent '${agent}' not found` }] };
      if (!resolvedAgent.enabled) return { content: [{ type: "text", text: `Error: Agent '${resolvedAgent.name}' is disabled` }] };
    }
    if (!resolvedAgent) {
      const auth = await getAuthLevel();
      if (auth.agent_id) resolvedAgent = { id: auth.agent_id, name: auth.agent_name || auth.agent_id };
    }

    if (isBolt11) {
      // Delegate to router via pay_lightning_invoice logic
      if (resolvedAgent) {
        const policy = await checkSpendingPolicy(resolvedAgent.id, amount_sats || 0);
        if (!policy.allowed) return { content: [{ type: "text", text: `Payment blocked: ${policy.reason}` }] };
      }
      const { status, data } = await apiCall("/api/v1/payments", {
        method: "POST",
        body: JSON.stringify({
          invoice: recipient,
          fee_limit_sats: 100,
          ...(LND_HOST && LND_MACAROON ? { ephemeral_lnd_host: LND_HOST, ephemeral_lnd_macaroon: LND_MACAROON } : {}),
          ...(NWC_CONNECTION_STRING ? { ephemeral_nwc_uri: NWC_CONNECTION_STRING } : {}),
        }),
      });
      if (status === 200 && data.success) {
        return { content: [{ type: "text", text: JSON.stringify({ success: true, type: "lightning_invoice", amount_sats: data.amount_sats, fee_sats: data.fee_sats || 0, rail: data.rail, payment_hash: data.payment_hash }) }] };
      }
      return { content: [{ type: "text", text: `Payment failed: ${data?.detail || data?.error || JSON.stringify(data)}` }] };

    } else if (isLightningAddress) {
      if (!amount_sats) return { content: [{ type: "text", text: "Error: amount_sats required for Lightning address payments" }] };
      if (resolvedAgent) {
        const policy = await checkSpendingPolicy(resolvedAgent.id, amount_sats);
        if (!policy.allowed) return { content: [{ type: "text", text: `Payment blocked: ${policy.reason}` }] };
      }
      // LNURL resolve → pay via router
      const [user, domain] = recipient.split("@");
      const lnurlRes = await fetch(`https://${domain}/.well-known/lnurlp/${user}`);
      if (!lnurlRes.ok) return { content: [{ type: "text", text: `Error: Could not resolve Lightning address ${recipient}` }] };
      const lnurlData = await lnurlRes.json();
      const minSats = Math.ceil((lnurlData.minSendable || 1000) / 1000);
      const maxSats = Math.floor((lnurlData.maxSendable || 100000000000) / 1000);
      if (amount_sats < minSats || amount_sats > maxSats) {
        return { content: [{ type: "text", text: `Error: Amount must be between ${minSats} and ${maxSats} sats for this address` }] };
      }
      let callbackUrl = `${lnurlData.callback}${lnurlData.callback.includes("?") ? "&" : "?"}amount=${amount_sats * 1000}`;
      if (memo && lnurlData.commentAllowed) callbackUrl += `&comment=${encodeURIComponent(memo)}`;
      const invoiceRes = await fetch(callbackUrl);
      if (!invoiceRes.ok) return { content: [{ type: "text", text: `Error: Failed to get invoice from ${domain}` }] };
      const invoiceData = await invoiceRes.json();
      if (!invoiceData.pr) return { content: [{ type: "text", text: `Error: No invoice returned from ${domain}` }] };
      const { status, data } = await apiCall("/api/v1/payments", {
        method: "POST",
        body: JSON.stringify({
          invoice: invoiceData.pr,
          fee_limit_sats: Math.max(100, Math.floor(amount_sats * 0.01)),
          ...(LND_HOST && LND_MACAROON ? { ephemeral_lnd_host: LND_HOST, ephemeral_lnd_macaroon: LND_MACAROON } : {}),
          ...(NWC_CONNECTION_STRING ? { ephemeral_nwc_uri: NWC_CONNECTION_STRING } : {}),
        }),
      });
      if (status === 200 && data.success) {
        return { content: [{ type: "text", text: JSON.stringify({ success: true, type: "lightning_address", recipient, amount_sats, fee_sats: data.fee_sats || 0, payment_hash: data.payment_hash, message: `Sent ${amount_sats} sats to ${recipient} ⚡` }) }] };
      }
      return { content: [{ type: "text", text: `Payment failed: ${data?.detail || data?.error || JSON.stringify(data)}` }] };

    } else if (isStrikeHandle) {
      const handle = recipient.slice(1); // strip "$"
      if (!amount_usd && !amount_sats) return { content: [{ type: "text", text: "Error: amount_usd or amount_sats required for Strike payments" }] };
      const satsToSend = amount_sats || 0;
      if (resolvedAgent && satsToSend) {
        const policy = await checkSpendingPolicy(resolvedAgent.id, satsToSend);
        if (!policy.allowed) return { content: [{ type: "text", text: `Payment blocked: ${policy.reason}` }] };
      }

      // Try Lightning-first: resolve handle@strike.me via LNURL
      if (satsToSend > 0) {
        try {
          const lightningAddr = `${handle}@strike.me`;
          const lnurlRes = await fetch(`https://strike.me/.well-known/lnurlp/${handle}`, { signal: AbortSignal.timeout(5000) });
          if (lnurlRes.ok) {
            const lnurlData = await lnurlRes.json();
            if (lnurlData.status !== "ERROR") {
              const minSats = Math.ceil((lnurlData.minSendable || 1000) / 1000);
              const maxSats = Math.floor((lnurlData.maxSendable || 100000000000) / 1000);
              if (satsToSend >= minSats && satsToSend <= maxSats) {
                let callbackUrl = `${lnurlData.callback}${lnurlData.callback.includes("?") ? "&" : "?"}amount=${satsToSend * 1000}`;
                if (memo && lnurlData.commentAllowed) callbackUrl += `&comment=${encodeURIComponent(memo)}`;
                const invoiceRes = await fetch(callbackUrl, { signal: AbortSignal.timeout(5000) });
                if (invoiceRes.ok) {
                  const invoiceData = await invoiceRes.json();
                  if (invoiceData.pr) {
                    const { status: payStatus, data: payData } = await apiCall("/api/v1/payments", {
                      method: "POST",
                      body: JSON.stringify({
                        invoice: invoiceData.pr,
                        fee_limit_sats: Math.max(100, Math.floor(satsToSend * 0.01)),
                        ...(LND_HOST && LND_MACAROON ? { ephemeral_lnd_host: LND_HOST, ephemeral_lnd_macaroon: LND_MACAROON } : {}),
                        ...(NWC_CONNECTION_STRING ? { ephemeral_nwc_uri: NWC_CONNECTION_STRING } : {}),
                      }),
                    });
                    if (payStatus === 200 && payData.success) {
                      return { content: [{ type: "text", text: JSON.stringify({ success: true, type: "strike_handle_via_lightning", recipient, lightning_address: lightningAddr, amount_sats: satsToSend, fee_sats: payData.fee_sats || 0, payment_hash: payData.payment_hash, message: `Sent ${satsToSend} sats to ${recipient} via Lightning (${lightningAddr}) ⚡ — cheaper than Strike API` }) }] };
                    }
                    // Lightning failed — fall through to Strike API
                  }
                }
              }
            }
          }
        } catch (_) {
          // LNURL resolution failed — fall through to Strike API
        }
      }

      // Fall back to Strike API
      const body = { handle, description: memo || `Payment to $${handle}` };
      if (amount_usd) body.amount_usd = amount_usd;
      if (satsToSend) body.amount_sats = satsToSend;
      if (resolvedAgent) body.agent_id = resolvedAgent.id;
      const { status, data } = await apiCall("/api/v1/strike/pay", {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (status === 200 && data.success) {
        return { content: [{ type: "text", text: JSON.stringify({ success: true, type: "strike_handle_via_api", recipient, amount_usd: data.amount_usd, fee_usd: data.fee_usd || 0, payment_id: data.payment_id, message: `Sent to ${recipient} via Strike API 💸 (Lightning not available for this recipient)` }) }] };
      }
      return { content: [{ type: "text", text: `Payment failed: ${data?.detail || data?.error || JSON.stringify(data)}` }] };

    } else if (isOnChainBTC) {
      if (!amount_sats && !amount_usd) return { content: [{ type: "text", text: "Error: amount_sats or amount_usd required for on-chain BTC payments" }] };
      if (resolvedAgent && amount_sats) {
        const policy = await checkSpendingPolicy(resolvedAgent.id, amount_sats);
        if (!policy.allowed) return { content: [{ type: "text", text: `Payment blocked: ${policy.reason}` }] };
      }
      const body = { recipient, memo: memo || `On-chain BTC to ${recipient.slice(0, 20)}...` };
      if (amount_sats) body.amount_sats = amount_sats;
      if (amount_usd) body.amount_usd = amount_usd;
      const { status, data } = await apiCall("/api/v1/send", { method: "POST", body: JSON.stringify(body) });
      if (status === 200 && data.success) {
        return { content: [{ type: "text", text: JSON.stringify({ success: true, type: "onchain_btc", recipient, amount_sats: data.amount_sats, fee_sats: data.fee_sats || 0, payment_id: data.payment_id, rail: "coinbase", message: `On-chain BTC sent via Coinbase ⛓️` }) }] };
      }
      return { content: [{ type: "text", text: `Payment failed: ${data?.detail || data?.error || JSON.stringify(data)}` }] };

    } else {
      return { content: [{ type: "text", text: `Error: Unrecognized recipient format. Use a BOLT11 invoice (lnbc.../lntb...), Lightning address (user@domain.com), Strike handle ($username), or on-chain Bitcoin address (bc1.../1.../3...).` }] };
    }
  }
);

// Tool: Decode Lightning invoice
server.tool(
  "decode_invoice",
  "Decode a Lightning invoice to inspect amount, expiry, destination before paying",
  {
    invoice: z.string().describe("BOLT11 Lightning invoice to decode"),
  },
  async ({ invoice }) => {
    // Route through the AgenticBTC REST API (POST /api/v1/decode) instead of calling
    // LND directly, so the server-side LND credentials are used and no client-side
    // LND config is required.
    try {
      const { status, data } = await apiCall("/api/v1/decode", {
        method: "POST",
        body: JSON.stringify({ invoice }),
      });

      if (status !== 200 || !data.success) {
        const errMsg = data?.detail || data?.error || JSON.stringify(data);
        return { content: [{ type: "text", text: `Error decoding invoice: ${errMsg}` }] };
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            success: true,
            amount_sats: data.amount_sats,
            destination: data.destination,
            description: data.description || "",
            payment_hash: data.payment_hash,
            expires_at: data.expires_at ? new Date(data.expires_at * 1000).toISOString() : null,
            is_expired: data.is_expired,
            cltv_expiry: data.cltv_expiry,
          }, null, 2),
        }],
      };
    } catch (e) {
      return { content: [{ type: "text", text: `Router error: ${e.message}` }] };
    }
  }
);

// Tool: List channels
server.tool(
  "list_channels",
  "List all Lightning channels with capacity, balance, and peer info",
  {},
  async () => {
    if (!LND_HOST) {
      return { content: [{ type: "text", text: "Error: LND node not configured." }] };
    }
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

// ---------------------------------------------------------------
// AI Self-Setup Tools
// ---------------------------------------------------------------

// Tool: Check setup status
server.tool(
  "setup_check_status",
  "Check current AgenticBTC configuration status. Returns what's configured, what's missing, and the recommended next step.",
  {},
  async () => {
    const status = {
      api_url_configured: !!API_URL,
      api_key_configured: !!API_KEY,
      lightning_host_configured: !!LND_HOST,
      lightning_macaroon_configured: !!LND_MACAROON,
      nwc_configured: !!NWC_CONNECTION_STRING,
    };

    // Test API connectivity
    try {
      const { status: httpStatus } = await apiCall("/api/v1/admin/agents");
      status.api_reachable = httpStatus === 200;
    } catch {
      status.api_reachable = false;
    }

    // Test Lightning connectivity
    status.lightning_reachable = false;
    if (LND_HOST && LND_MACAROON) {
      try {
        const res = await fetch(`${LND_HOST}/v1/getinfo`, {
          headers: { "Grpc-Metadata-macaroon": LND_MACAROON },
        });
        status.lightning_reachable = res.status === 200;
      } catch {}
    }

    // Check for agent wallets
    status.has_agent_wallets = false;
    if (status.api_reachable) {
      try {
        const { data } = await apiCall("/api/v1/admin/agents");
        const agents = Array.isArray(data) ? data : (data.agents || []);
        status.has_agent_wallets = agents.length > 0;
      } catch {}
    }

    // Determine next step
    if (!status.api_key_configured) {
      status.recommended_next_step = "Set your API key. Sign up at https://agenticbtc.app/dashboard to get one.";
    } else if (!status.api_reachable) {
      status.recommended_next_step = "API key set but cannot reach the server. Check your AGENTBTC_API_URL and AGENTBTC_API_KEY.";
    } else if (!status.lightning_host_configured) {
      status.recommended_next_step = "Connect a Lightning node. Use setup_configure_lightning with your Voltage or Umbrel node credentials.";
    } else if (!status.lightning_reachable) {
      status.recommended_next_step = "Lightning node configured but unreachable. Use setup_diagnose_issues for details.";
    } else if (!status.has_agent_wallets) {
      status.recommended_next_step = "Everything is configured. Visit your dashboard to create agent wallets: https://agenticbtc.app/dashboard";
    } else {
      status.recommended_next_step = "Everything looks good! Use setup_test_payment_capabilities to verify end-to-end payments.";
    }

    return { content: [{ type: "text", text: JSON.stringify({ success: true, status }, null, 2) }] };
  }
);

// Tool: Configure Lightning node
server.tool(
  "setup_configure_lightning",
  "Configure Lightning node connection. Accepts lndconnect URL or host + macaroon. Validates before saving.",
  {
    lndconnect_url: z.string().optional().describe("lndconnect URL (lndconnect://host:port?macaroon=...)"),
    host: z.string().optional().describe("LND REST API host (e.g. https://your-node.t.voltageapp.io:8080)"),
    macaroon: z.string().optional().describe("Admin macaroon (hex-encoded)"),
  },
  async ({ lndconnect_url, host, macaroon }) => {
    // Parse lndconnect URL if provided
    if (lndconnect_url) {
      try {
        const url = new URL(lndconnect_url);
        host = `https://${url.hostname}:${url.port || 8080}`;
        macaroon = url.searchParams.get("macaroon") || "";
      } catch (e) {
        return { content: [{ type: "text", text: JSON.stringify({ success: false, error: `Failed to parse lndconnect URL: ${e.message}` }) }] };
      }
    }

    if (!host || !macaroon) {
      return { content: [{ type: "text", text: JSON.stringify({ success: false, error: "Provide either lndconnect_url, or both host and macaroon." }) }] };
    }

    try {
      const res = await fetch(`${host}/v1/getinfo`, {
        headers: { "Grpc-Metadata-macaroon": macaroon },
      });
      if (res.status === 200) {
        const data = await res.json();
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              success: true,
              message: "Lightning node connected successfully!",
              node_alias: data.alias || "",
              node_pubkey: data.identity_pubkey || "",
              synced: data.synced_to_chain || false,
              active_channels: data.num_active_channels || 0,
              note: "Set AGENTBTC_LND_HOST and AGENTBTC_LND_MACAROON in your Claude Desktop config to persist this.",
            }, null, 2),
          }],
        };
      }
      const body = await res.text();
      return { content: [{ type: "text", text: JSON.stringify({ success: false, error: `Node returned HTTP ${res.status}: ${body}` }) }] };
    } catch (e) {
      return { content: [{ type: "text", text: JSON.stringify({ success: false, error: `Connection failed: ${e.message}` }) }] };
    }
  }
);

// Tool: Test payment capabilities
server.tool(
  "setup_test_payment_capabilities",
  "Test that AgenticBTC payments work end to end. Checks API, Lightning, channels, and liquidity.",
  {},
  async () => {
    const caps = {
      api_connected: false,
      lightning_connected: false,
      can_create_invoices: false,
      can_send_payments: false,
      channels_available: false,
      outbound_liquidity_sats: 0,
      inbound_liquidity_sats: 0,
    };

    // Test API
    try {
      const { status } = await apiCall("/api/v1/admin/agents");
      caps.api_connected = status === 200;
    } catch {}

    // Test Lightning
    if (LND_HOST && LND_MACAROON) {
      try {
        const res = await fetch(`${LND_HOST}/v1/getinfo`, {
          headers: { "Grpc-Metadata-macaroon": LND_MACAROON },
        });
        caps.lightning_connected = res.status === 200;
      } catch {}

      if (caps.lightning_connected) {
        // Test invoice creation
        try {
          const res = await fetch(`${LND_HOST}/v1/invoices`, {
            method: "POST",
            headers: { "Grpc-Metadata-macaroon": LND_MACAROON, "Content-Type": "application/json" },
            body: JSON.stringify({ value: 1, memo: "AgenticBTC setup test", expiry: "60" }),
          });
          if (res.ok) {
            const data = await res.json();
            caps.can_create_invoices = !!data.payment_request;
          }
        } catch {}

        // Check channel balance
        try {
          const res = await fetch(`${LND_HOST}/v1/balance/channels`, {
            headers: { "Grpc-Metadata-macaroon": LND_MACAROON },
          });
          if (res.ok) {
            const data = await res.json();
            caps.outbound_liquidity_sats = parseInt(data.local_balance?.sat || data.balance || 0);
            caps.inbound_liquidity_sats = parseInt(data.remote_balance?.sat || 0);
            caps.channels_available = caps.outbound_liquidity_sats > 0;
            caps.can_send_payments = caps.outbound_liquidity_sats > 0;
          }
        } catch {}
      }
    }

    caps.fully_operational = caps.api_connected && caps.can_send_payments;
    if (caps.fully_operational) {
      caps.summary = `AgenticBTC is fully operational. You can send up to ${caps.outbound_liquidity_sats} sats and receive up to ${caps.inbound_liquidity_sats} sats.`;
    } else {
      const issues = [];
      if (!caps.api_connected) issues.push("API not connected");
      if (!caps.lightning_connected) issues.push("Lightning node not connected");
      else if (!caps.can_send_payments) issues.push("No outbound liquidity (open a channel or receive funds)");
      caps.summary = `Not fully operational. Issues: ${issues.join(", ")}`;
    }

    return { content: [{ type: "text", text: JSON.stringify({ success: true, capabilities: caps }, null, 2) }] };
  }
);

// Tool: Diagnose issues
server.tool(
  "setup_diagnose_issues",
  "Diagnose AgenticBTC configuration problems. Returns specific error messages with fix instructions.",
  {},
  async () => {
    const issues = [];

    // Check API key
    if (!API_KEY) {
      issues.push({ component: "API Key", status: "missing", error: "No API key configured", fix: "Set AGENTBTC_API_KEY in your Claude Desktop MCP config. Get your key from https://agenticbtc.app/dashboard" });
    } else {
      try {
        const { status } = await apiCall("/api/v1/admin/agents");
        if (status === 200) {
          issues.push({ component: "API Key", status: "ok", error: null, fix: null });
        } else if (status === 401) {
          issues.push({ component: "API Key", status: "invalid", error: "API key rejected (401)", fix: "Generate a new API key from https://agenticbtc.app/dashboard" });
        } else {
          issues.push({ component: "API Key", status: "error", error: `Server returned ${status}`, fix: "AgenticBTC server may be down. Try again in a few minutes." });
        }
      } catch (e) {
        issues.push({ component: "API Server", status: "unreachable", error: e.message, fix: `Check AGENTBTC_API_URL is correct. Current: ${API_URL}` });
      }
    }

    // Check Lightning
    if (!LND_HOST) {
      issues.push({ component: "Lightning Node", status: "not_configured", error: "No Lightning node configured", fix: "Optional. Set AGENTBTC_LND_HOST to your LND REST URL (e.g. https://your-node.t.voltageapp.io:8080)" });
    } else if (!LND_MACAROON) {
      issues.push({ component: "Lightning Macaroon", status: "missing", error: "LND host set but no macaroon", fix: "Set AGENTBTC_LND_MACAROON to your hex-encoded admin macaroon." });
    } else {
      try {
        const res = await fetch(`${LND_HOST}/v1/getinfo`, {
          headers: { "Grpc-Metadata-macaroon": LND_MACAROON },
        });
        if (res.status === 200) {
          const data = await res.json();
          if (!data.synced_to_chain) {
            issues.push({ component: "Lightning Node", status: "syncing", error: "Node not synced yet", fix: "Wait for blockchain sync to complete (can take hours)." });
          } else if ((data.num_active_channels || 0) === 0) {
            issues.push({ component: "Lightning Channels", status: "no_channels", error: "No active channels", fix: "Open a Lightning channel from your Voltage dashboard or Lightning Terminal." });
          } else {
            issues.push({ component: "Lightning Node", status: "ok", error: null, fix: null });
          }
        } else if (res.status === 401) {
          issues.push({ component: "Lightning Macaroon", status: "invalid", error: "Macaroon rejected (401)", fix: "Re-download macaroon from Voltage or re-export from your node." });
        } else {
          issues.push({ component: "Lightning Node", status: "error", error: `HTTP ${res.status}`, fix: "Check the host URL is correct." });
        }
      } catch (e) {
        issues.push({ component: "Lightning Node", status: "unreachable", error: e.message, fix: `Cannot connect to ${LND_HOST}. Verify the node is online.` });
      }
    }

    const allOk = issues.every(i => i.status === "ok" || i.status === "not_configured");
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          healthy: allOk,
          issues,
          summary: allOk ? "All systems healthy!" : `Found ${issues.filter(i => !["ok", "not_configured"].includes(i.status)).length} issue(s) to fix.`,
        }, null, 2),
      }],
    };
  }
);

// Tool: Create first wallet
server.tool(
  "setup_create_first_wallet",
  "Create the user's first agent wallet with sensible defaults (1000 sat per-tx limit, 10000 sat daily budget).",
  {
    wallet_name: z.string().optional().default("my-first-agent").describe("Name for the agent wallet"),
  },
  async ({ wallet_name }) => {
    if (!API_KEY) {
      return { content: [{ type: "text", text: JSON.stringify({ success: false, error: "API key not configured. Set AGENTBTC_API_KEY first." }) }] };
    }
    const { status, data } = await apiCall("/api/v1/agents", {
      method: "POST",
      body: JSON.stringify({ name: wallet_name }),
    });
    if (status === 200 || status === 201) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            success: true,
            message: `Agent wallet '${wallet_name}' created!`,
            agent_id: data.id,
            agent_api_key: data.api_key,
            wallet_name,
            defaults_applied: { per_transaction_limit_sats: 1000, daily_budget_sats: 10000 },
            next_steps: [
              "Fund the wallet by receiving a Lightning payment",
              "Use 'get_agent_balance' to check the balance",
              "Use 'pay_lightning_invoice' to make your first payment",
            ],
          }, null, 2),
        }],
      };
    }
    return { content: [{ type: "text", text: JSON.stringify({ success: false, error: `Failed to create wallet: ${JSON.stringify(data)}` }) }] };
  }
);

// Tool: Get onboarding prompt
server.tool(
  "setup_get_onboarding_prompt",
  "Returns a conversational prompt the AI should use to guide the user through AgenticBTC setup step by step.",
  {},
  async () => {
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          onboarding_prompt: `You are helping a user set up AgenticBTC — a platform that lets AI agents send and receive Bitcoin payments via Lightning Network.

Your job is to guide them through setup conversationally. Be friendly, patient, and explain everything in plain language. One step at a time — never dump multiple questions at once.

---

STEP 1: Check current status
Call setup_check_status first. This tells you exactly what's already configured and what's missing. Use this to skip steps the user has already completed.

---

STEP 2: API Key
If no API key is configured:
- Ask them to open https://agenticbtc.app/dashboard in their browser
- Tell them to create an account if they don't have one (takes 2 minutes)
- Once logged in, go to Settings → API Keys → copy their Owner API Key
- Ask them to paste it here
- Call setup_validate_credentials to confirm it works

---

STEP 3: Lightning Node
Ask: "Do you already have a Lightning Network node set up?"

IF YES — they have a node:
- Ask what type (Voltage, Umbrel, Start9, BTCPay, other)
- For Voltage: ask for their node's REST URL and admin macaroon
  - REST URL format: https://yournode.m.voltageapp.io:8080
  - Macaroon: found in Voltage dashboard → Node → Connection Details → Admin Macaroon (hex)
- For Umbrel: ask for their lndconnect URL
  - Found in: Lightning Node app → ⋯ menu → Connect Wallet → REST Local Network
- Call setup_configure_lightning with their credentials
- Call setup_validate_credentials to test the connection

IF NO — they don't have a node:
- Explain: "Lightning lets your AI agents make instant Bitcoin payments. You'll need a node to use it. The easiest option is Voltage Cloud — it takes about 5 minutes and costs around $20/month."
- Walk them through Voltage signup step by step:
  1. Go to https://voltage.cloud and click "Start Building"
  2. Create an account with email + password
  3. Click "Create Node" → select "LND" → choose "Testnet" (for testing) or "Mainnet"
  4. Pick the smallest plan (Standard is fine to start)
  5. Wait 2-3 minutes for the node to initialize
  6. Once ready, go to your node dashboard → click "Connect" → copy the REST API URL and Admin Macaroon
  7. Paste both here and I'll configure the connection
- After they have credentials, call setup_configure_lightning
- Call setup_validate_credentials to confirm

IF SKIPPING Lightning:
- That's fine — AgenticBTC works without Lightning for wallet management and other payment rails
- Tell them they can add Lightning later from the dashboard Settings

---

STEP 4: Test everything
Call setup_test_payment_capabilities to verify the full stack is working.
Report results clearly — what passed, what failed, and why.

---

STEP 5: Complete onboarding
Call setup_complete_onboarding to mark setup as done and return a summary.
Tell the user:
- Their dashboard: https://agenticbtc.app/dashboard
- To create agent wallets: go to Dashboard → Wallets → Create Wallet
- Wallets are created by the owner through the dashboard — not automatically

---

CRITICAL RULES:
- NEVER create wallets for the user. Ever. Wallet creation is always a deliberate owner action.
- NEVER store or repeat credentials back to the user in plain text after they've been submitted.
- NEVER rush — one question at a time, wait for confirmation before moving on.
- If something fails, call setup_diagnose_issues and explain the fix in plain language.
- Celebrate wins: "✅ API key confirmed!", "⚡ Lightning node connected!", etc.`,
        }, null, 2),
      }],
    };
  }
);

// Tool: Validate credentials
server.tool(
  "setup_validate_credentials",
  "Validate API key and Lightning credentials without making any payments.",
  {
    api_key: z.string().optional().describe("API key to validate"),
    lnd_host: z.string().optional().describe("LND host to validate"),
    lnd_macaroon: z.string().optional().describe("LND macaroon to validate"),
  },
  async ({ api_key, lnd_host, lnd_macaroon }) => {
    const testKey = api_key || API_KEY;
    const testHost = lnd_host || LND_HOST;
    const testMac = lnd_macaroon || LND_MACAROON;
    const results = { api_key_valid: false, lightning_valid: false };

    if (testKey) {
      try {
        const res = await fetch(`${API_URL}/api/v1/admin/agents`, {
          headers: { "X-API-Key": testKey, "Content-Type": "application/json" },
        });
        results.api_key_valid = res.status === 200;
        if (res.status === 401) results.api_key_error = "Invalid API key";
        else if (res.status !== 200) results.api_key_error = `Server returned ${res.status}`;
      } catch (e) {
        results.api_key_error = e.message;
      }
    }

    if (testHost && testMac) {
      try {
        const res = await fetch(`${testHost}/v1/getinfo`, {
          headers: { "Grpc-Metadata-macaroon": testMac },
        });
        if (res.status === 200) {
          const data = await res.json();
          results.lightning_valid = true;
          results.node_alias = data.alias || "";
          results.node_pubkey = data.identity_pubkey || "";
        } else if (res.status === 401) {
          results.lightning_error = "Invalid macaroon";
        } else {
          results.lightning_error = `Node returned ${res.status}`;
        }
      } catch (e) {
        results.lightning_error = e.message;
      }
    }

    results.success = true;
    return { content: [{ type: "text", text: JSON.stringify(results, null, 2) }] };
  }
);

// Tool: Complete onboarding
server.tool(
  "setup_complete_onboarding",
  "Mark onboarding as complete. Returns a summary of everything that was configured.",
  {},
  async () => {
    const summary = {
      api_url: API_URL,
      api_key_set: !!API_KEY,
      lightning_configured: !!(LND_HOST && LND_MACAROON),
    };

    // Get node info
    if (LND_HOST && LND_MACAROON) {
      try {
        const res = await fetch(`${LND_HOST}/v1/getinfo`, {
          headers: { "Grpc-Metadata-macaroon": LND_MACAROON },
        });
        if (res.ok) {
          const data = await res.json();
          summary.node_alias = data.alias || "";
          summary.node_pubkey = data.identity_pubkey || "";
          summary.active_channels = data.num_active_channels || 0;
        }
      } catch {}
    }

    // Get wallet count
    if (API_KEY) {
      try {
        const { status, data } = await apiCall("/api/v1/admin/agents");
        if (status === 200) {
          const agents = Array.isArray(data) ? data : (data.agents || []);
          summary.agent_wallets = agents.length;
        }
      } catch {}
    }

    summary.onboarding_complete = true;
    summary.what_you_can_do = [
      "Create and manage agent wallets",
      "Send and receive Lightning payments",
      "Access L402-protected APIs",
      "Set spending limits and budgets",
      "Monitor transactions and balances",
    ];
    if (summary.lightning_configured) {
      summary.what_you_can_do.push("Route payments through multiple rails with auto-failover");
    }

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          message: "Onboarding complete! AgenticBTC is ready to use.",
          summary,
        }, null, 2),
      }],
    };
  }
);

// ─── X (Twitter) Tools ────────────────────────────────────────────────────────

server.tool(
  "post_tweet",
  "Post a tweet from @agentbtcio. Use for announcing launches, updates, or responding to relevant discussions. Keep under 280 chars.",
  {
    text: z.string().max(280).describe("Tweet text (max 280 characters)"),
    reply_to_tweet_id: z.string().optional().describe("Tweet ID to reply to (optional)"),
  },
  async ({ text, reply_to_tweet_id }) => {
    if (!X_ENABLED) {
      return { content: [{ type: "text", text: JSON.stringify({ success: false, error: "X credentials not configured. Set TWITTER_CONSUMER_KEY, TWITTER_CONSUMER_SECRET, TWITTER_ACCESS_TOKEN, TWITTER_ACCESS_SECRET in Claude Desktop config." }) }] };
    }
    const body = { text };
    if (reply_to_tweet_id) body.reply = { in_reply_to_tweet_id: reply_to_tweet_id };
    const { status, data } = await xPost("/2/tweets", body);
    if (status === 201) {
      return { content: [{ type: "text", text: JSON.stringify({ success: true, tweet_id: data.data.id, url: `https://x.com/agentbtcio/status/${data.data.id}`, text }) }] };
    }
    return { content: [{ type: "text", text: JSON.stringify({ success: false, error: data.detail || data.title || "Post failed", status }) }] };
  }
);

server.tool(
  "get_mentions",
  "Get recent @mentions and replies to @agentbtcio. Use to monitor engagement and find conversations to join.",
  {
    limit: z.number().int().min(1).max(20).default(10).describe("Number of recent mentions to fetch (max 20)"),
  },
  async ({ limit }) => {
    if (!X_BEARER_TOKEN || !X_USER_ID) {
      return { content: [{ type: "text", text: JSON.stringify({ success: false, error: "X bearer token or user ID not configured." }) }] };
    }
    const { status, data } = await xGet(
      `/2/users/${X_USER_ID}/mentions?max_results=${limit}&tweet.fields=created_at,author_id,conversation_id&expansions=author_id&user.fields=username`
    );
    if (status === 200) {
      const users = Object.fromEntries((data.includes?.users || []).map(u => [u.id, u.username]));
      const mentions = (data.data || []).map(t => ({
        id: t.id,
        text: t.text,
        from: "@" + (users[t.author_id] || t.author_id),
        created_at: t.created_at,
        url: `https://x.com/i/status/${t.id}`,
      }));
      return { content: [{ type: "text", text: JSON.stringify({ success: true, count: mentions.length, mentions }) }] };
    }
    return { content: [{ type: "text", text: JSON.stringify({ success: false, error: data.title || "Failed to fetch mentions", status }) }] };
  }
);

server.tool(
  "search_x",
  "Search recent X posts by keyword. Use to find conversations about AI agents, Lightning Network, Bitcoin payments, or AgenticBTC.",
  {
    query: z.string().describe("Search query (e.g. 'AI agents Lightning payments', 'agenticbtc', 'MCP tools bitcoin')"),
    limit: z.number().int().min(1).max(20).default(10).describe("Number of results (max 20)"),
  },
  async ({ query, limit }) => {
    if (!X_BEARER_TOKEN) {
      return { content: [{ type: "text", text: JSON.stringify({ success: false, error: "X bearer token not configured." }) }] };
    }
    const params = new URLSearchParams({ query: `${query} -is:retweet lang:en`, max_results: limit, "tweet.fields": "created_at,author_id", expansions: "author_id", "user.fields": "username" });
    const { status, data } = await xGet(`/2/tweets/search/recent?${params}`);
    if (status === 200) {
      const users = Object.fromEntries((data.includes?.users || []).map(u => [u.id, u.username]));
      const tweets = (data.data || []).map(t => ({
        id: t.id,
        text: t.text,
        from: "@" + (users[t.author_id] || t.author_id),
        created_at: t.created_at,
        url: `https://x.com/i/status/${t.id}`,
      }));
      return { content: [{ type: "text", text: JSON.stringify({ success: true, query, count: tweets.length, tweets }) }] };
    }
    return { content: [{ type: "text", text: JSON.stringify({ success: false, error: data.title || "Search failed", status }) }] };
  }
);

server.tool(
  "get_own_timeline",
  "Get recent tweets posted by @agentbtcio. Use to review posting history before drafting new content.",
  {
    limit: z.number().int().min(1).max(20).default(10).describe("Number of recent tweets to fetch"),
  },
  async ({ limit }) => {
    if (!X_BEARER_TOKEN || !X_USER_ID) {
      return { content: [{ type: "text", text: JSON.stringify({ success: false, error: "X credentials not configured." }) }] };
    }
    const { status, data } = await xGet(
      `/2/users/${X_USER_ID}/tweets?max_results=${limit}&tweet.fields=created_at,public_metrics&exclude=retweets,replies`
    );
    if (status === 200) {
      const tweets = (data.data || []).map(t => ({
        id: t.id,
        text: t.text,
        created_at: t.created_at,
        likes: t.public_metrics?.like_count || 0,
        retweets: t.public_metrics?.retweet_count || 0,
        replies: t.public_metrics?.reply_count || 0,
        url: `https://x.com/agentbtcio/status/${t.id}`,
      }));
      return { content: [{ type: "text", text: JSON.stringify({ success: true, count: tweets.length, tweets }) }] };
    }
    return { content: [{ type: "text", text: JSON.stringify({ success: false, error: data.title || "Failed to fetch timeline", status }) }] };
  }
);

// Start server
const transport = new StdioServerTransport();
await server.connect(transport);
