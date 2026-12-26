// Setup says it is complete only when the key was accepted, and never replaces a config it can't read.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const cli = new URL("../bin/agentbtc.js", import.meta.url).pathname;
const configFile = {
  darwin: "Library/Application Support/Claude/claude_desktop_config.json",
}[process.platform] || ".config/claude/claude_desktop_config.json";

const api = createServer((request, response) => {
  const ok = request.url === "/api/v1/me" && request.headers["x-api-key"] === "good";
  response.writeHead(ok ? 200 : 401).end("{}");
});
await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${api.address().port}`;

async function setup(key, existing) {
  const home = mkdtempSync(join(tmpdir(), "agenticbtc-"));
  const file = join(home, configFile);
  if (existing) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, existing);
  }
  const child = spawn(process.execPath, [cli, "start"], {
    env: { ...process.env, HOME: home, AGENTICBTC_TELEMETRY_DISABLED: "1" },
  });
  const answers = [url, key, "", ""];
  let output = "";
  child.stdout.on("data", (data) => {
    output += data;
    if (/: $/.test(output) && answers.length) child.stdin.write(`${answers.shift()}\n`);
    if (!answers.length) child.stdin.end();
  });
  const code = await new Promise((resolve) => child.on("close", resolve));
  return { code, output, saved: existsSync(file) ? readFileSync(file, "utf8") : null };
}

const refused = await setup("bad");
assert.equal(refused.code, 1);
assert.match(refused.output, /did not accept this API key/);
assert.doesNotMatch(refused.output, /Setup complete/);
assert.equal(refused.saved, null);

const unreadable = await setup("good", "{broken");
assert.equal(unreadable.code, 1);
assert.equal(unreadable.saved, "{broken");

const accepted = await setup("good", '{"mcpServers":{"other":{"command":"x"}}}');
assert.equal(accepted.code, 0);
assert.match(accepted.output, /Setup complete/);
assert.deepEqual(Object.keys(JSON.parse(accepted.saved).mcpServers), ["other", "agenticbtc"]);

api.close();
console.log("setup is honest");
