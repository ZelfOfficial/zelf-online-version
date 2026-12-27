# Tron (TRX) backend

Read-only Tron data for the extension, Android and iOS: balances, TRC20 tokens, history, transaction detail and current network prices. Sending TRX or tokens is not part of this module yet.

## Provider and credentials

Balances, history and fees come from [TronGrid](https://developers.tron.network/reference/background). Fiat prices come from Binance and CoinGecko.

```env
TRON_API_URL=https://api.trongrid.io
TRON_API_KEY=your-trongrid-key
# TRON_TIMEOUT_MS=10000
```

**`TRON_API_KEY` is required on any server the apps use.** Without a key TronGrid accepts about one request per second for the whole server, then answers 429 and blocks the caller for a few seconds. One dashboard sends three requests at once, so without a key even a single user gets no history and sometimes no balance (503). Unit tests need no key. Keys are created for free at trongrid.io; keep the key in the server environment, never in a client.

## Canonical derivation

All clients must derive the address at:

```text
m/44'/195'/0'/0/0
```

Shared verification vector:

```text
mnemonic: abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about
address:  TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH
```

`tronAddress` is stored in the Zelf ID `publicData`. New Zelf IDs and recoveries include it. Opening an existing Zelf ID does not add it: the owner adds it from the app with "Add address", which uses the `zelf-ids` address sync.

## API

Every endpoint needs the session JWT. Answers are `{ "data": ... }`; errors are `{ "code", "message" }`.

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/api/tron/address/:address` | Dashboard: TRX balance, tokens, USD value and the 10 latest transactions |
| `GET` | `/api/tron/address/:address/tokens?page=0&show=10` | TRX and known TRC20 tokens |
| `GET` | `/api/tron/address/:address/transactions?page=0&show=10` | History, newest first |
| `GET` | `/api/tron/address/:address/transaction/:id` | Transaction detail |
| `GET` | `/api/tron/address/:address/portfolio` | Value summary |
| `GET` | `/api/tron/energy-tracker` | Current energy, bandwidth and activation prices, in sun |

## Behavior to know

- **An unreadable balance is an error, never a zero.** If only the history fails, the dashboard still answers, with `transactionsUnavailable: true`.
- **`activated: false`** means the account does not exist on the network yet. It can still hold tokens, and they are listed.
- **Only the tokens in `data/common-tokens.json` are shown.** Anyone can create a token called "USDT", so the contract address decides, not the name.
- **Address-poisoning spam is hidden:** zero-value token transfers and incoming payments under 0.001 TRX.
- **The history covers the latest 200 transactions and the latest 200 token transfers** of the address.
- **A price that cannot be read is `"0"`.** USDC and USDJ on Tron no longer trade at 1 USD, so they have no price here.

## Fees

Tron charges energy (contract calls) and bandwidth (bytes). An account without staked TRX pays both in TRX, also when it sends USDT. The prices change by vote, so read them from `/energy-tracker` instead of hard-coding them.

## Tests

```bash
npx jest tests/unit/tron-wallet.test.js tests/unit/tron-scrapping.module.test.js
```
