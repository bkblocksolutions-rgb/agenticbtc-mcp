#!/usr/bin/env node

import { readFileSync, writeFileSync, existsSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { createInterface } from "readline";
import { homedir } from "os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const command = process.argv[2];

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
  try {
    const response = await fetch(`${apiUrl}/health`, {
      headers: apiKey ? { "X-API-Key": apiKey } : {}
    });
    return { status: response.status, ok: response.ok };
  } catch (error) {
    return { status: 0, ok: false, error: error.message };
  }
}

// Commands
async function setup() {
  console.log("🚀 AgenticBTC Setup\n");
  
  const apiUrl = await prompt(`AgenticBTC API URL (https://agenticbtc.app): `) || "https://agenticbtc.app";
  const apiKey = await prompt("AgenticBTC API Key: ");
  
  if (!apiKey) {
    console.log("❌ API Key is required");
    process.exit(1);
  }
  
  console.log("\n⚡ Lightning Node Configuration (optional):");
  const lndHost = await prompt("LND REST API Host (optional): ");
  const lndMacaroon = await prompt("LND Macaroon (hex, optional): ");
  
  // Test API connection
  console.log("\n🔄 Testing API connection...");
  const apiTest = await checkApi(apiUrl, apiKey);
  if (!apiTest.ok) {
    console.log(`⚠️  Warning: Cannot reach API at ${apiUrl} (${apiTest.status})`);
    if (apiTest.error) {
      console.log(`   Error: ${apiTest.error}`);
    }
  } else {
    console.log("✅ API connection successful");
  }
  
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
      console.log(`⚠️  Warning: Could not parse existing config: ${error.message}`);
    }
  }
  
  // Add AgenticBTC server config
  const serverConfig = {
    command: "npx",
    args: ["agenticbtc-mcp", "server"],
    env: {
      AGENTICBTC_API_URL: apiUrl,
      AGENTICBTC_API_KEY: apiKey,
      NODE_TLS_REJECT_UNAUTHORIZED: "0"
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
  
  console.log("\n🎉 Setup complete!");
  console.log("💡 Restart Claude Desktop to load the AgenticBTC MCP server.");
  console.log("🔧 Test with: npx agenticbtc-mcp status");
}

async function status() {
  const apiUrl = process.env.AGENTICBTC_API_URL || process.env.AGENTBTC_API_URL || "https://agenticbtc.app";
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
}

function server() {
  import("../src/server.js");
}

function help() {
  console.log(`
🚀 AgenticBTC - Intelligent Payment Routing for AI Agents

Usage:
  npx agenticbtc-mcp start     Get started (interactive setup)
  npx agenticbtc-mcp setup     Interactive setup for Claude Desktop
  npx agenticbtc-mcp server    Start the MCP server (used by Claude Desktop)
  npx agenticbtc-mcp status    Check configuration and connectivity
  npx agenticbtc-mcp --help    Show this help message

Examples:
  npx agenticbtc-mcp start     # First-time setup
  npx agenticbtc-mcp status    # Check if everything is working

Environment Variables:
  AGENTICBTC_API_URL        AgenticBTC API endpoint (default: https://agenticbtc.app)
  AGENTICBTC_API_KEY        AgenticBTC API key (required)
  AGENTICBTC_LND_HOST       Lightning node REST API host (optional)
  AGENTICBTC_LND_MACAROON   Lightning node macaroon in hex (optional)

More info: https://agenticbtc.app
`);
}

// Route commands
switch (command) {
  case "start":
  case "setup":
    setup().catch(console.error);
    break;
  case "server":
    server();
    break;
  case "status":
    status().catch(console.error);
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
