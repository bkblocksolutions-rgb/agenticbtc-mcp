import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const cli = readFileSync(new URL("../bin/agentbtc.js", import.meta.url), "utf8");
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const serverSource = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");

const help = execFileSync(process.execPath, [new URL("../bin/agentbtc.js", import.meta.url).pathname, "--help"], {
  encoding: "utf8",
});

assert.equal(pkg.name, "agenticbtc-mcp");
assert.equal(pkg.version, "1.0.19");
assert.ok(pkg.files.includes("LICENSE"));
assert.match(help, /npx agenticbtc-mcp doctor/);
assert.match(help, /agenticbtc\.io\/activate\?utm_source=npm/);
assert.match(help, /agenticbtc\.io\/payment-firewall\?utm_source=npm/);
assert.match(readme, /npx agenticbtc-mcp@latest doctor/);
assert.match(readme, /npx agenticbtc-mcp@latest start/);
assert.doesNotMatch(readme, /npx agenticbtc setup/);
assert.doesNotMatch(readme, /http:\/\/localhost:8000/);
assert.doesNotMatch(readme, /NODE_TLS_REJECT_UNAUTHORIZED/);
assert.doesNotMatch(cli, /NODE_TLS_REJECT_UNAUTHORIZED/);
assert.match(cli, /No changes were made/);
assert.match(cli, /AGENTICBTC_TELEMETRY_DISABLED/);
assert.match(readme, /Privacy-safe onboarding telemetry/);
assert.match(readme, /never sends API keys, wallet credentials/);
assert.doesNotMatch(cli, /apiKey.*body|lndMacaroon.*body/);
assert.doesNotMatch(serverSource, /Policy check (?:unavailable|failed).*allowing/);
assert.match(cli, /https:\/\/agenticbtc\.io/);
assert.doesNotMatch(cli, /https:\/\/agenticbtc\.app/);
assert.match(serverSource, /api\/public\/payment-firewall\/evaluate/);
assert.doesNotMatch(
  serverSource.slice(serverSource.indexOf('"inspect_x402_challenge"'), serverSource.indexOf('// Start server')),
  /api\/v1\/x402\/v2\/(?:inspect|policy-check)/
);
const lightningAddressTool = serverSource.slice(
  serverSource.indexOf('"send_to_lightning_address"'),
  serverSource.indexOf('// Tool: Universal send_payment')
);
assert.match(lightningAddressTool, /assertPaymentToolsEnabled\(\)/);
assert.doesNotMatch(serverSource, /post_tweet|get_mentions|search_x|get_own_timeline/);
assert.doesNotMatch(serverSource, /TWITTER_CONSUMER_KEY|TWITTER_ACCESS_TOKEN|TWITTER_BEARER_TOKEN/);

console.log("onboarding contract passed");
