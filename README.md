# AgenticBTC MCP

Govern how AI agents pay and get paid.

AgenticBTC connects MCP-compatible agents to owner-controlled policies, payments, receivables, routing, and verifiable transaction evidence. Owners keep control of credentials and funds.

## Try it safely first

- [Run a no-funds Payment Firewall test](https://agenticbtc.io/payment-firewall?utm_source=npm&utm_medium=package&utm_campaign=mcp-onboarding)
- [Create a free account and API key](https://agenticbtc.io/activate?utm_source=npm&utm_medium=package&utm_campaign=mcp-onboarding)
- [Follow the setup guide](https://agenticbtc.io/activate?utm_source=npm&utm_medium=package&utm_campaign=mcp-onboarding)

The Payment Firewall test requires no account, wallet, signer, or payment credentials. It evaluates a supplied x402 or MCP payment request and returns an allow or block decision plus a downloadable evidence receipt. It does not move funds.

## Requirements

- Node.js 18 or newer
- A free AgenticBTC owner account and API key for hosted tools
- An MCP-compatible client such as OpenClaw or Claude Desktop
- A connected payment rail only when you are ready to execute real payments

## Install and verify with no account

```bash
npx agenticbtc-mcp@latest doctor
```

`doctor` checks Node.js and the public AgenticBTC API. It uses no credentials, wallet, payment rail, or funds.

## Connect your agent

```bash
npx agenticbtc-mcp@latest start
```

The guided setup shows the account-creation URL before asking for an API key. If you exit without a key, it makes no configuration changes.

## Manual MCP configuration

```json
{
  "mcpServers": {
    "agenticbtc": {
      "command": "npx",
      "args": ["-y", "agenticbtc-mcp@latest", "server"],
      "env": {
        "AGENTICBTC_API_URL": "https://agenticbtc.io",
        "AGENTICBTC_API_KEY": "your-owner-api-key"
      }
    }
  }
}
```

Do not commit API keys, wallet credentials, macaroons, or private keys.

## What requires an account

- Public Payment Firewall test: no account, free, no funds
- `doctor` and help: no account, free, no funds
- Saved policies, scoped agent keys, hosted receipts, and connected AgenticBTC tools: free account and API key required
- Real payments: configured owner-controlled rail and available funds required

Installing this package does not grant access to anyone else's funds and does not create or fund a wallet.

The two Payment Firewall tools, `inspect_x402_challenge` and
`check_x402_policy`, use the public no-account evaluation boundary. They return
download-only evidence and do not save a hosted receipt. Other hosted tools may
require an account, an eligible plan, and an API key.

## Agents that pay and get paid

The owner sets up the wallet and its limits once, in the AgenticBTC dashboard:

1. Connect a payment account: Strike, a wallet with Nostr Wallet Connect (NWC), or Coinbase for USDC.
2. Open the agent's wallet, set its limits, and turn on **Let this agent pay by itself**. It is off until the owner does this.
3. Set `AGENTICBTC_API_KEY` to the **agent's own key**. The payment tools refuse an owner key, because it has no agent limits.

The agent can then use:

| Tool | What it does |
|---|---|
| `pay_lightning_invoice`, `send_to_lightning_address`, `send_payment` | Pay, inside the owner's limits |
| `create_lightning_invoice`, `check_invoice` | Get paid, and see when an invoice is paid |
| `check_payment` | See what happened to a payment or an owner approval |
| `get_payment_limits`, `pause_payments` | See the limits, or stop this agent's payments |

A payment over the single-payment limit waits for the owner's approval in the dashboard. A payment over the daily or
monthly limit is refused. The AgenticBTC server enforces all of this, not this package. If the result of a payment is
unclear, it is reported as unknown and is never sent again.

To turn the payment tools off on one computer, set `AGENTICBTC_ENABLE_PAYMENT_TOOLS=0`. Listing a tool is not evidence
that a payment was made.

## Optional Lightning configuration

Lightning is optional. For an LND-compatible node, set `AGENTICBTC_LND_HOST` and `AGENTICBTC_LND_MACAROON` using credentials scoped to the actions you intend to allow.

## Environment variables

| Variable | Purpose | Default |
|---|---|---|
| `AGENTICBTC_API_URL` | Hosted or self-hosted AgenticBTC API | `https://agenticbtc.io` |
| `AGENTICBTC_API_KEY` | The agent's own key, or an owner key for managing wallets | Required for authenticated tools |
| `AGENTICBTC_ENABLE_PAYMENT_TOOLS` | Set to `0` to turn the payment tools off on this computer | On, inside the owner's limits |
| `AGENTICBTC_LND_HOST` | Optional LND REST host | Unset |
| `AGENTICBTC_LND_MACAROON` | Optional LND macaroon | Unset |
| `AGENTICBTC_TELEMETRY_DISABLED` | Set to `1` to disable anonymous onboarding telemetry | Unset |

Legacy `AGENTBTC_*` variable names remain accepted for compatibility. New setups should use `AGENTICBTC_*`.

## Privacy-safe onboarding telemetry

The CLI sends best-effort anonymous milestones so AgenticBTC can measure whether package downloads become working integrations. Events include `doctor`, guided setup, API connectivity, and MCP server startup. The payload is limited to a random local installation ID, event name, package version, Node major version, operating system, architecture, and outcome.

It never sends API keys, wallet credentials, macaroons, private keys, payment details, destinations, amounts, prompts, or configuration contents. Set `AGENTICBTC_TELEMETRY_DISABLED=1` to opt out. Telemetry failures never block the CLI.

## Development

```bash
npm install
npm test
```

```text
bin/agentbtc.js   CLI setup, status, and server launcher
src/server.js     MCP server implementation
package.json      npm package metadata
```

## Security and support

- Security-sensitive reports: `support@agenticbtc.io`
- Documentation: [agenticbtc.io/docs](https://agenticbtc.io/docs)
- Issues: [GitHub Issues](https://github.com/bkblocksolutions-rgb/agenticbtc-mcp/issues)

## License

MIT. See [LICENSE](LICENSE).
