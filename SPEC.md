# The session standard (draft 0.1)

A common shape for "approve once, then a key acts for you inside a limit" on Sui, so that any protocol can offer it, any wallet can show it, and any person can read what they agreed to.

It is built on Sui's native allowances (`sui::allowance`). The funds never leave the owner's wallet until the moment of a spend, and every limit is enforced on chain. Some limits hold whatever the app's code does; others hold because the app keeps rule A2. Both kinds are listed below.

## Words

- **Owner**: the person. Their wallet funds the session and can end it.
- **Session key**: a separate key held by a bot, a browser tab, a device or an agent. It is never the owner's key and never holds the owner's money.
- **App**: a protocol's Move module. A session belongs to exactly one app and can spend only through it.
- **Session**: the shared object that records one approval: owner, key, coin, per-spend cap, expiry, paused or not.

## What a session guarantees

Hard limits, enforced by Sui's allowance whatever the app's code does:

1. At most `per_window` is spent in each window (a week by default).
2. At most `lifetime_cap` is ever spent.
3. Nothing is spent after `expires_ms`. A session always has an end date.
4. Money leaves only through the app the allowance is bound to.
5. The owner can revoke at any time with `sui::allowance::revoke`, with no help from the app.

Enforced by Move: only the module that defines the app type can open or spend that app's sessions, because only it can make the app's `internal::Permit`.

Enforced by the library (`yosuku_sessions::session`), **as long as the app keeps rule A2** and takes money only from `session::spend`:

6. Only the session key can spend.
7. No single spend is larger than `max_spend`.
8. A paused session spends nothing. Only the owner pauses, resumes, or changes `max_spend`.
9. A session spends only from the allowance it was opened with, and only its own coin.

Sui gives the app's module its own powers over its allowances: with its permit it can call `allowance::app_balance_spend` and `allowance::rotate_spender` directly. Limits 6 to 9 hold because a conforming app never does. See [what a bad or upgraded app can do](#what-a-bad-or-upgraded-app-can-do).

What the standard does **not** guarantee is what the app does with the money once it has it. That is the app's promise, and rule A3 below exists so the owner can check it.

## Rules for an app

**A1. One app type.** The module defines one struct with `drop` and nothing else, named after the app:

```move
public struct Subscription has drop {}
```

**A2. Standard function shapes.** So that clients, wallets and tools can call any app the same way.

- Open, owner-signed, one type argument (the coin):
  `open<C>(registry: &mut Registry, proposal: AllowanceProposal<Balance<C>>, max_spend: u64, ...yours, clock: &Clock, ctx: &mut TxContext)`
  It must call `session::open` and then `session::share`.
- Each action, session-key-signed, one type argument (the coin):
  `your_action<C>(session: &mut Session<App>, allowance: &mut Allowance<Balance<C>>, withdrawal: AllowanceWithdrawal<Balance<C>>, ...yours, clock: &Clock, ctx: &mut TxContext)`
  It must take the money only from `session::spend`, and must never call `sui::allowance::app_balance_spend` or `sui::allowance::rotate_spender` itself.

**A3. The money has a stated destination.** Within the transaction that spends, the money must end in one of: the owner's own address, a destination the owner fixed when they opened the session, or a position the owner alone can withdraw. An action must never let the session key choose a new recipient. Say which of these your app uses in the module's doc comment.

**A4. Returns go to the owner.** Anything an action produces (bought coins, change, winnings, refunds) is sent to the owner, or held where only the owner can take it. Functions that return such funds may be callable by anyone, because their destination is fixed.

**A5. No hidden authority.** The module must not expose a function that returns the app's permit, or a session's `UID`, to another module.

**A6. Upgrades are disclosed.** If the package is upgradeable, the app's page says so and says who holds the upgrade key.

## Rules for a client or wallet

**C1. Show the limits before the signature**, in the owner's units: per action, per week (or window), and the end date. Show the app's package id.

**C2. Name sessions for people.** The allowance name is `<label> | <unique id>`; show the label.

**C3. List and end.** A wallet lists an owner's sessions with `session::sessions_of(registry, owner)` and offers pause, resume and revoke for each. Revoke must always work, even if the app is gone.

**C4. Never guess the owner.** Anyone can open a session naming any key, so a lookup by key can turn ambiguous at any time. Store the owner when they approve, and pass it with every action. A key that finds two owners must ask which one, not pick.

**C5. Simulate before signing.** A session key's transaction is simulated with checks on; a refusal is reported with nothing signed.

**C6. Idempotent actions.** A bot gives every action a request id and records the signed transaction before sending, so a retry cannot act twice. The id is bound to the whole action (function, amount, arguments), and the transaction carries a value made from the id (and the attempt, after one that failed on chain) alone, so two ids never sign the same transaction (Sui runs a transaction once, and two orders for one amount would be one charge). The signed transaction expires after the next epoch. A retry of an attempt that was cut off looks it up on chain first, and may send the same signed bytes again, which Sui runs at most once; a full epoch after the expiry it gets a final answer and the id stays closed. That answer is taken only from one node's own reply: the reply that says "not found" also carries that node's epoch and oldest kept checkpoint, and both must show it is past the margin and still holds the history since signing.

