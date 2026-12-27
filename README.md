<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/shaibuafeez/sessions-sdk/697c273ff671035f9a368f941702c6066e224985/assets/hero-dark.png">
  <img alt="Approve once. Act inside the limit. A session card for a subscription: up to $10 a charge, $20 of $25 spent this week, ends 13 Jan 2027, can only call charge(). A $5 charge by the session key goes through. An $8 charge is refused for going over this week's limit." src="https://raw.githubusercontent.com/shaibuafeez/sessions-sdk/697c273ff671035f9a368f941702c6066e224985/assets/hero-light.png">
</picture>

<p align="center">
<a href="https://www.npmjs.com/package/@yosuku/sessions"><picture><source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/npm/v/@yosuku/sessions?label=npm&colorA=21262d&colorB=21262d&style=flat"><img alt="npm version" src="https://img.shields.io/npm/v/@yosuku/sessions?label=npm&colorA=f6f8fa&colorB=f6f8fa&style=flat"></picture></a>
<a href="https://www.npmjs.com/package/@yosuku/sessions"><picture><source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/npm/dm/@yosuku/sessions?colorA=21262d&colorB=21262d&style=flat"><img alt="Downloads per month" src="https://img.shields.io/npm/dm/@yosuku/sessions?colorA=f6f8fa&colorB=f6f8fa&style=flat"></picture></a>
<a href="https://suiscan.xyz/mainnet/object/0x7f25fcf3e7bcb1fb3fcf535f52bb96f978e8caea5e9a741079c673c755b2c27e"><picture><source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/Sui-mainnet-f6f8fa?colorA=21262d&colorB=21262d&style=flat"><img alt="Live on Sui mainnet" src="https://img.shields.io/badge/Sui-mainnet-f6f8fa?colorA=f6f8fa&colorB=f6f8fa&style=flat"></picture></a>
<a href="LICENSE"><picture><source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/licence-MIT-f6f8fa?colorA=21262d&colorB=21262d&style=flat"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-f6f8fa?colorA=f6f8fa&colorB=f6f8fa&style=flat"></picture></a>
<a href="#is-it-audited"><picture><source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/audit-not%20yet-f6f8fa?colorA=21262d&colorB=21262d&style=flat"><img alt="Not independently audited yet" src="https://img.shields.io/badge/audit-not%20yet-f6f8fa?colorA=f6f8fa&colorB=f6f8fa&style=flat"></picture></a>
</p>

<p align="center">
  <a href="#start-in-one-command">Start</a> &nbsp;·&nbsp;
  <a href="#how-a-session-works">How it works</a> &nbsp;·&nbsp;
  <a href="#your-move-module">Move</a> &nbsp;·&nbsp;
  <a href="#your-client">Client</a> &nbsp;·&nbsp;
  <a href="#sign-in-from-another-device">Sign in by QR</a> &nbsp;·&nbsp;
  <a href="#for-ai-agents">For agents</a> &nbsp;·&nbsp;
  <a href="SPEC.md">The standard</a>
</p>

<br>

A person approves a spending limit once, in their own wallet. After that a session key (your bot, a browser tab, a device, an agent) acts for them inside that limit, through **your** Move module and nothing else. Their money stays in their wallet until the moment of each spend, and the key never touches their private key.

You write two small Move functions. This gives you the rest: the on-chain session, the limits, the owner's controls, a TypeScript client, and a [standard](SPEC.md) so every app's sessions look and behave the same.

<p align="center">
  <img alt="A terminal running the local end-to-end test. Each line passes: the library and an example app are published, a session worth more than the wallet holds is refused before signing, the owner approves once and one week's 2 SUI moves into their address balance rather than all 4 the session could spend, the session key charges 0.5 SUI to the payee, a retried request id charges once, a charge cut off before it reached Sui is finished by the retry once, a charge over the per-spend cap is refused, a stranger is refused, the weekly limit holds to the last unit, the owner tops up the next week with one signature, pause and resume work, one session cannot spend another's allowance, and revoke ends it with the shop holding exactly what was charged." src="https://raw.githubusercontent.com/shaibuafeez/sessions-sdk/f8b447533fba769e33bcca62c4d68e986b113e28/assets/session-run.gif" width="100%">
  <br>
  <sub>A real run of <code>npm run test:local</code>, sped up. Every line is a transaction on a throwaway local Sui network, and every refusal comes from the chain.</sub>
