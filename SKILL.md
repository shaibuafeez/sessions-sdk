---
name: sui-sessions
description: Add approve-once session keys to a Sui protocol with @yosuku/sessions. A person approves a spending limit once in their own wallet (an amount per action, per week, and an end date), and a session key (a bot, a browser tab, a device, an AI agent) then acts for them inside that limit, through the protocol's own Move module only. Use for auto-pay, subscriptions, recurring buys, trading or betting bots, AI agents that spend for a user, popup-free or one-click flows, "session keys", "spending limits" or "allowances" on Sui.
---

# Sessions on Sui with @yosuku/sessions

You are adding sessions to a Sui protocol. When you are done:

- the person approves once, in their own wallet: an amount per action, an amount per window (a week by default), and an end date;
- a session key acts for them without popups, through one function of the protocol's own Move module;
- Sui's allowance and the `yosuku_sessions` library refuse anything outside the limit, and the owner can pause or revoke at any time, from any wallet.

Source, spec and a working example: https://github.com/shaibuafeez/sessions-sdk. The rules every app must keep are in `SPEC.md` there. Read it before writing the module.

## 0. Before you start

1. Run `sui --version`. You need **1.82 or newer**: allowances do not exist before it, and every test fails with `UNEXPECTED_VERIFIER_ERROR` (code 2017) in `sui::funds_accumulator`. Publishing to mainnet needs a CLI that knows mainnet's current protocol (see step 5). If it is older, ask the user to update (`brew upgrade sui`, or `suiup`).
2. Run `node --version`. You need Node 22 or newer (Node 20 works with `@mysten/sui` 2.x).
3. Settle two things with the user before writing any Move. Ask if they did not say:
   - **The one action** the session key may take (charge a subscription, buy a coin, place an order, deposit into a vault).
   - **Where the money ends up.** It must be one of: the owner's own address; a destination the owner fixes when they approve; or a position only the owner can withdraw. The session key must never choose a recipient. If the user wants that, explain that it lets a leaked key drain the allowance to itself, and stop.

## 1. Scaffold

**A new app.** Run this and you have a module that already follows the standard, with passing tests:

```bash
npx @yosuku/sessions init <name>        # lower case with underscores: tips, auto_save, my_bot
cd <name>/move/<name> && sui move test
```

It writes `move/<name>/` (your module and tests), `move/vendor/yosuku_sessions/` (the library, with its mainnet publish record), `sessions.config.json` and `example.mjs`.

**An existing Move package.** Vendor the library beside it instead:

1. `npm install @yosuku/sessions @mysten/sui`
2. Copy `node_modules/@yosuku/sessions/move/sessions/` to `move/vendor/yosuku_sessions/`, **including `Published.toml`**. That file makes your package link to the library already on mainnet instead of publishing a second copy.
3. In your `Move.toml`, under `[dependencies]`: `yosuku_sessions = { local = "../vendor/yosuku_sessions" }` (adjust the path).
4. Your `sui` and `std` dependencies must resolve to the same framework as the library's `Move.toml` (git `MystenLabs/sui`, rev `719fb2960ccfbf9f4d33041f8ea5146d30671696`). If the build reports conflicting dependencies, align them.

## 2. Write the module

Follow this shape exactly: the client calls these functions by position.

```move
module my_protocol::my_app;

use std::internal;
use sui::allowance::{Allowance, AllowanceProposal, AllowanceWithdrawal};
use sui::balance::Balance;
use sui::clock::Clock;
use sui::coin;
use sui::dynamic_field as df;
use yosuku_sessions::session::{Self, Registry, Session};

/// A1. One app type: a struct with `drop` and nothing else.
public struct MyApp has drop {}

/// What this app remembers about a session. Here: the destination the owner fixed.
public struct Destination has copy, drop, store {}

/// A2. Owner-signed, once. Shape: (registry, proposal, max_spend, ...yours, clock, ctx). One type argument: the coin.
public fun open<C>(registry: &mut Registry, proposal: AllowanceProposal<Balance<C>>, max_spend: u64, destination: address, clock: &Clock, ctx: &mut TxContext) {
    let mut s = session::open<C, MyApp>(registry, proposal, max_spend, internal::permit<MyApp>(), clock, ctx);
    df::add(session::uid_mut(&mut s, internal::permit<MyApp>()), Destination {}, destination);
    session::share(s);
}

/// A2. Session-key-signed. Shape: (session, allowance, withdrawal, ...yours, clock, ctx). One type argument: the coin.
/// The money comes only from `session::spend`.
public fun act<C>(s: &mut Session<MyApp>, allowance: &mut Allowance<Balance<C>>, withdrawal: AllowanceWithdrawal<Balance<C>>, clock: &Clock, ctx: &mut TxContext) {
    let money = session::spend(s, allowance, withdrawal, internal::permit<MyApp>(), clock, ctx);
    // A3. The one action. `money` must end where the owner agreed, never at an address the key passes in.
    coin::send_funds(coin::from_balance(money, ctx), destination(s));
}

public fun destination(s: &Session<MyApp>): address { *df::borrow(session::uid(s), Destination {}) }
```

