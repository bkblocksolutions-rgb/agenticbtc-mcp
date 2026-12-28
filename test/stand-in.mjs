// A stand-in for the AgenticBTC API, with one agent and its owner.
import { createServer } from "node:http";

export async function startApi() {
  const state = { blocked: "The owner has not turned on payments by this agent", accountKeyAllowed: false, calls: [] };
  const server = createServer((request, response) => {
    const key = request.headers["x-api-key"];
    const isOwner = key === "owner_key";
    const wallet = { agent_id: "a1", name: "Shopper", balance_sats: 500 };
    const refusal = { detail: { error: "owner_key_not_approved", message: "This is your account key. An agent must be approved first." } };
    const ownerOnly = [403, { detail: "Owner access required" }];
    const answers = {
      "GET /api/v1/me": [200, isOwner ? { is_owner: true } : { agent_id: "a1", name: "Shopper" }],
      "GET /api/v1/balance": [200, isOwner ? { balance_sats: 500, wallets: [wallet] } : wallet],
      "GET /api/v1/payments/rails": [200, { rails: [{ rail: "strike", connected: true }, { rail: "nwc", connected: false }] }],
      "GET /api/v1/agents/a1/payment-settings": [200, { blocked_reason: state.blocked }],
      "POST /mcp": isOwner && !state.accountKeyAllowed ? [403, refusal] : [200, { result: {} }],
      "POST /api/v1/agents": isOwner ? [200, { id: "a2", api_key: "agent_new" }] : ownerOnly,
      "PUT /api/v1/agents/a2/policy": [401, { detail: { error: "step_up_required", message: "Enter the 6-digit code." } }],
      "DELETE /api/v1/agents/a1": isOwner ? [200, { success: true }] : ownerOnly,
    };
    const call = `${request.method} ${request.url}`;
    state.calls.push(call);
    const [status, body] = ["agent_key", "owner_key"].includes(key) ? answers[call] || [404, { detail: `No ${call}` }] : [401, { detail: "Invalid API key" }];
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, state, close: () => server.close() };
}
