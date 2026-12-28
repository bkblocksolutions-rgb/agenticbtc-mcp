// Setup takes only an agent's own key, never replaces a config it can't read, and says what is still missing.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startApi } from "./stand-in.mjs";

const cli = new URL("../bin/agentbtc.js", import.meta.url).pathname;
const configFile = {
  darwin: "Library/Application Support/Claude/claude_desktop_config.json",
}[process.platform] || ".config/Claude/claude_desktop_config.json";
const api = await startApi();

async function run(command, home, key, env = {}) {
  const child = spawn(process.execPath, [cli, command], {
    env: { PATH: process.env.PATH, HOME: home, AGENTICBTC_TELEMETRY_DISABLED: "1", ...env },
  });
  let output = "";
  child.stdout.on("data", (data) => { output += data; });
  child.stdin.end(key ? `${key}\n` : "");
  return { code: await new Promise((resolve) => child.on("close", resolve)), output };
}

async function setup(key, existing) {
  const home = mkdtempSync(join(tmpdir(), "agenticbtc-"));
  const file = join(home, configFile);
  if (existing) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, existing);
  }
  const result = await run("start", home, key, { AGENTICBTC_API_URL: api.url });
  return { ...result, home, saved: existsSync(file) ? readFileSync(file, "utf8") : null };
}

for (const [key, expected] of [["wrong", /did not accept this API key/], ["owner_key", /This is your account key/]]) {
  const refused = await setup(key);
  assert.equal(refused.code, 1);
  assert.match(refused.output, expected);
  assert.doesNotMatch(refused.output, /Setup complete/);
  assert.equal(refused.saved, null);
}

const unreadable = await setup("agent_key", "{broken");
assert.equal(unreadable.code, 1);
assert.equal(unreadable.saved, "{broken");

const accepted = await setup("agent_key", JSON.stringify({
  theme: "dark", mcpServers: { other: { command: "x" }, agenticbtc: { env: { AGENTBTC_API_KEY: "old", AGENTICBTC_LND_HOST: "node" } } },
}));
assert.equal(accepted.code, 0);
assert.match(accepted.output, /Next step: The owner has not turned on payments by this agent\. The owner does this/);
assert.match(accepted.output, /Setup complete/);
const saved = JSON.parse(accepted.saved);
assert.equal(saved.theme, "dark");
assert.deepEqual(Object.keys(saved.mcpServers), ["other", "agenticbtc"]);
assert.deepEqual(saved.mcpServers.agenticbtc.env, {
  AGENTICBTC_LND_HOST: "node", AGENTICBTC_API_URL: api.url, AGENTICBTC_API_KEY: "agent_key",
});

// Status uses the key that setup saved.
api.state.blocked = null;
const status = await run("status", accepted.home);
assert.equal(status.code, 0);
assert.match(status.output, /Claude Desktop: set up/);
assert.match(status.output, /Ready to pay/);

api.close();
console.log("setup is honest");