The rules, from `SPEC.md`:

- **A1.** One app type, `has drop`, named after the app. The client assumes the module name in PascalCase (`my_app` becomes `MyApp`); otherwise pass `appType` to `defineApp`.
- **A2.** The two shapes above. Your own arguments go between `max_spend` and `clock` in `open`, and between `withdrawal` and `clock` in each action. Take money only from `session::spend`. Never call `sui::allowance::app_balance_spend` or `rotate_spender` yourself: the pause, the per-spend cap and the check on which key spends hold only when the money comes through `session::spend`.
- **A3.** The money has a stated destination. Say which kind in the module's doc comment.
- **A4.** Anything an action produces (bought coins, change, winnings, refunds) goes to the owner, or is held where only the owner can take it.
- **A5.** Never expose a function that returns your app's permit, or a session's `&mut UID`, to another module.
- **A6.** If the package is upgradeable, tell the user that their app's page must say so, and who holds the upgrade key.

The owner's controls already exist in the library (`session::pause`, `resume`, `set_max_spend`, and Sui's `allowance::revoke`). Do not write your own.

## 3. Test

Start from the tests `init` writes (`move/<name>/tests/`). They use `allowance::propose_for_app`, `allowance::new_withdrawal_for_testing` and `test_scenario`. Keep at least these four, adapted to your action:

| Test | Expect |
| --- | --- |
| The key acts | The money is exactly where the owner agreed, and the session key holds none of it |
| One action over `max_spend` | Abort `4` in `yosuku_sessions::session` |
| Someone other than the key acts | Abort `2` in `yosuku_sessions::session` |
| Spending past the window | Abort `sui::allowance::EExceedsRateLimit` |

Add a test for every rule your action adds (a slippage bound, a fixed pool, a minimum). Run `sui move test` and do not continue until it passes.

## 4. Try it on a local network

Do this before anything touches mainnet. The repository's `test/local.e2e.mjs` is a complete working run to copy.

1. In another terminal: `caffeinate -i sui start --with-faucet --force-regenesis` (on a Mac, `caffeinate -i` stops sleep from stalling the network).
2. Build with the library bundled in (it is not published locally), naming testnet for both the CLI and the build, whatever the CLI's active environment is:

   ```bash
   sui move --client.env testnet build -e testnet --dump-bytecode-as-base64 --with-unpublished-dependencies --path move/<name>
   ```

   The package knows only `testnet` and `mainnet`, so a plain build with a `local` active environment fails ("Active environment local does not correspond to any of environments defined for the package"), and the CLI fetches the framework from its active environment, so a stopped local network fails with "tcp connect error". This command reads the framework from testnet (it needs the internet, not your local network). Then publish those modules in a transaction (see the test file).
3. Use the published package as both your app and the library:

```ts
const app = defineApp(
  { package: pkg, module: '<name>', coinType: '0x2::sui::SUI', network: 'localnet', sessions: { package: pkg, registry } },
  { grpcUrl: 'http://127.0.0.1:9000' },
);
```

`registry` is the object of type `<pkg>::session::Registry` created by the publish: read it from the publish's `objectTypes` (`include: { effects: true, objectTypes: true }`), and the package id from the changed object whose `outputState` is `PackageWrite`. `app.act()` always takes `owner`. (`ownerOf` and `waitForSession` read Sui's GraphQL, which a plain local network does not run: start it with `sui start --with-faucet --with-graphql --with-indexer --force-regenesis`, which needs Postgres installed, or pass `owner` to `waitForSession`.)

