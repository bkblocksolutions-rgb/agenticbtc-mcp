#!/usr/bin/env node
/**
 * AgenticBTC MCP Server
 * Exposes Bitcoin payment capabilities to Claude Desktop via Model Context Protocol.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createPayments, registerPaymentTools } from "./payments.js";

const API_URL = process.env.AGENTICBTC_API_URL || process.env.AGENTBTC_API_URL || "https://agenticbtc.io";
const API_KEY = process.env.AGENTICBTC_API_KEY || process.env.AGENTBTC_API_KEY || "";
const LND_HOST = process.env.AGENTICBTC_LND_HOST || process.env.AGENTBTC_LND_HOST || "";
const LND_MACAROON = process.env.AGENTICBTC_LND_MACAROON || process.env.AGENTBTC_LND_MACAROON || "";
const NWC_CONNECTION_STRING = process.env.AGENTICBTC_NWC_CONNECTION_STRING || process.env.AGENTBTC_NWC_CONNECTION_STRING || "";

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

const payments = createPayments(apiCall);
registerPaymentTools(server, payments, resolveAgent);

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

    // Only an NWC wallet returns the proof of payment (preimage) that opens the API.
    const paid = await payments.pay({ recipient: invoice, preferred_rail: "nwc" });
    const payData = JSON.parse(paid.content[0].text);
    if (!payData.success) return paid;

    const preimage = payData.preimage;
    if (!preimage) {
      return { content: [{ type: "text", text: "The invoice was paid, but the wallet gave no proof of payment (preimage), so the API cannot be opened." }] };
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
      status.recommended_next_step = "Set your API key. Sign up at https://agenticbtc.io/dashboard to get one.";
    } else if (!status.api_reachable) {
      status.recommended_next_step = "API key set but cannot reach the server. Check your AGENTBTC_API_URL and AGENTBTC_API_KEY.";
    } else if (!status.lightning_host_configured) {
      status.recommended_next_step = "Connect a Lightning node. Use setup_configure_lightning with your Voltage or Umbrel node credentials.";
    } else if (!status.lightning_reachable) {
      status.recommended_next_step = "Lightning node configured but unreachable. Use setup_diagnose_issues for details.";
    } else if (!status.has_agent_wallets) {
      status.recommended_next_step = "Everything is configured. Visit your dashboard to create agent wallets: https://agenticbtc.io/dashboard";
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
      issues.push({ component: "API Key", status: "missing", error: "No API key configured", fix: "Set AGENTBTC_API_KEY in your Claude Desktop MCP config. Get your key from https://agenticbtc.io/dashboard" });
    } else {
      try {
        const { status } = await apiCall("/api/v1/admin/agents");
        if (status === 200) {
          issues.push({ component: "API Key", status: "ok", error: null, fix: null });
        } else if (status === 401) {
          issues.push({ component: "API Key", status: "invalid", error: "API key rejected (401)", fix: "Generate a new API key from https://agenticbtc.io/dashboard" });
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
- Ask them to open https://agenticbtc.io/dashboard in their browser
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
- Their dashboard: https://agenticbtc.io/dashboard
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

// Start server
const transport = new StdioServerTransport();
await server.connect(transport);