</p>

## Start in one command

```bash
npx @yosuku/sessions init my_app
cd my_app/move/my_app && sui move test
```

That writes a working app: a Move module that follows the standard, its tests, the sessions library beside it, and a script with both sides of a session. The tests pass before you change a line. Then put your own action in `act()`.

> [!NOTE]
> You need Sui 1.82 or newer (`sui --version`). Allowances do not exist in older versions, and there every test fails with `UNEXPECTED_VERIFIER_ERROR` in `sui::funds_accumulator`. `init` warns you when your Sui is too old.

## Why a session, and not a bot wallet

Most bots work by holding a private key: they make a wallet for you and keep its key, or you paste yours in. When the bot is breached, the money goes with it.

| | A bot that holds a key | A session |
| --- | --- | --- |
| **Where the money sits** | In the bot's wallet | In the person's own wallet, until each spend |
| **What a leaked key can do** | Take everything | Spend what is left of this week's limit, through your module only |
| **Who enforces the limits** | The bot's own code | Sui itself, plus this library |
| **How it ends** | Ask the bot | Revoke from any wallet, even if your app is gone |

## How a session works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/shaibuafeez/sessions-sdk/61b48c7ed22f9b3cf60bd715d30f42f4214d0ea5/assets/how-dark.png">
  <img alt="Three steps. 1, they approve once: per charge $10, per week $25, for 30 days. 2, your key acts alone with one call, given the owner's address, and $5 is charged to the payee they chose. 3, Sui holds the line: an $8 charge over the weekly limit is refused, and after the owner revokes, the key can spend nothing more." src="https://raw.githubusercontent.com/shaibuafeez/sessions-sdk/61b48c7ed22f9b3cf60bd715d30f42f4214d0ea5/assets/how-light.png">
</picture>

1. **They approve once.** One signature in their wallet moves one window's spending into their address balance, proposes a Sui allowance bound to your app type, and opens the session.
2. **Your key acts alone.** `app.act()` finds the live session, builds your module's call, simulates it with every check on, then signs and sends.
3. **Sui holds the line.** The window, the lifetime cap and the end date are Sui's own allowance. The per-spend cap and the pause are this library, and hold because your module spends only through it. A refused spend fails on chain, and no money moves.

### What lives where

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/shaibuafeez/sessions-sdk/fc82bcb19e5a1fc2d323a4a22ead2f7f71f120b6/assets/arch-dark.png">
  <img alt="Architecture. Off chain: the session key (your bot, browser or agent), which signs each action and holds none of the owner's money, and the owner's wallet, which signs once to approve and can pause, resume or revoke. On Sui: your Move module, the only code holding your app's permit, with open() and act(); the Session object from yosuku_sessions, holding which key, the per-spend cap and the pause; and Sui's own Allowance, holding the weekly limit, lifetime cap and end date, bound to your app type. Flow: 1 the owner approves once; 2 the key calls act(); 3 your module calls spend, which checks the key, pause and cap; 4 the allowance withdraws, with Sui checking the week, lifetime and end date; 5 the money goes to the destination your module states." src="https://raw.githubusercontent.com/shaibuafeez/sessions-sdk/fc82bcb19e5a1fc2d323a4a22ead2f7f71f120b6/assets/arch-light.png">
</picture>

Three things live on chain. **Your module** is the only code that can open or spend your app's sessions. **The Session** remembers the key, the per-spend cap and the pause. **Sui's Allowance** holds the weekly limit, the lifetime cap and the end date. The owner's money stays in their own wallet until step 4.