To try a web page without real money, dApp Kit's `<WalletProvider enableUnsafeBurner>` gives an in-page wallet on the local network.

## 5. Publish (the user's step)

Publishing to mainnet spends SUI from the user's own CLI wallet. **Ask before you run it, and say what it costs.** The starter from `init` (one module, linked to the library already on mainnet) cost about **1.05 SUI** of gas to publish on December 17, 2026, nearly all of it computation; the wallet needs about 1.2 SUI. Price it first without signing, from `move/<name>`:

```bash
sui client --client.env mainnet publish --dry-run     # shows the gas; nothing is signed
sui client --client.env mainnet publish               # the user's go-ahead first
```

Pass `--client.env mainnet` rather than switching the user's active environment. The CLI must be new enough for mainnet's current protocol: 1.82.3 could no longer dry-run against it in December 2026, 1.86 could. The dry run is also the compatibility check (public nodes no longer answer JSON-RPC calls such as `sui_getProtocolConfig`). If it fails with a protocol or version error, ask the user to update Sui. Any gas budget under about 1.1 SUI fails with `InsufficientGas`.

**When the user's SUI is in a browser wallet** (Slush), not the CLI, publish from the page. Build the bytes for mainnet (one module, linked to the library already there):

```bash
sui move --client.env mainnet build -e mainnet --dump-bytecode-as-base64 --path move/<name>
```

Without `--client.env mainnet` this fails while the CLI's active environment is testnet ("Object 0xa0bb... not found"): dependencies are read from the active environment. In the page: `tx.transferObjects([tx.publish({ modules, dependencies })], owner)`, signed in their wallet; the package id is the changed object whose `outputState` is `PackageWrite`. Put the package id into `sessions.config.json` (or your `defineApp` call). On mainnet the client already knows the library's ids (package `0x7f25fcf3e7bcb1fb3fcf535f52bb96f978e8caea5e9a741079c673c755b2c27e`, registry `0x0d80a707c5b0cc12f68d879c0248192f8071347b4ff75fadc05c9c5242a0e2bd`). It is not published on testnet; there, pass `sessions: { package, registry }` from your own publish of the library.

## 6. The client

```ts
import { defineApp, newSessionKey, sessionKeyFromSecret, deriveSessionKey } from '@yosuku/sessions';
import { fileStore } from '@yosuku/sessions/node';

const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';   // 6 decimals
// The store records request ids, so a retried action never runs twice. Use your database in production.
const app = defineApp({ package: '0x…', module: 'my_app', coinType: USDC }, { store: fileStore('./.sessions') });

// The session key. Store `secret` in an environment variable or secret store, never in code, logs or chat.
const { key, secret } = newSessionKey();        // later: sessionKeyFromSecret(secret)
// Many users? deriveSessionKey(masterSecret, userId) gives each one their own key from one 32-byte secret.

// The owner's one approval: a Transaction for THEIR wallet to sign (dapp-kit, Slush, any Sui wallet).
// app.funding(sameOptions) first tells you what it puts in and what is short; show the owner.
const approval = await app.openTx({
  owner, agent: key.toSuiAddress(),
  maxSpend: 10_000_000n, perWindow: 25_000_000n, days: 30,   // $10 an action, $25 a week, 30 days
  label: 'My app',                                           // shown in wallets
  extra: (tx) => [tx.pure.address(destination)],             // your open's own arguments, in order
});

// Store `owner` with the key when they approve. From then on, the key's whole turn in one call.
// It simulates first; a refusal signs nothing. requestId is required: name the action (an order id) and reuse it on a
// retry. A retry of a cut-off attempt finds it on chain, or sends the same signed transaction again; never twice.
// Signed requests expire after the next epoch. Any `extra` must build the same arguments every time (no clock, no random).
// "No answer from Sui" is not a failure: the request may still run. Retry with the same requestId; never a new id.
const digest = await app.act({ signer: key, owner, fn: 'act', amount: 5_000_000n, requestId: 'order-0001' });

// Reading and the owner's controls (owner-signed, in their wallet):
const all = await app.sessions(owner);                       // each 'on' | 'paused' | 'expired' | 'revoked'
const live = await app.session(owner, key.toSuiAddress());   // or null
const pause = live && app.manageTx(live, 'pause');          // 'resume' | 'revoke' | { maxSpend: 5_000_000n }; anything else throws
```

