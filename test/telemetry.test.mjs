import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";


const events = [];
const server = createServer((request, response) => {
  let body = "";
  request.on("data", chunk => { body += chunk; });
  request.on("end", () => {
    events.push(JSON.parse(body));
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"ok":true}');
  });
});

await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
const tempHome = mkdtempSync(join(tmpdir(), "agenticbtc-telemetry-"));
const cliPath = new URL("../bin/agentbtc.js", import.meta.url).pathname;

function runSetup(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, "start"], {
      env: {
        ...process.env,
        HOME: tempHome,
        AGENTICBTC_TELEMETRY_URL: `http://127.0.0.1:${address.port}/npm-event`,
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let answeredApiUrl = false;
    let answeredApiKey = false;
    child.stdout.on("data", chunk => {
      stdout += chunk;
      if (!answeredApiUrl && stdout.includes("AgenticBTC API URL")) {
        answeredApiUrl = true;
        child.stdin.write("\n");
      } else if (answeredApiUrl && !answeredApiKey && stdout.includes("Paste your AgenticBTC owner API key")) {
        answeredApiKey = true;
        child.stdin.write("\n");
        child.stdin.end();
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

try {
  const first = await runSetup();
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /No changes were made/);
  assert.deepEqual(events.map(event => event.event_name), ["setup_started", "setup_abandoned"]);
  assert.equal(events[0].package_version, "1.0.19");
  assert.equal(events[0].install_id, events[1].install_id);
  assert.deepEqual(Object.keys(events[0]).sort(), [
    "arch", "event_name", "install_id", "node_major", "outcome", "package_version", "platform"
  ]);
  const savedId = readFileSync(join(tempHome, ".config", "agenticbtc", "install-id"), "utf8").trim();
  assert.equal(savedId, events[0].install_id);

  events.length = 0;
  const optedOut = await runSetup({ AGENTICBTC_TELEMETRY_DISABLED: "1" });
  assert.equal(optedOut.code, 0, optedOut.stderr);
  assert.equal(events.length, 0);
} finally {
  await new Promise(resolve => server.close(resolve));
  rmSync(tempHome, { recursive: true, force: true });
}

console.log("telemetry contract passed");