Sui's limits hold whatever your module does. The Session's hold because your module takes money only from `session::spend` (step 3), as [rule A2](SPEC.md#rules-for-an-app) requires.

## Your Move module

```move
module my_protocol::subscription;

/// Your app type. Only this module can make its permit,
/// so only this module can open or spend its sessions.
public struct Subscription has drop {}

/// Owner-signed, once.
public fun open<C>(
    registry: &mut Registry,
    proposal: AllowanceProposal<Balance<C>>,
    max_spend: u64,
    payee: address,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    let mut s = session::open<C, Subscription>(
        registry, proposal, max_spend, internal::permit<Subscription>(), clock, ctx,
    );
    df::add(session::uid_mut(&mut s, internal::permit<Subscription>()), Payee {}, payee);
    session::share(s);
}

/// Session-key-signed, as often as the limits allow.
public fun charge<C>(
    s: &mut Session<Subscription>,
    allowance: &mut Allowance<Balance<C>>,
    withdrawal: AllowanceWithdrawal<Balance<C>>,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    let money = session::spend(
        s, allowance, withdrawal, internal::permit<Subscription>(), clock, ctx,
    );
    // The one thing this session can do: pay the payee the owner chose.
    coin::send_funds(coin::from_balance(money, ctx), payee(s));
}
```

That is the whole integration: an app type, `open`, and your action. The full file is [`move/example/sources/subscription.move`](move/example/sources/subscription.move).

`session::spend` checks the key, the pause, the allowance and the per-spend cap. Sui applies the window, the lifetime cap and the end date. The rules an app must keep, above all where the money may go, are in [SPEC.md](SPEC.md#rules-for-an-app).

## Your client

```bash
npm install @yosuku/sessions @mysten/sui
```

It works with `@mysten/sui` 3 (Node 22 or newer) and 2.37 or newer (Node 20 or newer).

```ts
import { defineApp, newSessionKey } from '@yosuku/sessions';

const app = defineApp({ package: '0x…', module: 'subscription', coinType: USDC });

// The session key lives in your bot. Keep `secret` in a secret store.
const { key, secret } = newSessionKey();

// The owner signs once, in their own wallet: $10 a charge, $25 a week, 30 days.
const approval = await app.openTx({
  owner, agent: key.toSuiAddress(),
  maxSpend: 10_000_000n, perWindow: 25_000_000n, days: 30,
  extra: (tx) => [tx.pure.address(payee)],   // your open function's own arguments
});

// From then on the key acts alone. Store `owner` when they approve.
await app.act({
  signer: key, owner, fn: 'charge', amount: 5_000_000n,
  requestId: 'charge-0001',   // reuse it on a retry: it never charges twice
});
```

| Call | What it does |
| --- | --- |
| `openTx()` | The owner's one signature: move what the session can spend into the address balance, propose the allowance, call your `open`. |
| `funding()` | What `openTx` would put in, and what would be short. Show it before they sign. |
| `topUpTx()` | The owner's signature to add more to their address balance, for later windows. |
| `act()` | A session key's whole turn, from `{ signer, owner, fn, amount, requestId }`: find its session, build your action, simulate, sign, send. |
| `call()` | The same action, added to a transaction you are building yourself. |
| `sessions()` | Every session a wallet has with your app, each `on`, `paused`, `expired` or `revoked`. |
| `session()` | The live session between one wallet and one key, or `null`. |
| `ownerOf()` | Who approved a key, read once from the chain. Refuses to guess between two wallets. |
| `waitForSession()` | For a device signing in by QR: waits until a wallet approves its key, then returns the live session. |
| `manageTx()` | The owner's controls: `'pause'`, `'resume'`, `'revoke'` or `{ maxSpend }`. Anything else is refused, not read as a pause. |

- **One master secret, many users.** `deriveSessionKey(master, userId)` gives each user their own key, so a bot with a thousand users guards one secret and keeps no key table.
- **The owner.** `act()` always takes it. Anyone can open a session naming any key, so a lookup by key can turn ambiguous later. Store the owner at approval; `ownerOf()` finds it once.
- **Retries.** Every `act()` takes a `requestId` (an order id, a message id). The signed transaction is recorded before it is sent, and a retry returns the first digest; if the first attempt was cut off, the retry looks it up on chain and, if it is not there, sends the same signed transaction again (Sui runs it once). Signed requests expire after the next epoch, so a retry days later gets a final answer instead of a late charge. That answer comes from one node's own reply (Sui stamps it with the node's epoch and history), a full epoch after the expiry. The id covers the function, the amount and your extra arguments, so `extra` must build the same arguments every time (no clock or random values). Each request id signs its own transaction, so two orders for the same amount are two charges. **An `act()` that throws "No answer from Sui" has not failed:** it was signed and recorded, and it may still run, on a retry with the same id or just before that key's next request. Never tell a customer it failed, or charge again under a new id; retry with the same id to get its result. Pass a durable store in a bot: `defineApp(config, { store: fileStore('./.sessions') })`, with `fileStore` from `@yosuku/sessions/node`.
- **One charge at a time per key.** A key pays gas with its own coin, and two transactions naming the same coin at once can both stall until the epoch ends. So `act()` runs one key's requests one after another in a process (call it in parallel; they queue), and before a new one it finishes any earlier request of that key that was cut off. Run each key in one process. A key whose SUI is in its address balance names no coin, so several processes can share it.
- **Gas.** The session key pays its own gas, so send it a little SUI, or [let your app pay](#let-your-app-pay-the-gas) and the keys hold none. Either way it holds none of the owner's money.
- **Amounts are bigints** in the coin's smallest unit (`5_000_000n`); a plain number is refused with a message saying so.
- **Networks.** `network: 'testnet'` or `'localnet'` picks that network's public endpoints; pass `grpcUrl`, `graphqlUrl` or `client` to use your own.
- **Address balance.** Allowances spend a wallet's address balance, not its coin objects. `openTx` puts one window's worth there (`perWindow`, less what is already in it), in the same signature: a year of $10 a month needs $10 to start, not $120. `fund: 'lifetime'` or an amount asks for more, and `topUpTx()` adds more later. For SUI it names the coins that pay its gas, takes the amount from them and leaves 0.1 SUI for gas, so only that amount moves. A wallet that holds all its SUI in its address balance (no coin objects) has nothing to move: `openTx` needs nothing more when that balance covers the window, and `topUpTx` says "The wallet has none of this coin to put in". If the wallet holds less, `openTx` refuses; pass `ifShort: 'fund-part'` to open it with what is there.

  One thing outside this SDK: once a wallet has SUI in its address balance, a transaction that newer Sui SDKs build without naming its gas coins pays gas partly from that balance and moves every SUI coin of the wallet into it (seen with `@mysten/sui` 2.39). The SUI is still the owner's, and an allowance can only spend what its limits allow, but it is no longer in coins. Transactions from this SDK name their gas coins.

## Let your app pay the gas

With a thousand users, a thousand session keys would each need SUI. Pass a `sponsor` and one key of yours pays for all of them.

```ts
import { defineApp, gasSponsor } from '@yosuku/sessions';

const sponsor = gasSponsor(config, {
  signer: gasKey,                          // a key of yours, on your server
  functions: ['charge'],                   // the only actions it pays for
  maxGas: 10_000_000n,                     // at most 0.01 SUI each
  allow: ({ sender }) => underDailyLimit(sender),   // your own limit per key
});
const app = defineApp(config, { store, sponsor });
// app.act() is the same as before.
```

The gas comes from the gas key's **address balance**, so many keys can act at once without waiting for each other. SUI held in coins does not count. Put some there from any wallet:

```ts
const [coin] = tx.splitCoins(tx.gas, [1_000_000_000n]);
tx.moveCall({ target: '0x2::coin::send_funds', typeArguments: ['0x2::sui::SUI'], arguments: [coin, tx.pure.address(gasKey.toSuiAddress())] });
```

**When the session key is in a browser or on a device,** the gas key stays on your server. The device sends it the transaction and gets a signature back:

```ts
// On your server, in a route that knows who is calling.
const user = await signedInUser(request);
const sponsor = gasSponsor(config, {
  signer: gasKey, functions: ['charge'], maxGas: 10_000_000n,
  allow: ({ sender }) => sender === user.sessionKey && underDailyLimit(user),
});
const bytes = fromBase64((await request.json()).bytes);
return Response.json({ signature: await sponsor.sign({ bytes }) });   // throws, with the reason, to refuse

// On the device.
const app = defineApp(config, { store, sponsor: {
  address: GAS_ADDRESS,
  sign: async ({ bytes, signal }) => {
    const r = await fetch('/api/gas', { method: 'POST', body: JSON.stringify({ bytes: toBase64(bytes) }), signal });
    if (!r.ok) throw new Error(`the gas server said ${r.status}`);
    return (await r.json()).signature;
  },
} });
```

- **A retry still never charges twice.** The sponsor signs first and the session key signs last. If the sponsor refuses, is down or takes more than 30 seconds, the key has signed nothing, so try again with the same `requestId`. Once both have signed, both signatures are recorded before anything is sent, and a retry sends exactly those, even if your gas server is gone.
- **What it refuses.** `gasSponsor` reads the transaction itself. It must be one of your listed functions, spending one allowance, with gas inside `maxGas`, valid now and at most until the next epoch ends, and passing Sui's simulation. It never lets the gas key be the sender, or its SUI be spent on anything but gas.
- **What it cannot know** is who is asking. Session keys are public, so anyone who reaches your route can name one, and anyone can open a session of your app. In `allow`, check that `sender` is the caller's own key and limit how often it may ask: each action can cost you up to `maxGas`, even one that fails. Keep only working money on the gas key.
- `extra` must not take SUI from `tx.gas`: that is the sponsor's. `execute()` and what the owner signs are not sponsored.

## Sign in from another device

A device that should act for someone (a browser tab, a bot, a robot, a terminal) makes its own key and shows a QR code. The person scans it with their phone, Slush opens your approve page, they check the code and approve one limit. The device sees the approval on chain and is signed in. The person's private key never leaves their phone, and the device's key never leaves the device.

```ts
import { newSessionKey, signInRequest, qrCode } from '@yosuku/sessions';

// On the device.
const { key, secret } = newSessionKey();                 // keep `secret` on this device only
const request = signInRequest({ approveUrl: 'https://your.app/approve', agent: key.toSuiAddress(), device: 'Kitchen robot' });
show(qrCode(request.slushUrl));                          // an <svg>; qrCode(request.slushUrl, 'text') in a terminal
show(request.code);                                      // "482 913": your approve page shows the same code
const session = await app.waitForSession(key.toSuiAddress());   // null after 10 minutes
// Signed in. Store session.owner, and show its last four characters so the person sees it is their wallet.
```

```ts
import { readSignIn } from '@yosuku/sessions';

// On your approve page. A phone camera opens it inside Slush.
const ask = readSignIn(location.href);                   // { agent, device, code }
// Show: "Kitchen robot wants to act for you. Code 482 913. Up to $10 an action, $25 a week, for 30 days."
await signAndExecute({ transaction: await app.openTx({ owner: account.address, agent: ask.agent, maxSpend, perWindow, days }) });
```

- **In a browser,** make the device's key non-extractable so no script can copy it out: `WebCryptoSigner.generate({ extractable: false })` from `@mysten/webcrypto-signer`, kept in IndexedDB. `act()` takes any Sui `Signer`.
- **The code** is six digits from the key's address, a check against mix-ups (two screens, two codes), not a secret. Ask people to approve only a code they can see on their own device.
- **The link carries only** the device's address and the name it gave itself. `readSignIn` cleans the name to plain words; show it as the device's own claim.
- **Two wallets approved the same key** (anyone can name any key): `waitForSession` refuses to guess and throws. Make a new key and show a new code.
- **No Slush?** `request.url` opens in any browser with a Sui wallet.
- **The starter has the device side:** `init` writes `sign-in.mjs`, which prints the QR in the terminal and waits.
- **Bitcoin Higher or Lower** already has its approve page: `qrCode(slushLink(session.approvalLink(limits)))`, then `session.waitForOwner()`.

## What a session guarantees

| Guarantee | Enforced by |
| --- | --- |
| At most a set amount per window (a week by default) | Sui's allowance, whatever your module does |
| At most a lifetime cap, and nothing after the end date | Sui's allowance, whatever your module does |
| Money leaves only through your app type | Sui's allowance, whatever your module does |
| The owner can revoke at any time, with no help from your app | Sui's allowance, whatever your module does |
| Only your module can open or spend your app's sessions | Move's `internal::permit` |
| Only the session key can spend | This library, if your module keeps rule A2 |
| No single spend over `max_spend` | This library, if your module keeps rule A2 |
| A paused session spends nothing. Only the owner pauses, resumes or changes the cap | This library, if your module keeps rule A2 |
| A session spends only from its own allowance, in its own coin | This library, if your module keeps rule A2 |

Sui hands your module its own powers over its allowances: with its permit it could spend them directly, or give them a new spender. Rule A2 says it takes money only from `session::spend`. A module that breaks that rule, or an upgrade that does, can ignore the pause, the per-spend cap and which key spends, but never Sui's window, lifetime cap, end date or revoke. The details: [what a bad or upgraded app can do](SPEC.md#what-a-bad-or-upgraded-app-can-do).

What no standard can promise is what your module does with the money once it has it. That is your promise to the owner, in code they can read: [rule A3](SPEC.md#rules-for-an-app) says the session key may never choose a new recipient.

## For AI agents

[`SKILL.md`](SKILL.md) teaches a coding agent to add sessions to a protocol end to end: scaffold, write the module by the standard, test, try it on a local network, and wire up the client.

```bash
# Claude Code
mkdir -p ~/.claude/skills/sui-sessions
curl -fsSL https://raw.githubusercontent.com/shaibuafeez/sessions-sdk/main/SKILL.md \
  -o ~/.claude/skills/sui-sessions/SKILL.md
```

Any other agent: tell it to read `https://github.com/shaibuafeez/sessions-sdk/blob/main/SKILL.md` and add sessions to your protocol.

## What is proven, and what is not

- **Move:** 21 tests (`move/example`): each limit, the wrong key, the wrong allowance, the wrong coin, pause, the version floor, and that the money ends with the payee and none with the session key.
- **End to end on a local Sui network** (`npm run test:local`): publish, approve (moving exactly what the session can spend), charge, a retried request that charges once, every limit refused by the chain, pause, resume, lower the cap, revoke, with exact balances. Also, from an outside review: three charges for the same amount at once (three charges), a cut-off charge then another (both, once each), three different charges at once from one key, a key paying gas from its address balance, a SUI top-up when the address balance already holds SUI (only the amount asked moves), and a charge with 17 sessions on one wallet (7 calls, then 3). And with the app paying the gas: four keys with no SUI making eight charges at once, a sponsored charge cut off and finished with the gas server down, a sponsored charge that failed on chain and was retried under the same id, a gas key with no SUI, and a gas server over HTTP.
- **The starter:** an app made by `init` passes its own Move tests unchanged.
- **On Sui mainnet:** the library is published at `0x7f25fcf3e7bcb1fb3fcf535f52bb96f978e8caea5e9a741079c673c755b2c27e` (registry `0x0d80a707c5b0cc12f68d879c0248192f8071347b4ff75fadc05c9c5242a0e2bd`), and its current version 2 at `0xa0bbbc406301f2a9d0dcd924cd5bd131da6c74be8b3a9be43cf1de76c9eec26d`. The client knows these ids and calls the current version.
- **One real session on mainnet** (December 17, 2026): a test app made by `init`, approved in Slush, topped up, charged 0.01 SUI by its key (the payee got exactly that), then revoked; the key was refused afterwards. Slush signed the gas coins the SDK named, and no coins were swept into the address balance.
- **Not yet:** no production app runs on the mainnet library, it is not on testnet, and it has not had an independent audit. Its publisher (Yosuku) can upgrade it.

## Already live: Bitcoin Higher or Lower

`@yosuku/sessions/predict` is the first app on this pattern, live on Sui mainnet with real USDC: a session key bets Bitcoin rounds on DeepBook Predict inside the owner's limit, with gas paid by Yosuku's gas station. It uses its own earlier contract, not the library above.

```ts
import { Session } from '@yosuku/sessions/predict';

const { session } = Session.create();

// The person approves in their own wallet: $5 a bet, $25 a week, 30 days.
session.approvalLink({ perBet: 5, perWeek: 25, days: 30 });
await session.waitForOwner();

const receipt = await session.bet({
  side: 'up', usd: 5, requestId: 'order-0001', waitForOpen: true,
});

// Winnings can only go to the owner.
await session.sweep();
```

[`examples/telegram-bot.mjs`](examples/telegram-bot.mjs) is a complete Telegram bot on it in about fifty lines. Things to know:

- A receipt is `queued`: the venue fills or refunds it seconds later. Queued is not filled, and not won.
- Bets go only on a round's opening price. Mid-round, `bet` throws `NotOpen`, or waits with `waitForOpen`.
- `requestId` makes a bet safe to retry, with a durable store (`fileStore` from `@yosuku/sessions/node`).
- That contract is upgradeable by Yosuku and not independently audited. Prices and gas come from Yosuku's servers.

## Tests

```bash
npm test             # offline
npm run test:local   # a whole session on a local Sui network (see below)
npm run test:live    # the Predict app against mainnet, by simulation and dry run only
```

`test:local` needs a local network running in another terminal: `sui start --with-faucet --force-regenesis --with-graphql` (Sui 1.82 or newer, and Postgres for `--with-graphql`; `SUI_BIN=/path/to/sui` picks a CLI).

## Questions

<details>
<summary><b>Can the session key take the owner's money?</b></summary>
<br>
No. The key can only call your module, and a module that keeps the <a href="SPEC.md#rules-for-an-app">standard</a> takes money only through <code>session::spend</code>, inside the limit. Where the money goes after that is in your code, which the owner can read: rule A3 says never to an address the key chooses. If the module itself is bad, or is upgraded into one, Sui's window, lifetime cap, end date and revoke still hold.
</details>

<details>
<summary><b>What happens if the key leaks?</b></summary>
<br>
Whoever holds it can spend what is left of the current window, through your module's actions only, until the owner pauses or revokes, or the session ends. It cannot raise its own limits or reach anything outside the allowance.
</details>

<details>
<summary><b>What if my app shuts down?</b></summary>
<br>
Nothing is stuck. The money never left the owner's wallet, and they can revoke with Sui's own <code>allowance::revoke</code> from any wallet, with no help from your app.
</details>

<details>
<summary><b>Which coins work, and who pays gas?</b></summary>
<br>
Any coin type: a session spends exactly one, set when the owner approves. The session key pays its own gas, so send it a little SUI, or let your app pay for all its keys with a <a href="#let-your-app-pay-the-gas">sponsor</a>. For a SUI session, the approval takes what the session can spend from the coins that pay its gas and leaves 0.1 SUI for gas.
</details>

<details>
<summary><b>Does it work on testnet?</b></summary>
<br>
The library is not published on testnet yet. Publish your own copy and pass <code>network: 'testnet'</code> and <code>sessions: { package, registry }</code> to <code>defineApp</code>. On a local network, <code>npm run test:local</code> does all of this for you.
</details>

<details id="is-it-audited">
<summary><b>Is it audited?</b></summary>
<br>
Not yet. The Move library has 21 tests and a full end-to-end run, but no independent audit, and its publisher can upgrade it. Weigh that before you put large amounts behind it.
</details>

## Contributing

Issues and pull requests are welcome: [CONTRIBUTING.md](CONTRIBUTING.md) has the setup, where things live and the rules for changing the Move library. Building an app on it? Open a "Use it in my app" issue and we'll help. If you find a way to spend outside a limit, please don't post it in a public issue: [report it privately](SECURITY.md) instead.

## Licence

MIT, © 2026 Quill Labs. Built by the team behind [Yosuku](https://yosuku.xyz).
