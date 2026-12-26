#!/usr/bin/env node

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { createInterface } from "readline";
import { homedir } from "os";
import { randomUUID } from "crypto";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageJson = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8"));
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
        package_version: packageJson.version,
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
    return join(homedir(), ".config", "claude", "claude_desktop_config.json");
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

// Check if API is reachable
async function checkApi(apiUrl, apiKey) {
  // /health answers without looking at the key, so a key is checked against /me.
  try {
    const response = await fetch(`${apiUrl}${apiKey ? "/api/v1/me" : "/health"}`, {
      headers: apiKey ? { "X-API-Key": apiKey } : {}
    });
    return { status: response.status, ok: response.ok };
  } catch (error) {
    return { status: 0, ok: false, error: error.message };
  }
}

// Commands
async function setup() {
  await sendTelemetry("setup_started");
  console.log("AgenticBTC MCP setup\n");
  console.log("Control how AI agents pay and get paid with scoped policies and verifiable receipts.\n");
  console.log("No account yet? Create a free owner account and API key here:");
  console.log(`  ${ACTIVATE_URL}\n`);
  console.log("Want to verify the policy flow first, with no account and no funds?");
  console.log(`  ${FIREWALL_URL}\n`);
  
  const apiUrl = await prompt(`AgenticBTC API URL (${API_URL_DEFAULT}): `) || API_URL_DEFAULT;
  const apiKey = await prompt("Paste your AgenticBTC owner API key (or press Enter to exit): ");
  
  if (!apiKey) {
    await sendTelemetry("setup_abandoned", "no_api_key");
    console.log("\nNo changes were made.");
    console.log(`Create your account at ${ACTIVATE_URL}`);
    console.log("Then run: npx agenticbtc-mcp@latest start");
    return;
  }
  
  console.log("\n⚡ Lightning Node Configuration (optional):");
  const lndHost = await prompt("LND REST API Host (optional): ");
  const lndMacaroon = await prompt("LND Macaroon (hex, optional): ");
  
  // Test API connection
  console.log("\n🔄 Testing API connection...");
  const apiTest = await checkApi(apiUrl, apiKey);
  if (!apiTest.ok) {
    await sendTelemetry("api_connection_failed", "failed");
    console.log([401, 403].includes(apiTest.status)
      ? "❌ AgenticBTC did not accept this API key."
      : `❌ Cannot reach AgenticBTC at ${apiUrl} (${apiTest.error || apiTest.status}).`);
    console.log("\nSetup is not finished. No changes were made.");
    process.exitCode = 1;
    return;
  }
  await sendTelemetry("api_connected", "success");
  console.log("✅ API connection successful");
  
  // Prepare Claude Desktop config
  const configPath = getClaudeConfigPath();
  let config = { mcpServers: {} };
  
  if (existsSync(configPath)) {
    try {
      const existing = readFileSync(configPath, "utf8");
      config = JSON.parse(existing);
      if (!config.mcpServers) {
        config.mcpServers = {};
      }
    } catch (error) {
      console.log(`❌ Could not read ${configPath}: ${error.message}`);
      console.log("\nSetup is not finished. No changes were made. Fix that file, then run this again.");
      process.exitCode = 1;
      return;
    }
  }
  
  // Add AgenticBTC server config
  const serverConfig = {
    command: "npx",
    args: ["-y", "agenticbtc-mcp@latest", "server"],
    env: {
      AGENTICBTC_API_URL: apiUrl,
      AGENTICBTC_API_KEY: apiKey
    }
  };
  
  if (lndHost) {
    serverConfig.env.AGENTICBTC_LND_HOST = lndHost;
  }
  if (lndMacaroon) {
    serverConfig.env.AGENTICBTC_LND_MACAROON = lndMacaroon;
  }
  
  config.mcpServers.agenticbtc = serverConfig;
  
  // Create config directory if needed
  try {
    const configDir = dirname(configPath);
    if (!existsSync(configDir)) {
      const { mkdirSync } = await import("fs");
      mkdirSync(configDir, { recursive: true });
    }
  } catch (error) {
    console.log(`❌ Could not create config directory: ${error.message}`);
    process.exit(1);
  }
  
  // Write config
  try {
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    console.log(`\n✅ Configuration saved to: ${configPath}`);
  } catch (error) {
    console.log(`❌ Could not write config: ${error.message}`);
    process.exit(1);
  }
  
  console.log("\nSetup complete.");
  await sendTelemetry("setup_completed", "success");
  console.log("Restart Claude Desktop to load the AgenticBTC MCP server.");
  console.log("Verify with: npx agenticbtc-mcp@latest status");
}