**The approval in a web page.** Use `@mysten/dapp-kit` 1.1.x: it needs `@mysten/sui` 2.x, so install `@mysten/sui@2` in that app (this SDK works with 2.37 or newer and with 3). On `@mysten/sui` 3 use `@mysten/dapp-kit-react` instead; the snippet below is for 1.1.x. dApp Kit 1.x makes a JSON-RPC client by default, and public nodes no longer serve JSON-RPC, so hand it a gRPC client, and execute through gRPC (its default execute calls `executeTransactionBlock`, which the gRPC client does not have). This ran on mainnet with Slush:

```jsx
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { fromBase64 } from '@mysten/sui/utils';
import { SuiClientProvider, WalletProvider, useSignAndExecuteTransaction } from '@mysten/dapp-kit';

const client = new SuiGrpcClient({ network: 'mainnet', baseUrl: 'https://fullnode.mainnet.sui.io:443' });
const app = defineApp(config, { client });

<SuiClientProvider networks={{ mainnet: {} }} defaultNetwork="mainnet" createClient={() => client}>
  <WalletProvider autoConnect slushWallet={{ name: 'My app' }}>{/* your app */}</WalletProvider>
</SuiClientProvider>

// In a component:
const { mutateAsync: signAndExecute } = useSignAndExecuteTransaction({
  execute: async ({ bytes, signature }) => {
    const r = await client.executeTransaction({ transaction: fromBase64(bytes), signatures: [signature], include: { effects: true } });
    if (r.FailedTransaction) throw new Error('Failed on chain');
    return { digest: r.Transaction.digest };
  },
});
await signAndExecute({ transaction: await app.openTx({ owner, agent, maxSpend, perWindow, days }) });
```

Things that trip people up:

