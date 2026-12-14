# @yosuku/sessions

Sessions for any Sui protocol, on native allowances.

A person approves a spending limit once, in their own wallet. After that a session key (your bot, a browser, a robot) acts for them inside that limit, through **your** Move module and nothing else. It never holds their key or their money.

You write two small Move functions. This gives you the rest: the on-chain session, the limits, the owner's controls, the TypeScript client, and a [standard](SPEC.md) so every app's sessions look and behave the same.

## Why

Most bots work by holding a private key: they make a wallet for you and keep its key, or you paste yours in. When the bot is breached, the funds go with it.

A session is a separate key that Sui itself limits:

- **An amount per window, a lifetime cap and an end date**, enforced by Sui's allowance.
- **A cap on each single spend**, and pause and resume, enforced by this library.
- **One job.** The allowance is bound to your app type, so the key can spend only through your module. What your module does with the money is your promise to the owner, in code they can read.
- **Revocable** by the owner at any time, from any wallet, without your app.

## Start in one command

```bash
npx @yosuku/sessions init my_app
```

This writes a working app: a Move module that follows the standard, its tests, the sessions library beside it, and a script with both sides of a session. Run `sui move test` in it and it passes before you change a line. Then put your own action in `act()`.

You need Sui 1.82 or newer (`sui --version`). Allowances do not exist in older versions, and there every test fails with `UNEXPECTED_VERIFIER_ERROR` (code 2017, `MISSING_DEPENDENCY` in the log) in `sui::funds_accumulator`. `init` warns you when your Sui is too old.

The first `npx` run prints peer-dependency warnings from `@mysten/sui`'s own tooling (gql.tada, TypeScript). They are harmless.

## Your Move module

```move
module my_protocol::subscription;

/// Your app type. Only this module can make its permit, so only this module can open or spend its sessions.
public struct Subscription has drop {}

/// Owner-signed, once.
public fun open<C>(registry: &mut Registry, proposal: AllowanceProposal<Balance<C>>, max_spend: u64, payee: address, clock: &Clock, ctx: &mut TxContext) {
    let mut s = session::open<C, Subscription>(registry, proposal, max_spend, internal::permit<Subscription>(), clock, ctx);
    df::add(session::uid_mut(&mut s, internal::permit<Subscription>()), Payee {}, payee);
    session::share(s);
}

/// Session-key-signed, as often as the limits allow.
public fun charge<C>(s: &mut Session<Subscription>, allowance: &mut Allowance<Balance<C>>, withdrawal: AllowanceWithdrawal<Balance<C>>, clock: &Clock, ctx: &mut TxContext) {
    let money = session::spend(s, allowance, withdrawal, internal::permit<Subscription>(), clock, ctx);
    coin::send_funds(coin::from_balance(money, ctx), payee(s));     // the one thing this session can do
}
```

That is the whole integration: an app type, `open`, and your action. The full file is `move/example/sources/subscription.move`.

`session::spend` checks the key, the pause, the allowance and the per-spend cap. Sui applies the window, the lifetime cap and the end date. The rules an app must keep (above all, where the money may go) are in [SPEC.md](SPEC.md).

## Your client

```ts
import { defineApp, newSessionKey } from '@yosuku/sessions';

const app = defineApp({ package: '0x…', module: 'subscription', coinType: USDC });

const { key, secret } = newSessionKey();                // lives in your bot; store `secret`

// The owner signs once, in their wallet: $10 a charge, $25 a week, 30 days.
const approval = await app.openTx({
  owner, agent: key.toSuiAddress(), maxSpend: 10_000_000n, perWindow: 25_000_000n, days: 30,
  extra: (tx) => [tx.pure.address(payee)],              // your open function's own arguments
});

// From then on the key acts alone. One line.
await app.act({ signer: key, fn: 'charge', amount: 5_000_000n });
```

| Call | What it does |
| --- | --- |
| `openTx(options)` | The owner's one signature: fund the address balance, propose the allowance, call your `open`. |
| `act({ signer, fn, amount })` | A session key's whole turn: find its session, build your action, simulate, sign, send. |
| `call(tx, session, fn, amount)` | The same action added to a transaction you are building yourself. |
| `sessions(owner)` / `session(owner, agent)` | Sessions with your app, read from the chain, with `on`, `paused`, `expired` or `revoked`. |
| `ownerOf(agent)` | Who approved a key. Refuses to guess between two wallets. |
| `manageTx(session, 'pause' \| 'resume' \| 'revoke' \| { maxSpend })` | The owner's controls. |

`deriveSessionKey(master, userId)` gives one key per user from a single master secret, so a bot with a thousand users guards one secret and keeps no key table.

Allowances spend a wallet's **address balance**, not its coin objects. `openTx` moves the owner's coins of that type into their own address balance in the same signature.

## What is proven, and what is not

- **Move:** 16 tests (`move/example`): each limit, the wrong key, the wrong allowance, the wrong coin, pause, and that the money ends with the payee and none with the session key.
- **End to end on a local Sui network** (`npm run test:local`): publish, approve, charge, every limit refused by the chain, pause, resume, lower the cap, revoke, with exact balances.
- **The starter:** an app made by `init` passes its own Move tests unchanged.
- **On Sui mainnet:** the library is published at `0x7f25fcf3e7bcb1fb3fcf535f52bb96f978e8caea5e9a741079c673c755b2c27e` (registry `0x0d80a707c5b0cc12f68d879c0248192f8071347b4ff75fadc05c9c5242a0e2bd`). The client knows these ids.
- **Not yet:** no app has run a real session on the mainnet library, it is not on testnet, and it has not had an independent audit. It is upgradeable by its publisher (Yosuku).

## Already live: Bitcoin Higher or Lower

`@yosuku/sessions/predict` is the first app on this pattern, live on Sui mainnet with real USDC: a session key bets Bitcoin rounds on DeepBook Predict inside the owner's limit, gas paid by Yosuku's gas station. It uses its own earlier contract, not the library above.

```ts
import { Session } from '@yosuku/sessions/predict';

const { session } = Session.create();
session.approvalLink({ perBet: 5, perWeek: 25, days: 30 });     // the person approves in their wallet
await session.waitForOwner();
const receipt = await session.bet({ side: 'up', usd: 5, requestId: 'order-0001', waitForOpen: true });
await session.sweep();                                           // winnings can only go to the owner
```

`examples/telegram-bot.mjs` is a complete Telegram bot on it in about fifty lines. Things to know:

- A receipt is `queued`: the venue fills or refunds it seconds later. Queued is not filled and not won.
- Bets go only on a round's opening price; mid-round `bet` throws `NotOpen`, or waits with `waitForOpen`.
- `requestId` makes a bet safe to retry, with a durable store (`fileStore` from `@yosuku/sessions/node`).
- That contract is upgradeable by Yosuku and not independently audited; prices and gas come from Yosuku's servers.

## Tests

```bash
npm test             # offline
npm run test:local   # needs: sui start --with-faucet --force-regenesis (Sui 1.82 or newer; SUI_BIN=/path/to/sui picks one)
npm run test:live    # the Predict app against mainnet, by simulation and dry run only
```

MIT
