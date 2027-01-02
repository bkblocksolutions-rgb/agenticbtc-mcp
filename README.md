# AgenticBTC MCP

Govern how AI agents pay and get paid.

AgenticBTC connects MCP-compatible agents to owner-controlled policies, payments, receivables, routing, and verifiable transaction evidence. Owners keep control of credentials and funds.

## Try it safely first

- [Run a no-funds Payment Firewall test](https://agenticbtc.io/payment-firewall?utm_source=npm&utm_medium=package&utm_campaign=mcp-onboarding)
- [Create a free account](https://agenticbtc.io/activate?utm_source=npm&utm_medium=package&utm_campaign=mcp-onboarding)
- [Follow the setup guide](https://agenticbtc.io/activate?utm_source=npm&utm_medium=package&utm_campaign=mcp-onboarding)

The Payment Firewall test requires no account, wallet, signer, or payment credentials. It evaluates a supplied x402 or MCP payment request and returns an allow or block decision plus a downloadable evidence receipt. It does not move funds.

## Requirements

- Node.js 18 or newer
- A free AgenticBTC account and the agent's own key for hosted tools
- An MCP-compatible client. To make payments, use an agent that is willing to send them, such as OpenClaw. Claude Desktop works for balances, limits and invoices, but Claude may decline to send bitcoin
- A connected payment rail only when you are ready to execute real payments

## Install and verify with no account

```bash
npx agenticbtc-mcp@latest doctor
```

`doctor` checks Node.js and the public AgenticBTC API. It uses no credentials, wallet, payment rail, or funds.

## Set up an agent

1. [Create a free account](https://agenticbtc.io/activate?utm_source=npm&utm_medium=package&utm_campaign=mcp-onboarding).
2. In the [dashboard](https://agenticbtc.io/dashboard), create a wallet for the agent and copy its key. The key is shown once. For a new one, go to **Integrations** and create an integration key.
3. For Claude Desktop, run this and paste the agent's key:

   ```bash
   npx agenticbtc-mcp@latest start
   ```

   If you exit without a key, it makes no changes. For another app, use the settings below.
4. Restart the app and ask it: "Check my AgenticBTC setup." It says what works and what is still missing. `npx agenticbtc-mcp@latest status` shows the same.

The agent can now show its balance and limits, and create invoices once Strike is connected. Whether it will send a payment also depends on its AI model: Claude may decline, and OpenClaw with an OpenAI model has paid. To allow payments, the owner does this once in the dashboard:

1. Connect a payment account: Strike, a wallet with Nostr Wallet Connect (NWC), or Coinbase for USDC.
2. Allot some sats to the wallet.
3. In the wallet's settings, set its limits and turn on **Let this agent pay by itself**. It is off until the owner does this.

### Settings for other MCP apps

```json
{
  "mcpServers": {
    "agenticbtc": {
      "command": "npx",
      "args": ["-y", "agenticbtc-mcp@latest", "server"],
      "env": {
        "AGENTICBTC_API_KEY": "the-agents-own-key"
      }
    }
  }
}
```

Do not commit API keys, wallet credentials, macaroons, or private keys.

### Agent key or account key

Give an agent its **own key**. It reaches only its own wallet, and only pays inside the owner's limits.

Your **account key** gives full control of your account, so keep it to yourself. If an agent connects with it, the account tools stay blocked until you allow that in the dashboard, under Settings, which needs the phone check to be on. Payment tools never accept an account key, because it has no agent limits.

## What requires an account

- Public Payment Firewall test, and the `inspect_x402_challenge` and `check_x402_policy` tools: no account, no funds. They return download-only evidence and save no hosted receipt.
- `doctor` and help: no account, no funds
- Wallets, limits and the other tools: a free account and the agent's key
- Real payments: a connected payment account and available funds

Installing this package does not grant access to anyone else's funds and does not create or fund a wallet.

## Tools

| Tool | What it does |
|---|---|
| `setup_check_status` | Shows what works and names the next step |
| `get_agent_balance`, `get_payment_limits`, `list_payment_rails` | Show the balance, the limits and the connected payment accounts |
| `estimate_payment` | Shows what a payment would cost. Never sends anything |
| `send_payment`, `pay_lightning_invoice`, `send_to_lightning_address` | Pay, inside the owner's limits |
| `check_payment` | Shows what happened to a payment or an owner approval |
| `create_lightning_invoice`, `check_invoice` | Get paid over Lightning |
| `create_bitcoin_address`, `check_bitcoin_address` | Get paid on the Bitcoin network, through the owner's Strike account |
| `pause_payments` | Stops this agent's payments. Only the owner can restart them |

`send_payment` pays a Lightning invoice or address, a Strike handle, a Bitcoin address, USDC to a Base address, or a Coinbase user's email. Which of these work depends on the payment accounts the owner connected.

A payment over the single-payment limit waits for the owner's approval in the dashboard. A payment over the daily or
monthly limit is refused. The AgenticBTC server enforces all of this, not this package. If the result of a payment is
unclear, it is reported as unknown and is never sent again.

To turn the payment tools off on one computer, set `AGENTICBTC_ENABLE_PAYMENT_TOOLS=0`. Listing a tool is not evidence
that a payment was made.

## Upgrading from 1.0.x

- Replace an account key in your app's settings with the agent's own key. Until you do, the account tools stay blocked.
- Removed: `access_l402_api`, `decode_invoice` (use `estimate_payment`), `setup_configure_lightning`, `setup_test_payment_capabilities`, `setup_diagnose_issues`, `setup_validate_credentials` and `setup_complete_onboarding` (use `setup_check_status`).
- Tools for your own Lightning node appear only when one is set, as described below.

## Optional Lightning configuration

A Lightning node of your own is optional and not needed to pay or get paid. With `AGENTICBTC_LND_HOST` and `AGENTICBTC_LND_MACAROON` set, the agent also gets tools that show the node's status, channels and history. They change nothing, so use a read-only macaroon.

## Environment variables

| Variable | Purpose | Default |
|---|---|---|
| `AGENTICBTC_API_URL` | Hosted or self-hosted AgenticBTC API | `https://agenticbtc.io` |
| `AGENTICBTC_API_KEY` | The agent's own key | Required for authenticated tools |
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
src/server.js     MCP server
src/payments.js   Payment tools
src/account.js    Keys and setup checks
package.json      npm package metadata
```

## Security and support

- Security-sensitive reports: `support@agenticbtc.io`
- Documentation: [agenticbtc.io/docs](https://agenticbtc.io/docs)
- Issues: [GitHub Issues](https://github.com/BK-Block-Solutions/agenticbtc-mcp/issues)

## License

MIT. See [LICENSE](LICENSE).