**C6b. One action at a time per key.** A key that pays gas with its own coin names that coin in every transaction, and two transactions naming one coin at once can both stall until the epoch ends. A client runs one key's actions one after another, and before a new one it finishes that key's earlier actions that were cut off and can still run: sent again first, they run once; built after a newer one, they would lose their gas coin to it and wait a day or two for a final answer. One that cannot be finished and still names the key's coin stops the new one. A key whose gas comes from its address balance names no coin and needs none of this.

**C6c. When the app pays the gas.** The sponsor pays from its address balance and signs first; the session key signs last, and both signatures are recorded before the transaction is sent. So a sponsor that refuses or goes quiet leaves nothing that can run, and a retry never depends on it. The sponsor signs only after reading the transaction itself: one listed action of its app, one allowance, a gas cap, epoch limits that start now, never itself as the sender, and never its own SUI for anything but gas.

**C7. Address balance.** Allowances spend the owner's address balance, not coin objects. The approval moves one window's spending (less what the address balance already holds) into the owner's own address balance by default, never more than the lifetime cap, and leaves the rest of their coins alone. If the wallet holds less than that, the client says so before the owner signs, and opens a part-funded session only when the app asks for one. The owner adds more for later windows with a top-up of their own; tell them when a session is about to run dry. For SUI, the approval and the top-up name the coins that pay their gas: left to choose, newer Sui SDKs pay gas partly from the address balance once it holds SUI, and then every SUI coin of the wallet lands in it.

**C8. Sign-in from another device.** When a device asks a person to approve its key by a link or QR code, the approve page names the device as the device's own claim, shows a check code that the device shows too (the SDK's six digits from the key's address), and the limits (C1). The device waits until a session naming its key is open, then shows which wallet approved it (at least its last four characters), so the person can see it is theirs. If two wallets approved the key, the device signs in as neither (C4): it makes a new key and a new code.

## Objects and events

```
Session<App> { owner, agent, coin, max_spend, expires_ms, paused, allowance_name, spends, total_spent }
Opened  { session, owner, agent, app, coin, max_spend, expires_ms }
Spent   { session, owner, agent, app, amount }
Changed { session, paused, max_spend }
```

Errors from `session`: 1 not the owner, 2 not the session key, 3 paused, 4 over the per-spend cap, 5 wrong allowance, 6 no end date, 7 no rate limit, 8 bad session key, 9 zero amount, 10 name already used, 11 wrong coin.

## What a compromised session key can do

Spend up to what is left of the current window, through the app's actions only, until the owner revokes or the session expires. Under rule A3 that money still goes where the owner agreed. It cannot transfer the owner's funds to itself, raise its own limits, or touch anything outside the allowance.

## What a bad or upgraded app can do

The app's module holds its own permit, so Sui lets it spend and re-key its allowances directly. A malicious app, or an honest one upgraded by whoever holds its upgrade key, can:

- skip `session::spend`, and with it the pause, the per-spend cap and the check on which key spends;
- point an allowance at a different spender with `allowance::rotate_spender`;
- send the money wherever its code says.

It still cannot pass Sui's hard limits: at most the window's amount in each window, never more than the lifetime cap, nothing after the end date, and nothing after the owner revokes. That is the most an owner can lose to a bad app. It is why rule A6 asks every app to say who can upgrade it, and why an owner should approve only apps whose code and upgrade key they trust.

## Status

Draft. The library and one example app pass their Move tests and an end-to-end run on a local Sui network.

Known limits:

- Version 2 of the library gives its shared objects a floor: the oldest version allowed to touch them. An upgrade that retires a faulty version raises the floor in its code, and every object that code touches (or that anyone migrates with `migrate`) then refuses the older version. Version 1 was published before floors existed and does not read them, so it keeps working on any object; only version 2 and later can be retired.
- Whoever holds the library's upgrade key can change its code, and Sui lets any transaction run an app on a newer version of a library it depends on. Every spend hands the library the app's permit, so a hostile upgrade is not ruled out from moving money. Sui's hard limits (1, 2, 3 and 5 above) still bound it. The library is published on Sui mainnet (package `0x7f25fcf3e7bcb1fb3fcf535f52bb96f978e8caea5e9a741079c673c755b2c27e`; version 2, with the floor, at `0xa0bbbc406301f2a9d0dcd924cd5bd131da6c74be8b3a9be43cf1de76c9eec26d`), upgradeable by its publisher. One test session has run on it (approved in a real wallet, charged, revoked); no production app runs on it yet, and it has not had an independent audit.