async function doctor() {
  await sendTelemetry("doctor_started");
  console.log(`AgenticBTC MCP doctor v${packageJson.version}\n`);
  const major = Number(process.versions.node.split(".")[0]);
  console.log(`${major >= 18 ? "PASS" : "FAIL"}  Node.js ${process.versions.node} (18+ required)`);

  const apiTest = await checkApi(API_URL_DEFAULT, "");
  console.log(`${apiTest.ok ? "PASS" : "FAIL"}  AgenticBTC public API (${API_URL_DEFAULT}/health)`);
  console.log("PASS  No API key required for this check");
  console.log("PASS  No wallet, signer, payment rail, or funds used");
  console.log("\nTry a no-funds policy decision:");
  console.log(`  ${FIREWALL_URL}`);
  console.log("\nCreate an account when you are ready to save policies and connect an agent:");
  console.log(`  ${ACTIVATE_URL}`);

  if (major < 18 || !apiTest.ok) {
    await sendTelemetry("doctor_failed", "failed");
    process.exitCode = 1;
  } else {
    await sendTelemetry("doctor_completed", "success");
  }
}

async function status() {
  await sendTelemetry("status_started");
  const apiUrl = process.env.AGENTICBTC_API_URL || process.env.AGENTBTC_API_URL || API_URL_DEFAULT;
  const apiKey = process.env.AGENTICBTC_API_KEY || process.env.AGENTBTC_API_KEY || "";
  const lndHost = process.env.AGENTICBTC_LND_HOST || process.env.AGENTBTC_LND_HOST || "";
  
  console.log("📊 AgenticBTC Status\n");
  
  console.log("Configuration:");
  console.log(`  API URL: ${apiUrl}`);
  console.log(`  API Key: ${apiKey ? "✅ Set" : "❌ Not set"}`);
  console.log(`  LND Host: ${lndHost || "❌ Not configured"}`);
  console.log(`  LND Macaroon: ${(process.env.AGENTICBTC_LND_MACAROON || process.env.AGENTBTC_LND_MACAROON) ? "✅ Set" : "❌ Not set"}`);
  
  console.log("\n🔄 Testing API connection...");
  const apiTest = await checkApi(apiUrl, apiKey);
  if (apiTest.ok) {
    console.log("✅ API connection successful");
  } else {
    console.log(`❌ API connection failed (${apiTest.status})`);
    if (apiTest.error) {
      console.log(`   Error: ${apiTest.error}`);
    }
  }
  
  if (lndHost && (process.env.AGENTICBTC_LND_MACAROON || process.env.AGENTBTC_LND_MACAROON)) {
    const macaroon = process.env.AGENTICBTC_LND_MACAROON || process.env.AGENTBTC_LND_MACAROON;
    console.log("\n🔄 Testing LND connection...");
    try {
      const lndRes = await fetch(`${lndHost}/v1/getinfo`, {
        headers: { "Grpc-Metadata-macaroon": macaroon }
      });
      if (lndRes.ok) {
        const lndData = await lndRes.json();
        console.log("⚡ LND connection successful");
        console.log(`   Node: ${lndData.alias} (${lndData.identity_pubkey?.slice(0, 20)}...)`);
        console.log(`   Channels: ${lndData.num_active_channels}`);
      } else {
        console.log(`❌ LND connection failed (${lndRes.status})`);
      }
    } catch (error) {
      console.log(`❌ LND connection error: ${error.message}`);
    }
  }
  
  const configPath = getClaudeConfigPath();
  console.log(`\n🔧 Claude Desktop config: ${configPath}`);
  if (existsSync(configPath)) {
    try {
      const config = JSON.parse(readFileSync(configPath, "utf8"));
      if (config.mcpServers?.agenticbtc) {
        console.log("✅ AgenticBTC server configured in Claude Desktop");
      } else if (config.mcpServers?.agentbtc) {
        console.log("⚠️  Old AgentBTC config found — run 'npx agenticbtc-mcp start' to upgrade");
      } else {
        console.log("⚠️  AgenticBTC server not found in Claude Desktop config");
        console.log("   Run: npx agenticbtc-mcp start");
      }
    } catch (error) {
      console.log(`❌ Could not read config: ${error.message}`);
    }
  } else {
    console.log("❌ Claude Desktop config not found");
    console.log("   Run: npx agenticbtc-mcp start");
  }
  await sendTelemetry("status_completed", apiTest.ok ? "success" : "failed");
}

async function server() {
  await sendTelemetry("server_started");
  import("../src/server.js");
}

function help() {
  console.log(`
🚀 AgenticBTC - Intelligent Payment Routing for AI Agents

Usage:
  npx agenticbtc-mcp start     Guided account and MCP setup
  npx agenticbtc-mcp doctor    Safe no-account connectivity check
  npx agenticbtc-mcp setup     Interactive setup for Claude Desktop
  npx agenticbtc-mcp server    Start the MCP server (used by Claude Desktop)
  npx agenticbtc-mcp status    Check configuration and connectivity
  npx agenticbtc-mcp --help    Show this help message

Examples:
  npx agenticbtc-mcp doctor    # No account, credentials, or funds required
  npx agenticbtc-mcp start     # First-time guided setup
  npx agenticbtc-mcp status    # Check if everything is working

Environment Variables:
  AGENTICBTC_API_URL        AgenticBTC API endpoint (default: https://agenticbtc.io)
  AGENTICBTC_API_KEY        AgenticBTC API key (required)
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
