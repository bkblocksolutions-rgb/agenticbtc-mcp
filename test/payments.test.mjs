import assert from "node:assert/strict";
import { createPayments } from "../src/payments.js";

const AGENT = { status: 200, data: { agent_id: "a1" } };
const PREPARED = { status: 200, data: { payment_intent: "token" } };
const PAID = { status: 200, data: { success: true, status: "completed", attempt_id: "pay_1", amount_sats: 5, total_sats: 6, recipient: "$carol", rail: "strike" } };

function setup(answers = {}, env = {}) {
  const calls = [];
  const all = { "/api/v1/me": AGENT, "/api/v1/payment-intents/prepare": PREPARED, "/api/v1/send": PAID, ...answers };
  const payments = createPayments(async (path, options = {}) => {
    calls.push({ path, headers: options.headers, body: options.body && JSON.parse(options.body) });
    const answer = all[path];
    if (answer instanceof Error) throw answer;
    assert.ok(answer, `unexpected call to ${path}`);
    return answer;
  }, env);
  return { payments, sends: () => calls.filter((call) => call.path === "/api/v1/send"), calls };
}
const read = (result) => JSON.parse(result.content[0].text);

{ // Prepared and sent once, with the same body and key
  const { payments, sends, calls } = setup();
  const result = read(await payments.pay({ recipient: "$carol", amount_sats: 5, memo: "", amount_usd: undefined }));
  assert.equal(result.success, true);
  const prepared = calls.find((call) => call.path.endsWith("/prepare")).body;
  assert.deepEqual(prepared.request_body, { recipient: "$carol", amount_sats: 5 });
  assert.equal(prepared.route, "/api/v1/send");
  assert.deepEqual(sends()[0].body, prepared.request_body);
  assert.equal(sends()[0].headers["Idempotency-Key"], prepared.idempotency_key);
  assert.equal(sends()[0].headers["X-Payment-Intent"], "token");
}

for (const [answers, env, expected] of [
  [{ "/api/v1/me": { status: 200, data: { is_owner: true } } }, {}, /account key/],
  [{ "/api/v1/me": { status: 401, data: {} } }, {}, /not accepted/],
  [{ "/api/v1/me": new Error("offline") }, {}, /Nothing was sent/],
  [{}, { AGENTICBTC_ENABLE_PAYMENT_TOOLS: "0" }, /turned off/],
  [{ "/api/v1/payment-intents/prepare": { status: 403, data: { detail: "The owner has not turned on payments by this agent" } } }, {}, /not turned on/],
  [{ "/api/v1/payment-intents/prepare": new Error("offline") }, {}, /Nothing was sent/],
]) { // Never reaches the payment
  const { payments, sends } = setup(answers, env);
  const result = await payments.pay({ recipient: "$carol", amount_sats: 5 });
  assert.equal(result.isError, true);
  assert.equal(read(result).status, "not_sent");
  assert.match(read(result).message, expected);
  assert.equal(sends().length, 0);
}

for (const [answer, status, expected] of [
  [new Error("socket hang up"), "unknown", /Do not send it again/],
  [{ status: 500, data: { detail: "?" } }, "unknown", /Do not send it again/],
  [{ status: 202, data: { success: false, status: "pending", attempt_id: "pay_1", detail: "not confirmed" } }, "pending", /not confirmed/],
  [{ status: 502, data: { success: false, status: "failed", attempt_id: "pay_1", detail: "Nothing was sent." } }, "failed", /Nothing/],
  [{ status: 422, data: { detail: "Payment blocked: Exceeds daily limit" } }, "not_sent", /daily limit/],
  [{ status: 503, data: { detail: "Live payment execution is temporarily disabled" } }, "not_sent", /disabled/],
  [{ status: 403, data: { detail: { code: "owner_approval_required", message: "Too big.", owner_approval_id: "apr_1" } } }, "waiting_for_owner", /owner_approval_id/],
]) { // Reported honestly and never retried
  const { payments, sends } = setup({ "/api/v1/send": answer });
  const result = read(await payments.pay({ recipient: "$carol", amount_sats: 5 }));
  assert.deepEqual([result.success, result.status], [false, status]);
  assert.match(result.message, expected);
  assert.equal(sends().length, 1);
}

{ // Invoices go to the route that credits the agent's wallet
  const invoice = { status: 200, data: { bolt11: "lnbc1", invoice_id: "i1", amount_sats: 5 } };
  const { payments } = setup({ "/api/v1/receive/invoice": invoice, "/api/v1/receive/invoice/i1": { status: 200, data: { status: "credited", invoice: { amount_sats: 5 } } } });
  assert.equal(read(await payments.createInvoice({ amount_sats: 5, description: "x" })).invoice, "lnbc1");
  assert.equal(read(await payments.checkInvoice({ invoice_id: "i1" })).paid, true);
}

console.log("payment tools passed");
