#!/usr/bin/env node

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { dirname, join } from "path";
import { createInterface } from "readline";
import { homedir } from "os";
import { randomUUID } from "crypto";
import { DASHBOARD_URL, VERSION, checkSetup, createApi } from "../src/account.js";

const command = process.argv[2];
const API_URL_DEFAULT = "https://agenticbtc.io";
const ACTIVATE_URL = "https://agenticbtc.io/activate?utm_source=npm&utm_medium=package&utm_campaign=mcp-onboarding";
const FIREWALL_URL = "https://agenticbtc.io/payment-firewall?utm_source=npm&utm_medium=package&utm_campaign=mcp-onboarding";
const TELEMETRY_URL = process.env.AGENTICBTC_TELEMETRY_URL || "https://agenticbtc.io/api/v1/analytics/npm-event";
const TELEMETRY_DISABLED = /^(1|true|yes|on)$/i.test(process.env.AGENTICBTC_TELEMETRY_DISABLED || "");
const TELEMETRY_EVENTS = new Set([
  "doctor_started", "doctor_completed", "doctor_failed",
  "setup_started", "setup_abandoned", "api_connected", "api_connection_failed", "setup_completed",
  "server_started", "status_started", "status_completed"
]);

function getAnonymousInstallId() {
  const configDir = join(homedir(), ".config", "agenticbtc");
  const idPath = join(configDir, "install-id");
  try {
    if (existsSync(idPath)) {
      const existing = readFileSync(idPath, "utf8").trim();
      if (/^[0-9a-f-]{36}$/i.test(existing)) return existing;
    }
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const installId = randomUUID();
    writeFileSync(idPath, `${installId}\n`, { mode: 0o600 });
    return installId;
  } catch {
    return randomUUID();
  }
}

async function sendTelemetry(eventName, outcome = "attempted") {
  if (TELEMETRY_DISABLED || !TELEMETRY_EVENTS.has(eventName)) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 900);
  try {
    await fetch(TELEMETRY_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        event_name: eventName,
        install_id: getAnonymousInstallId(),
        package_version: VERSION,
        node_major: Number(process.versions.node.split(".")[0]),
        platform: process.platform,
        arch: process.arch,
        outcome
      }),
      signal: controller.signal
    });
  } catch {
    // Analytics must never block or break the CLI.
  } finally {
    clearTimeout(timer);
  }
}

// Cross-platform Claude Desktop config path
function getClaudeConfigPath() {
  const platform = process.platform;
  if (platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json");
  } else if (platform === "win32") {
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
  } else {
    return join(homedir(), ".config", "Claude", "claude_desktop_config.json");
  }
}

// Interactive prompt helper
function prompt(question) {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout
  });
  
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

// Check that the public API answers. Uses no key.
async function checkApi() {
  try {
    return (await fetch(`${API_URL_DEFAULT}/health`)).ok;
  } catch {
    return false;
  }
}

/** Read Claude Desktop's settings. Throws when the file is there but can't be read. */
function readClaudeConfig() {
  const path = getClaudeConfigPath();
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}

function printSetup({ wallet, connected_payment_accounts: accounts, balance_sats: balance, ready_to_pay: ready, next_step: next }) {
  if (wallet) console.log(`  Wallet: ${wallet}`);
  if (accounts) console.log(`  Payment accounts: ${accounts.join(", ") || "none connected"}`);
  if (balance !== undefined) console.log(`  Balance: ${balance} sats`);
  console.log(ready ? "  Ready to pay, inside the owner's limits." : `  Next step: ${next}`);
}

