/**
 * Paying and getting paid through AgenticBTC with an agent's own key.
 *
 * The owner turns payments on and sets the limits in the dashboard, and the
 * server enforces them. Each payment is prepared first and then sent once, under
 * one key, so it can never be made twice. Nothing here retries a payment.
 */

import crypto from "node:crypto";
import { z } from "zod";
import { reason } from "./account.js";

const reply = (value) => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
const refuse = (message, extra = {}) => ({ ...reply({ success: false, status: "not_sent", message, ...extra }), isError: true });

const NOT_KNOWN = "The answer was lost, so this payment may or may not have gone through. " +
  "Do not send it again. Use check_payment to see what happened.";

export function createPayments(apiCall, env = process.env) {
  /** Return why this setup may not pay, or null. */
  async function whyNotAllowed() {
    if (/^(0|false|no)$/i.test(env.AGENTICBTC_ENABLE_PAYMENT_TOOLS || "")) {
      return "Payments are turned off on this computer by AGENTICBTC_ENABLE_PAYMENT_TOOLS.";
    }
    const { status, data } = await apiCall("/api/v1/me");
    if (status === 200 && data?.agent_id) return null;
    if (status === 200) {
      return "This is an account key, which has no agent limits. Use the agent's own key: " +
        "in the dashboard, under Integrations, create an integration key for the wallet.";
    }
    return "The API key was not accepted.";
  }

  async function pay(request, route = "/api/v1/send") {
    const body = Object.fromEntries(Object.entries(request).filter(([, value]) => value !== undefined && value !== ""));
    const key = crypto.randomUUID();
    let intent;
    try {
      const blocked = await whyNotAllowed();
      if (blocked) return refuse(blocked);
      const prepared = await apiCall("/api/v1/payment-intents/prepare", {
        method: "POST",
        body: JSON.stringify({ route, request_body: body, idempotency_key: key }),
      });
      if (prepared.status !== 200) return refuse(reason(prepared.data, prepared.status));
      intent = prepared.data.payment_intent;
    } catch (e) {
      return refuse(`Could not reach AgenticBTC: ${e.message}. Nothing was sent.`);
    }

    let status, data;
    try {
      ({ status, data } = await apiCall(route, {
        method: "POST",
        headers: { "Idempotency-Key": key, "X-Payment-Intent": intent },
        body: JSON.stringify(body),
      }));
    } catch {
      return reply({ success: false, status: "unknown", message: NOT_KNOWN });
    }

    if (data?.detail?.code === "owner_approval_required") {
      return reply({
        success: false,
        status: "waiting_for_owner",
        message: `${data.detail.message} It is sent as soon as the owner approves it in the dashboard, so do not send it again. ` +
          "Use check_payment with owner_approval_id to see what happened.",
        owner_approval_id: data.detail.owner_approval_id,
        expires_at: data.detail.expires_at,
      });
    }
    if (data?.attempt_id) {
      const { success, status: state, attempt_id, amount_sats, network_fee_sats, total_sats, recipient, rail, asset, asset_amount, preimage, detail } = data;
      return reply({
        success, status: state, attempt_id, amount_sats, network_fee_sats, total_sats, recipient, rail, asset, asset_amount,
        preimage, message: success ? `Paid ${asset ? `${asset_amount} ${asset}` : `${amount_sats} sats`} to ${recipient}` : detail,
      });
    }
    // The server answers 5xx without a payment attempt only when sending is switched off (503).
    if (status >= 500 && status !== 503) return reply({ success: false, status: "unknown", message: NOT_KNOWN });
    return refuse(reason(data, status));
  }

  async function ask(path, options) {
    try {
      const { status, data } = await apiCall(path, options);
      return status === 200 ? { data } : { status, problem: refuse(reason(data, status), { status: "error" }) };
    } catch (e) {
      return { problem: refuse(`Could not reach AgenticBTC: ${e.message}`, { status: "error" }) };
    }
  }

  async function checkPayment({ attempt_id, owner_approval_id }) {
    if (attempt_id) {
      const { data, problem } = await ask(`/api/v1/payment-attempts/${encodeURIComponent(attempt_id)}/check`, { method: "POST" });
      return problem || reply(data);
    }
    if (owner_approval_id) {
      const { data, problem } = await ask(`/api/v1/agent-payments/approvals/${encodeURIComponent(owner_approval_id)}`);
      return problem || reply(data);
    }
    const recent = await ask("/api/v1/payment-attempts?limit=10");
    if (recent.problem) return recent.problem;
    const approvals = await ask("/api/v1/agent-payments/approvals");
    if (approvals.problem) return approvals.problem;
    return reply({ recent_payments: recent.data.attempts, approvals: approvals.data.approvals });
  }

  /** Create an invoice that is credited to the agent's wallet when paid. */
  async function createInvoice({ amount_sats, description }, agentId) {
    const { data, status, problem } = await ask("/api/v1/receive/invoice", {
      method: "POST",
      body: JSON.stringify({ amount_sats, description, ...(agentId ? { agent_id: agentId } : {}) }),
    });
    if (status === 503 && !agentId) {
      // No Strike or NWC account is connected. The owner may have a Lightning node instead.
      const node = await ask("/api/v1/invoices", { method: "POST", body: JSON.stringify({ amount_sats, description }) });
      if (node.data?.invoice) {
        return reply({ success: true, invoice: node.data.invoice, payment_hash: node.data.payment_hash, amount_sats, description });
      }
    }
    if (problem) return problem;
    return reply({
      success: true, invoice: data.bolt11, invoice_id: data.invoice_id, amount_sats: data.amount_sats, description,
      expires_at: data.expires_at, message: "Share this invoice with the payer. Use check_invoice to see when it is paid.",
    });
  }

  async function checkInvoice({ invoice_id }) {
    const { data, problem } = await ask(`/api/v1/receive/invoice/${encodeURIComponent(invoice_id)}`);
    if (problem) return problem;
    return reply({ invoice_id, paid: data.status === "credited", status: data.status, amount_sats: data.invoice?.amount_sats });
  }

  /** Get a Bitcoin address whose payments are added to the agent's wallet. */
  async function createAddress({ amount_sats, description }, agentId) {
    const { data, problem } = await ask("/api/v1/receive/address", {
      method: "POST",
      body: JSON.stringify({ amount_sats, description, ...(agentId ? { agent_id: agentId } : {}) }),
    });
    if (problem) return problem;
    return reply({
      success: true, address_id: data.id, address: data.address, uri: data.uri, requested_sats: data.requested_sats,
      message: "Give the payer the address or the uri. The wallet gets what arrives, after one confirmation. Use check_bitcoin_address to see it.",
    });
  }

  async function checkAddress({ address_id }) {
    const { data, problem } = await ask(`/api/v1/receive/address/${encodeURIComponent(address_id)}`);
    if (problem) return problem;
    const { address, status, requested_sats, received_sats, confirming_sats, payments, checked } = data;
    return reply({ success: true, address_id, address, status, requested_sats, received_sats, confirming_sats, payments, checked });
  }

  /** Show what a payment would cost. Never sends anything. */
  async function estimate({ recipient, amount_sats }) {
    const { data, problem } = await ask("/api/v1/payments/estimate", { method: "POST", body: JSON.stringify({ recipient, amount_sats }) });
    return problem || reply(data);
  }

  async function rails({ recipient }) {
    const { data, problem } = await ask(`/api/v1/payments/rails${recipient ? `?recipient=${encodeURIComponent(recipient)}` : ""}`);
    return problem || reply(data);
  }

  async function ownAgentId() {
    const { data, problem } = await ask("/api/v1/me");
    if (problem) return { problem };
    return data.agent_id ? { id: data.agent_id } : { problem: refuse("Use the agent's own key for this.", { status: "error" }) };
  }

  async function limits() {
    const agent = await ownAgentId();
    if (agent.problem) return agent.problem;
    const { data, problem } = await ask(`/api/v1/agents/${agent.id}/payment-settings`);
    return problem || reply(data);
  }

  async function pause() {
    const agent = await ownAgentId();
    if (agent.problem) return agent.problem;
    const { problem } = await ask(`/api/v1/agents/${agent.id}/payments/pause`, { method: "POST" });
    return problem || reply({ success: true, message: "Payments by this agent are paused. Only the owner can restart them." });
  }

  return { pay, checkPayment, createInvoice, checkInvoice, createAddress, checkAddress, estimate, rails, limits, pause };
}

