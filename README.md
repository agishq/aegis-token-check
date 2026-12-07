# Aegis token check

**Check a Solana token before you buy it.** Paste a mint address and get a 0–100 risk score, a verdict and plain-English reasons in about a second, built from public on-chain data only.

It works three ways:

- **Web page:** https://aegishq.netlify.app/check.html
- **HTTP API:** `GET https://aegishq.netlify.app/api/check?mint=<address>`
- **MCP server** for AI agents: `https://aegishq.netlify.app/mcp`

The free check is free with no account, no wallet and nothing to sign. A paid in-depth check costs 0.05 USDC on Solana, and AI agents can pay for it automatically over **x402**.

> A risk score, not a guarantee and not financial advice. A coin can pass every check and still go to zero.

## What it checks

| Signal | Free | In-depth |
|---|:-:|:-:|
| Mint authority (can more tokens be printed?) | ✓ | ✓ |
| Freeze authority (can your tokens be frozen?) | ✓ | ✓ |
| Token-2022 transfer rules (fees, hooks, blocks) | ✓ | ✓ |
| Top holders and the creator's share | ✓ | ✓ |
| pump.fun staged launch (price move in the launch second, wallets buying with the creator) | ✓ | ✓ |
| Top 10 holders, listed | | ✓ |
| The creator's other pump.fun coins and how they ended | | ✓ |
| The creator's trades of this coin | | ✓ |
| Launch-second buyers and who funded them (bundles) | | ✓ |
| Whether those snipers still hold | | ✓ |

## Add it to an AI agent (MCP)

Any MCP client that supports remote servers (Streamable HTTP) can use it. For example, in a Claude or Cursor MCP config:

```json
{
  "mcpServers": {
    "aegis-token-check": { "url": "https://aegishq.netlify.app/mcp" }
  }
}
```

Tools:

- `check_solana_token` (free). Input: `{ "mint": "<token mint address>" }`
- `deep_check_solana_token` (paid). Input: `{ "mint": "...", "payment_tx": "<signature>" }`, or holder access with `holder_wallet` + `holder_signature`

## HTTP API

```bash
# Free check
curl "https://aegishq.netlify.app/api/check?mint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"

# In-depth check: answers 402 with x402 payment details until paid
curl -i "https://aegishq.netlify.app/api/deep?mint=<address>"
```

- **Free:** 10 checks a minute and 1,000 a day per IP. Over the limit returns 429 with `retry_after_seconds`. Results are cached for 60 seconds.
- **In-depth:** 2 a minute per IP. Without payment it returns **402** with a `PAYMENT-REQUIRED` header (x402 v2, Solana mainnet, USDC, 0.05).
  - x402 clients retry with `PAYMENT-SIGNATURE`.
  - Or send 0.05 USDC to the `pay_to` address in the response and call `/api/deep?mint=...&tx=<signature>`. Each payment works once, within 24 hours.
  - If a result comes back partial, the payment isn't used up and can be retried.

Response (free check, shortened):

```json
{
  "ok": true,
  "mint": "...",
  "score": 40,
  "verdict": "High risk",
  "partial": false,
  "checks": [{ "level": "bad", "title": "Staged launch", "detail": "The price was already 14.7x in the first second..." }],
  "pump_fun": { "graduated": true, "creator_holds_pct": 0 }
}
```

## Run your own copy

It's a static site plus three Netlify Functions (Node 18+).

```bash
npm install
npx netlify-cli dev        # http://localhost:8888
```

Settings (Netlify environment variables), all optional:

| Variable | What it does |
|---|---|
| `SOLANA_RPC` | Your Solana RPC URL. Defaults to the public endpoint, which is heavily rate-limited. |
| `PAY_TO` | Your public wallet address for in-depth payments. Leave unset to switch the paid tier off. |
| `PRICE_USDC` | Price per in-depth check (default `0.05`). |
| `COIN_MINT`, `PRICE_COIN` | Also accept payment in a project token. |
| `HOLDER_MINT`, `HOLDER_MIN`, `HOLDER_DAILY` | Free in-depth checks for holders of a token (signed message, no funds move). |
| `PAY_NETWORK` | `mainnet` (default) or `devnet` for testing. |
| `X402_FACILITATOR` | x402 facilitator URL. |

Never put a private key or recovery phrase in any setting. The code only ever needs public addresses.

## Layout

```
site/                 web pages (home + check page)
netlify/functions/    check.mjs (free API), deep.mjs (paid API), mcp.mjs (MCP server)
netlify/lib/          check-core, deep-core, pay (x402 + receipts), limits (rate limits + cache)
server.json           MCP Registry listing
```

## License

MIT