- **Amounts are bigints in the coin's smallest unit.** USDC has 6 decimals: $5 is `5_000_000n`. SUI has 9. A plain number is refused.
- **One action at a time per key.** `act` queues one key's calls in a process (parallel calls are fine; they run one after another) and finishes a cut-off earlier request first. Run each key in one process, or keep the key's SUI in its address balance.
- **Networks.** `network: 'testnet'` or `'localnet'` in the config picks that network's endpoints.
- **Request ids** are 8 to 80 letters, digits, `_` or `-` (`order-0001`, not `ab-1`). A retry with the same id returns the same digest and moves no money: do not count it as a second payment.
- **Never assume coin objects exist** in transactions you build. Many wallets hold SUI only in the address balance.
- **Payees receive into their address balance,** not as coin objects (the starter uses `coin::send_funds`), so tools that list only coins show 0; read `getBalance` (`addressBalance`). To move it on, `tx.splitCoins(tx.gas, [amount])` works from the address balance; about 0.001 SUI can stay behind.
- **Reading gas and balances.** A gas payment entry with version 0 is an address-balance reservation, not a coin. Storage rebates land in the address balance when gas is paid from it (a revoke returns about 0.007 SUI): do not read that rise as coins being swept.
- **What it costs on mainnet** (December 2026): publishing the starter about 1.05 SUI; `openTx` about 0.017 SUI (mostly storage); `topUpTx` about 0.0001; one `act` about 0.00016; a revoke pays back about 0.007.
- **Gas.** The session key pays its own gas. Send its address a little SUI (0.1 SUI lasts a long time). It never holds the owner's money.
- **Or the app pays** (0.8.0): `defineApp(config, { store, sponsor: gasSponsor(config, { signer: gasKey, functions: ['<fn>'], maxGas: 10_000_000n, allow }) })`. The gas key needs SUI in its **address balance** (`0x2::coin::send_funds`), not in coins. If the session key is in a browser or on a device, keep the gas key on the server: `sponsor: { address, sign }`, where `sign` posts the bytes to a route that authenticates the caller and returns `gasSponsor(...).sign({ bytes })`. Always pass `allow`: check that `sender` is the caller's own key and limit how often it may ask, because anyone can name any key and open a session.
- **Address balance.** Allowances spend the owner's address balance. `openTx` puts one window's worth there (`perWindow`, less what is already in it), in the same signature; for SUI it names the coins that pay its gas, takes the amount from them and leaves 0.1 SUI for gas. `fund: 'lifetime'` or an amount asks for more. If the wallet holds less, `openTx` refuses; ask for less or pass `ifShort: 'fund-part'`. For later windows the owner signs `app.topUpTx({ owner, upTo })`; money they deposit as coin objects needs that move before a session can spend it. Many wallets (Slush among them) can hold all their SUI in the address balance with no coin objects: then there is nothing to move, `openTx` needs nothing more when that balance covers the window, and `topUpTx` says "The wallet has none of this coin to put in". That is not an error to work around.
- **Your own actions in a bigger transaction:** `app.call(tx, session, fn, amount, extra)` adds the action to a transaction you build yourself; then `app.execute(tx, key)`.
- **The owner is yours to keep.** `act` always takes `owner`. Anyone can name any key in an approval (it only ever spends the namer's money), so a lookup by key can turn ambiguous at any time. Save the owner when they approve; `ownerOf(agent)` finds it once and refuses to guess between two.

### Sign a device in by QR code

When the thing that acts is not where the person's wallet is (a bot, a robot, a terminal, a browser on another computer), the device makes its own key and shows a QR code; the person approves on their phone; the device waits on chain.

```ts
import { newSessionKey, signInRequest, readSignIn, qrCode, slushLink } from '@yosuku/sessions';

// The device.
const { key, secret } = newSessionKey();   // the secret stays on this device
const request = signInRequest({ approveUrl: 'https://your.app/approve', agent: key.toSuiAddress(), device: 'Kitchen robot' });
qrCode(request.slushUrl);            // <svg> string for a page; qrCode(request.slushUrl, 'text') for a terminal
request.code;                        // "414 044": show it beside the QR
const session = await app.waitForSession(key.toSuiAddress());   // AppSession or null after 10 min; { signal } to stop
// Store session.owner; show "Signed in to the wallet ending <last 4>".

// The approve page (opens inside Slush from the QR, or in any browser with a Sui wallet).
const ask = readSignIn(location.href);   // { agent, device, code }; throws on a link with no key
// Show ask.device, ask.code and the limits (C1), then the wallet signs:
await signAndExecute({ transaction: await app.openTx({ owner: account.address, agent: ask.agent, maxSpend, perWindow, days, extra }) });
```

- `slushUrl` is `https://my.slush.app/browse/<your page, encoded>`: a phone camera opens Slush on it. `request.url` is the plain page.
- `approveUrl` must be https (http only on localhost). Your page's own query parameters are kept; `agent` and `device` are added.
- The device name is cleaned to plain words, 40 characters at most. Show it as the device's claim, never as markup.
- `waitForSession` throws "More than one wallet approved this key" when two wallets name it: make a new key and code, do not pick one.
- In a browser, use `WebCryptoSigner.generate({ extractable: false })` from `@mysten/webcrypto-signer` as the device's key; any `Signer` works with `act`.
- For Bitcoin Higher or Lower the approve page already exists: `qrCode(slushLink(session.approvalLink(limits)))`, then `session.waitForOwner()`.
- The starter's `sign-in.mjs` is the device side, ready to run: `APPROVE_URL=https://your.app/approve node sign-in.mjs`.

## 7. What the owner must see (client and wallet rules)

- **C1.** Before they sign: the amount per action, per week (or window), the end date, and your package id, in their units ("$10 a charge", not `10000000`).
- **C2.** Name sessions for people (`label`). The wallet shows the label.
- **C3.** List their sessions with `app.sessions(owner)` and offer pause, resume and revoke for each. Revoke must keep working even if your app is gone: it is Sui's own `allowance::revoke`.
- **C6.** Give every action a request id and record it before sending, so a retry cannot act twice. `app.act` requires `requestId` and does this with the `store` you pass to `defineApp`.

## Errors

| Error | Meaning |
| --- | --- |
| `yosuku_sessions::session` abort 1 | Not the owner: the approval is funded by another wallet, or someone else tried to pause, resume or change the cap |
| abort 2 | Not the session key |
| abort 3 | The session is paused |
| abort 4 | Over the per-spend cap (`max_spend`) |
| abort 5 | The withdrawal is from a different allowance (another funder, key or name) |
| abort 6 / 7 | The allowance has no end date (or it has passed) / no rate limit. Every session needs both |
| abort 8 | Bad session key: none, the owner's own address, or `0x0` |
| abort 9 | A zero amount or a zero cap |
| abort 10 | That allowance name is already used |
| abort 11 | Wrong coin |
| abort 12 (`ERetired`) | This version of the library is retired; update `@yosuku/sessions` |
| `sui::allowance::EExceedsRateLimit` | Over the window's limit |
| `sui::allowance::EExceedsLifetimeCap` / `EExpired` | Over the lifetime cap / the session has ended |
| `UNEXPECTED_VERIFIER_ERROR` in `sui::funds_accumulator` | The Sui CLI is older than 1.82 |
| "Refused by the chain's own simulation; nothing was signed: ..." | The chain said no before anything was signed. The words after the colon say why, then the chain's code: "the session is paused (abort code: 3, in session::spend)", "over this window's limit ... (sui::allowance::EExceedsRateLimit, ...)", "the signer is not this allowance's spender", "the address balance holds less than this needs" |
| "Could not build the transaction; nothing was signed" | Not a refusal by the chain: a network or input problem while building. Nothing was sent |
| "No answer from Sui for this request (...). It is signed and recorded, so it may still run" | NOT a failure. It may run on a retry with the same requestId or before this key's next request. Never report it as failed or charge again under a new id; retry with the same id to get the result |
| "This key's earlier request (...) was cut off and could not be finished just now" | `act` tried to finish this key's earlier request first and could not reach Sui. It may still run and holds the key's gas coin. Try again in a moment |
| "must be a bigint in the coin's smallest unit" | An amount was a plain number or a string. Write `5_000_000n` |
| "action is 'pause', 'resume', 'revoke' or { maxSpend }" / "No session to manage" | A typo in `manageTx`, or `session()` returned null. Nothing was built |
| "Pass owner: the wallet that approved this key" | `act` was called without the owner's address |
| "Pass a requestId" | `act` was called without one. Name the action (an order id) and reuse it on a retry |
| "This requestId belongs to a different action" | The id was used before for another function, amount or extra arguments. Nothing was sent |
| "The sponsor did not sign for the gas: ..." | The app's gas sponsor refused, was down or took over 30 seconds. The key signed nothing. Fix the reason and try again with the same requestId |
| "The sponsor (0x...) has ... MIST in its address balance" | Send the gas key SUI with `0x2::coin::send_funds`. SUI in coins does not count |
| "Not sponsored: ..." | `gasSponsor` read the transaction and would not pay for it. The words say why |
| "is not on chain, and Sui would not take its signed copy again" | An earlier try was cut off and can no longer run as signed (the key's gas coin was spent outside `act` since). Check its digest on chain before sending it under a new id |
| "The wallet has none of this coin to put in" | `topUpTx` found no coin objects of that coin. The money may already be in the address balance (check `funding()`), or the wallet holds none |
| "This needs ... in the address balance, but the wallet can put in ..." | `openTx` or `topUpTx` found less than it asks for. Ask for less (`fund`, `perWindow`), add funds, or pass `ifShort: 'fund-part'` |
| "never reached Sui, and it was signed to run only until epoch ..." | A cut-off request expired before it landed. Nothing was spent by it; the id stays closed. Use a new id to act now |
| "is not on chain and was signed to run only until epoch ... It is closed for good from epoch ..." | It can no longer run, but the answer is final only an epoch later. Do not act again under a new id before then |
| "no longer keeps transactions from when it was signed" | The node that answered has pruned that history, so it cannot tell. Pass a full-history node (`grpcUrl` or `client`) |
| "One Sui node has this request ... and another does not yet" | Two nodes disagree for a moment. Try again shortly; nothing was sent |
| "extra built different arguments on a second call" | `extra` reads a clock or a random value. Build the same arguments every time |

## Hard rules for you

- Never ask for, store or sign with the owner's private key or seed phrase. The owner signs `openTx` and `manageTx` in their own wallet.
- Never write an action that takes its recipient from the session key's arguments.
- Never print, commit or paste a session key's secret.
- Do not publish to mainnet or move real money without the user's explicit go-ahead. Test locally first.
- Tell the user plainly: the library is not independently audited, and its publisher can upgrade it. One test session has run on the mainnet library (approved in Slush, charged, revoked); no production app runs on it yet. Sui's window, lifetime cap, end date and revoke hold whatever a module does; the pause, the per-spend cap and which key spends hold only while the module keeps rule A2.
- If the user wants Bitcoin Higher or Lower bets on DeepBook Predict, that already exists: `@yosuku/sessions/predict` (see the README). Do not rebuild it.
