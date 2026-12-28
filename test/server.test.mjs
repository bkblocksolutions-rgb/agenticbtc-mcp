// The server as an AI app sees it: an agent's own key works, and an account key waits for the owner.
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startApi } from "./stand-in.mjs";

const api = await startApi();
const cli = new URL("../bin/agentbtc.js", import.meta.url).pathname;

async function connect(key, env = {}) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cli, "server"],
    env: { AGENTICBTC_API_URL: api.url, AGENTICBTC_API_KEY: key, AGENTICBTC_TELEMETRY_DISABLED: "1", ...env },
  }));
  return {
    client,
    names: async () => (await client.listTools()).tools.map((tool) => tool.name),
    use: async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text),
  };
}

const agent = await connect("agent_key");
assert.equal(agent.client.getServerVersion().name, "agenticbtc");
assert.equal((await agent.use("get_agent_balance")).balance_sats, 500);
assert.deepEqual((await agent.use("list_agent_wallets")).agents, [{ id: "a1", name: "Shopper", balance_sats: 500 }]);
const status = await agent.use("setup_check_status");
assert.equal(status.ready_to_pay, false);
assert.match(status.next_step, /not turned on/);
assert.match((await agent.use("create_agent_wallet", { agent_name: "x" })).error, /owner does it in the dashboard/);
assert.ok(!(await agent.names()).includes("get_node_info"));
await agent.client.close();

api.state.calls.length = 0;
const owner = await connect("owner_key");
for (const [name, args] of [["list_agent_wallets", {}], ["delete_agent_wallet", { agent: "Shopper" }], ["send_payment", { recipient: "$carol", amount_sats: 5 }]]) {
  assert.match((await owner.use(name, args)).error, /must be approved first/);
}
assert.deepEqual([...new Set(api.state.calls)], ["GET /api/v1/me", "POST /mcp"]);

api.state.accountKeyAllowed = true;
const created = await owner.use("setup_create_first_wallet");
assert.equal(created.agent_api_key, "agent_new"); // Never lost, even when the limits could not be set
assert.equal(created.limits_sats, null);
assert.match(created.next_steps[0], /limits were not set/);
assert.match((await owner.use("delete_agent_wallet", { agent: "Shop" })).error, /No wallet is called/);
assert.equal((await owner.use("delete_agent_wallet", { agent: "shopper" })).deleted_id, "a1");
assert.match((await owner.use("send_payment", { recipient: "$carol", amount_sats: 5 })).message, /account key/);
await owner.client.close();

const none = await connect("", { AGENTICBTC_LND_HOST: "http://127.0.0.1:9" });
assert.match((await none.use("get_agent_balance")).error, /Add the agent's own key/);
assert.ok((await none.names()).includes("get_node_info"));
await none.client.close();

api.close();
console.log("server passed");