// Commands
async function setup() {
  await sendTelemetry("setup_started");
  console.log("AgenticBTC MCP setup for Claude Desktop\n");
  console.log("Lets Claude check a wallet's balance and limits, and create invoices to get paid. Claude may decline to send bitcoin.\n");
  console.log("You need the agent's own key:");
  console.log(`  1. Create a free account: ${ACTIVATE_URL}`);
  console.log(`  2. In the dashboard, create a wallet: ${DASHBOARD_URL}`);
  console.log("  3. Copy the wallet's key, which is shown once. For a new one, go to Integrations and create an integration key.\n");
  console.log("Want to verify the policy flow first, with no account and no funds?");
  console.log(`  ${FIREWALL_URL}\n`);

  const apiUrl = process.env.AGENTICBTC_API_URL || process.env.AGENTBTC_API_URL || API_URL_DEFAULT;
  const apiKey = await prompt("Paste the agent's own key (or press Enter to exit): ");

  if (!apiKey) {
    await sendTelemetry("setup_abandoned", "no_api_key");
    console.log("\nNo changes were made.");
    console.log("When you have the key, run: npx agenticbtc-mcp@latest start");
    return;
  }

  console.log("\nChecking the key...");
  const api = createApi(apiUrl, apiKey);
  let state;
  try {
    const { status } = await api("/api/v1/me");
    state = [401, 403].includes(status) ? "refused" : status === 200 ? await checkSetup(api, apiKey) : null;
    if (!state) throw new Error(`error ${status}`);
  } catch (error) {
    await sendTelemetry("api_connection_failed", "failed");
    console.log(`❌ Cannot reach AgenticBTC at ${apiUrl} (${error.message}).`);
    console.log("\nSetup is not finished. No changes were made.");
    process.exitCode = 1;
    return;
  }
  if (state === "refused" || state.key_type !== "agent") {
    await sendTelemetry("api_connection_failed", "failed");
    console.log(state === "refused"
      ? "❌ AgenticBTC did not accept this API key."
      : "❌ This is your account key. It gives full control of your account, so keep it to yourself.\n" +
        "   Use the agent's own key instead: in the dashboard, under Integrations, create an integration key for the wallet.");
    console.log("\nSetup is not finished. No changes were made.");
    process.exitCode = 1;
    return;
  }
  await sendTelemetry("api_connected", "success");
  console.log("✅ Key accepted");

  const configPath = getClaudeConfigPath();
  let config;
  try {
    config = readClaudeConfig() || {};
  } catch (error) {
    console.log(`❌ Could not read ${configPath}: ${error.message}`);
    console.log("\nSetup is not finished. No changes were made. Fix that file, then run this again.");
    process.exitCode = 1;
    return;
  }

  // Keep anything else that was set here before, such as a Lightning node.
  const { AGENTBTC_API_KEY, AGENTBTC_API_URL, ...kept } = config.mcpServers?.agenticbtc?.env || {};
  config.mcpServers = {
    ...config.mcpServers,
    agenticbtc: {
      command: "npx",
      args: ["-y", "agenticbtc-mcp@latest", "server"],
      env: { ...kept, AGENTICBTC_API_URL: apiUrl, AGENTICBTC_API_KEY: apiKey },
    },
  };
  try {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  } catch (error) {
    console.log(`❌ Could not save ${configPath}: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  console.log(`✅ Saved to ${configPath}\n`);
  printSetup(state);
  console.log("\nSetup complete. Restart Claude Desktop to load AgenticBTC.");
  console.log("Check it any time with: npx agenticbtc-mcp@latest status");
  await sendTelemetry("setup_completed", "success");
}

async function doctor() {
  await sendTelemetry("doctor_started");
  console.log(`AgenticBTC MCP doctor v${VERSION}\n`);
  const major = Number(process.versions.node.split(".")[0]);
  console.log(`${major >= 18 ? "PASS" : "FAIL"}  Node.js ${process.versions.node} (18+ required)`);

  const reachable = await checkApi();
  console.log(`${reachable ? "PASS" : "FAIL"}  AgenticBTC public API (${API_URL_DEFAULT}/health)`);
  console.log("PASS  No API key required for this check");
  console.log("PASS  No wallet, signer, payment rail, or funds used");
  console.log("\nTry a no-funds policy decision:");
  console.log(`  ${FIREWALL_URL}`);
  console.log("\nCreate an account when you are ready to save policies and connect an agent:");
  console.log(`  ${ACTIVATE_URL}`);

  if (major < 18 || !reachable) {
    await sendTelemetry("doctor_failed", "failed");
    process.exitCode = 1;
  } else {
    await sendTelemetry("doctor_completed", "success");
  }
}

async function status() {
  await sendTelemetry("status_started");
  let claude = {};
  let claudeState;
  try {
    const servers = readClaudeConfig()?.mcpServers || {};
    claude = (servers.agenticbtc || servers.agentbtc)?.env || {};
    claudeState = servers.agenticbtc ? "set up" : servers.agentbtc ? "old AgentBTC setup. Run: npx agenticbtc-mcp@latest start" : "not set up. Run: npx agenticbtc-mcp@latest start";
  } catch (error) {
    claudeState = `could not be read (${error.message})`;
  }
  // The agent runs with Claude Desktop's settings, unless this shell sets its own.
  const env = { ...claude, ...process.env };
  const apiUrl = env.AGENTICBTC_API_URL || env.AGENTBTC_API_URL || API_URL_DEFAULT;
  const apiKey = env.AGENTICBTC_API_KEY || env.AGENTBTC_API_KEY || "";

  console.log(`AgenticBTC MCP status v${VERSION}\n`);
  console.log(`  Claude Desktop: ${claudeState}`);
  console.log(`  API: ${apiUrl}`);
  let reached = true;
  try {
    printSetup(await checkSetup(createApi(apiUrl, apiKey), apiKey));
  } catch (error) {
    reached = false;
    process.exitCode = 1;
    console.log(`  ❌ Cannot reach AgenticBTC (${error.message}).`);
  }
  await sendTelemetry("status_completed", reached ? "success" : "failed");
}

async function server() {
  await sendTelemetry("server_started");
  import("../src/server.js");
}

function help() {
  console.log(`
AgenticBTC: lets AI agents pay and get paid, inside limits their owner sets

Usage:
  npx agenticbtc-mcp start     Guided setup for Claude Desktop (also: setup)
  npx agenticbtc-mcp doctor    Safe no-account connectivity check
  npx agenticbtc-mcp server    Start the MCP server (your AI app runs this)
  npx agenticbtc-mcp status    Show what works and what is still missing
  npx agenticbtc-mcp --help    Show this help message

Examples:
  npx agenticbtc-mcp doctor    # No account, credentials, or funds required
  npx agenticbtc-mcp start     # First-time guided setup
  npx agenticbtc-mcp status    # Check if everything is working

Environment Variables:
  AGENTICBTC_API_URL        AgenticBTC API endpoint (default: https://agenticbtc.io)
  AGENTICBTC_API_KEY        The agent's own key (required)
  AGENTICBTC_ENABLE_PAYMENT_TOOLS  Set to 0 to turn the payment tools off on this computer
  AGENTICBTC_LND_HOST       Lightning node REST API host (optional)
  AGENTICBTC_LND_MACAROON   Lightning node macaroon in hex (optional)
  AGENTICBTC_TELEMETRY_DISABLED  Set to 1 to disable anonymous setup telemetry

Create account: ${ACTIVATE_URL}
No-funds test: ${FIREWALL_URL}
`);
}

// Route commands
switch (command) {
  case "start":
  case "setup":
    setup().catch(console.error);
    break;
  case "server":
    server().catch(console.error);
    break;
  case "status":
    status().catch(console.error);
    break;
  case "doctor":
    doctor().catch(console.error);
    break;
  case "--help":
  case "help":
  case undefined:
    help();
    break;
  default:
    console.log(`Unknown command: ${command}`);
    console.log("Run 'npx agenticbtc-mcp --help' for usage information.");
    process.exit(1);
}