export function registerPaymentTools(server, payments, findWallet) {
  const sats = z.number().int().positive();
  const fee = z.number().int().nonnegative().optional().describe("Most to set aside for Lightning fees, in sats (default 100)");

  server.tool(
    "create_lightning_invoice",
    "Create a Lightning invoice so this agent's wallet gets paid",
    {
      amount_sats: sats.describe("Amount in satoshis"),
      description: z.string().optional().default("AgenticBTC MCP payment").describe("Invoice description"),
      agent: z.string().optional().describe("Wallet name or ID. Only needed with an account key"),
    },
    async ({ agent, ...invoice }) => payments.createInvoice(invoice, agent && (await findWallet(agent)).agent_id)
  );

  server.tool(
    "check_invoice",
    "See whether an invoice made with create_lightning_invoice has been paid",
    { invoice_id: z.string().describe("The invoice_id from create_lightning_invoice") },
    (args) => payments.checkInvoice(args)
  );

  server.tool(
    "create_bitcoin_address",
    "Get a Bitcoin address (bc1...) so this agent's wallet gets paid on the Bitcoin network. For small or quick payments, create_lightning_invoice is better",
    {
      amount_sats: sats.optional().describe("Amount to suggest to the payer. They can send more or less"),
      description: z.string().max(250).optional().describe("Your own note on what the payment is for. The payer doesn't see it"),
      agent: z.string().optional().describe("Wallet name or ID. Only needed with an account key"),
    },
    async ({ agent, ...request }) => payments.createAddress(request, agent && (await findWallet(agent)).agent_id)
  );

  server.tool(
    "check_bitcoin_address",
    "See what has arrived at an address made with create_bitcoin_address. A payment is added to the wallet after one confirmation, usually 10 minutes to an hour",
    { address_id: z.string().describe("The address_id from create_bitcoin_address") },
    (args) => payments.checkAddress(args)
  );

  server.tool(
    "estimate_payment",
    "Show what a payment would cost now with each connected account, and how such payments have gone before. Never sends anything.",
    {
      recipient: z.string().describe("Who would be paid"),
      amount_sats: sats.optional().describe("Amount in satoshis. Leave out for an invoice"),
    },
    (args) => payments.estimate(args)
  );

  server.tool(
    "list_payment_rails",
    "Show which payment accounts (Strike, NWC wallet, Coinbase) are connected, and which of them can pay a recipient",
    { recipient: z.string().optional().describe("Who would be paid") },
    (args) => payments.rails(args)
  );

  server.tool(
    "pay_lightning_invoice",
    "Pay a Lightning invoice from this agent's wallet, inside the limits its owner set",
    { invoice: z.string().describe("BOLT11 Lightning invoice to pay"), fee_limit_sats: fee },
    ({ invoice, ...rest }) => payments.pay({ recipient: invoice.trim(), ...rest })
  );

  server.tool(
    "send_to_lightning_address",
    "Send sats to a Lightning address (user@domain.com) from this agent's wallet, inside the limits its owner set",
    {
      address: z.string().describe("Lightning address (e.g. user@domain.com)"),
      amount_sats: sats.describe("Amount in satoshis to send"),
      comment: z.string().optional().default("").describe("Optional comment for the recipient"),
      fee_limit_sats: fee,
    },
    ({ address, comment, ...rest }) => payments.pay({ recipient: address.trim(), memo: comment, ...rest })
  );

  server.tool(
    "send_payment",
    "Send a payment from this agent's wallet, inside the limits its owner set. Pays a Lightning invoice, a Lightning address " +
      "(user@domain.com), a Strike handle ($username), a Bitcoin address (bc1...), USDC to a Base address (0x...), or a Coinbase user's email.",
    {
      recipient: z.string().describe("Lightning invoice, Lightning address, Strike handle ($username), Bitcoin address (bc1...), Base address (0x...) or Coinbase email"),
      amount_sats: sats.optional().describe("Amount in satoshis. Leave out for an invoice"),
      amount_usd: z.number().positive().optional().describe("Amount in US dollars, instead of amount_sats"),
      amount_usdc: z.number().positive().optional().describe("Amount in USDC, sent through Coinbase"),
      preferred_rail: z.enum(["strike", "nwc", "coinbase"]).optional().describe("Payment account to use. For a Coinbase email, use coinbase"),
      memo: z.string().optional().default("").describe("Optional note"),
      fee_limit_sats: fee.describe("Most the fee may be, in sats. Lightning: 100 if left out. A Bitcoin address: the owner's own setting"),
    },
    ({ recipient, ...rest }) => payments.pay({ recipient: recipient.trim(), ...rest })
  );

  server.tool(
    "check_payment",
    "See what happened to a payment or an owner approval. Without an id, lists this agent's recent ones. Never sends anything.",
    {
      attempt_id: z.string().optional().describe("The attempt_id of a payment"),
      owner_approval_id: z.string().optional().describe("The id of an owner approval"),
    },
    (args) => payments.checkPayment(args)
  );

  server.tool("get_payment_limits", "Show what this agent may pay: limits, allowed recipients and whether payments are on", {}, () => payments.limits());

  server.tool("pause_payments", "Stop all payments by this agent. Only the owner can restart them.", {}, () => payments.pause());
}
