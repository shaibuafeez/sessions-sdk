# Changelog

## 0.8.0

- **Your app can pay the gas.** Until now every session key had to hold its own SUI. Pass a `sponsor` to `defineApp` and
  one key of yours pays for every `act()`; the session keys hold no SUI at all.
  - `gasSponsor(config, { signer, functions, maxGas, allow })` is the paying side. It reads each transaction and signs only
    what `act()` builds for your app, up to `maxGas`, and never spends its own SUI on anything but gas. `allow` is your own
    limit per key.
  - The gas key can stay on your server while the session key is in a browser: `sponsor` is any `{ address, sign }`.
  - One request id still never charges twice. The sponsor signs first and the session key last, so a sponsor that refuses
    or goes quiet leaves nothing behind, and both signatures are recorded before sending, so a retry does not need it.
  - Gas comes from the sponsor's address balance, not from its coins, so keys never wait for each other.
  - Without a `sponsor` nothing changes, and requests recorded by 0.7.0 are finished as before.
- **Works with `@mysten/sui` 3.** 0.7.0 asked for version 2 only, so npm refused to install it next to version 3. Now
  either works: 3.x, or 2.37 and newer. Nothing changes in your code, and requests recorded by 0.7.0 on version 2 are
  finished as usual after you move to version 3. `@mysten/sui` 3 needs Node 22 or newer.
- **Fixed: two processes retrying a request that failed on chain could each charge it.** One could clear the record the
  other had just written. A failed attempt now keeps its record and the next one gets its own, so only one can go ahead.
  This covers `act()` and `bet()`. `act()` with one process per key was not affected; `bet()` was, if the same request
  was retried twice at once. Stop processes on 0.7.0 before you start this version on their store.
- **Fixed: a key that pays gas from its address balance could not retry a failed request until the next epoch.** The retry
  was the same transaction, so Sui repeated the failure.
- **No change on chain.** The Move library is the same. Sui's allowance module has not changed between the framework it
  was built with and the current mainnet release (1.86.1).
- The local end-to-end test gives the Sui CLI its own config, so it no longer depends on which network yours points at.

## 0.7.0

- **Sign in from another device, by QR code.** A device (a bot, a robot, a terminal, a browser on someone else's
  computer) makes its own session key and shows a QR code. The person scans it with their phone, Slush opens your
  approve page, they approve one limit, and the device is signed in. Their private key stays on their phone; the
  device's key stays on the device.
  - `signInRequest({ approveUrl, agent, device })`: the link, the same link opened inside Slush (`slushUrl`, for the QR
    code), and a six-digit `code` the device and the approve page both show.
  - `readSignIn(url)` for the approve page: which key is asking, its name (cleaned to plain words) and the code.
  - `qrCode(text, 'svg' | 'text')`: an SVG for a page, block characters for a terminal. Built on `qr` (no dependencies).
  - `app.waitForSession(agent)`: waits until a wallet approves the key, then returns the live session. It finds the
    wallet from the library's `Opened` events and reads the session itself from chain. It refuses to guess when two
    wallets approved the same key, and takes `owner`, `timeoutMs`, `everyMs` and an abort `signal`.
  - `slushLink(url)` and `qrCode` are also exported from `@yosuku/sessions/predict`, for a QR code of
    `session.approvalLink()`.
  - `init` writes `sign-in.mjs`, the device side, ready to run, and a `.gitignore` that keeps the device's key out of git.
- **The standard** gains C8: what an approve page and a device show when signing in from another device.
- Tested on a local network: a device waits, a phone-style approval opens the session, the device sees it in under two
  seconds and charges; approved earlier, never approved, stopped, two wallets and a known owner each behave as above.
  The starter's own `sign-in.mjs` signed a device in the same way.

## 0.6.3

- **DeepBook Predict version 6.** On December 17, 2026 DeepBook moved Predict on mainnet to version 6 and switched off
  the old packages, so every Predict bet built by 0.6.2 or earlier now fails. The venue ids move to predict
  `0x28d67af3…aef6aebb` and predict_orders `0x5fffcc1e…054bcd15`. Nothing else changes: same functions, same session
  contract, no new approval needed.

## 0.6.2

Docs only; the code is 0.6.1's.

- **One real session has run on the mainnet library** (December 17, 2026): a test app made by `init`, approved in Slush,
  topped up, charged 0.01 SUI by its key, revoked. Slush signed the gas coins the SDK named and nothing was swept.
- **SKILL.md, from that run:** build commands that work whatever the CLI's active environment is (local and mainnet),
  what a mainnet publish costs (about 1.05 SUI) and how to price it with `--dry-run`, publishing from a browser wallet,
  a working dApp Kit 1.1 + gRPC + Slush snippet, the request id format, retries that move no money, payees and storage
  rebates landing in the address balance, wallets with no coin objects, and real mainnet gas costs.

## 0.6.1

Two items from a review of 0.6.0.

- **A key approved again stayed stuck until the process restarted.** `act()` remembers each key's live session and read
  it again only after a chain refusal. A revoked session's allowance is deleted, which fails earlier, while building,
  so the old session was never dropped: every later charge failed with "Object ... not found", and right after a
  revoke the message was that instead of "no live session". Now anything that stops a request before it is signed
  (a refusal, a build or simulation error, the client's own cap check) forgets the remembered session and reads it
  again once. After a revoke the key gets "This key has no live session with that wallet"; approved again, it charges
  at once.
- **A lost answer now says the charge may still run.** Since 0.6.0 a request that was cut off is sent before that key's
  next one, so a "socket hang up" from `act()` could be followed by the charge landing. The error now reads "No answer
  from Sui for this request (<digest>): <reason>. It is signed and recorded, so it may still run ... Do not report it
  as failed or charge again under a new id; retry with the same requestId to get its result." `execute()` without a
  request id says the same with the digest to check.

## 0.6.0

Fixes from an outside review of 0.5.0, each reproduced on a local Sui network first and now in `npm run test:local`.

- **Two orders for the same amount were one charge.** Nothing in the transaction was unique to a request, so two request
  ids for one amount, built at the same moment (or one cut off and then another), signed the same bytes: Sui ran it once
  and both were reported done. Each request now carries a value made from its own id, as an unused input and as the
  nonce of its expiry. Three such charges at once are three charges.
- **Parallel charges from one key mostly failed,** and the losers could not be retried for a day or two: they all named
  the key's one gas coin. `act()` now runs one key's requests one after another in a process, and first finishes any
  earlier request of that key that was cut off (sent again, it runs once; built after a newer one, it lost its gas
  coin). One that cannot be finished and still names the coin stops the new request with a clear message.
  **Behaviour change:** a cut-off request now runs before the key's next one, inside its signed window, instead of being
  left to die. It still never runs after that window.
- **A key whose SUI was in its address balance could not act at all** (found while fixing the above): Sui refuses an
  epoch expiry on a transaction with no coin inputs. Requests now use a `ValidDuring` expiry, which works either way.
  Such a key names no coin, so several processes can share it.
- **A SUI approval or top-up moved the whole wallet into the address balance** once it held any SUI: left to choose,
  `@mysten/sui` pays gas partly from the address balance and merges every coin. `openTx` and `topUpTx` now name the
  coins that pay their gas (the fewest that cover the amount and 0.1 SUI), so only the amount asked moves.
- **`act()` slowed as a wallet's sessions piled up** (87 calls with 41 sessions) and stopped past 1,000 allowances.
  Sessions and allowances are read in batches of 50, allowances only when one of the app's sessions can match, with no
  cap; `act` remembers the live session per owner and key and reads it again once on a refusal. 17 sessions: 7 calls,
  then 3.
- **`network: 'testnet'` or `'localnet'` still connected to mainnet** unless a URL was passed. Each network now has its
  own endpoints (`endpoints(options, network)`).
- **A mistyped `manageTx` action paused and left the allowance live,** in the app client and in the bets client. Both now
  refuse anything but their actions, and a null session. The `init` example checks for no live session.
- **`init` made starters that did not compile** for 45 names (destination, session, clock, balance, allowance,
  registry, scenario, std, sui, vector, tx_context, Move keywords...), found by building the starter under each. It now
  refuses exactly those, before writing anything.
- **Refusals in words.** A refusal found while building (Move aborts, the allowance's spender check, an empty address
  balance) now reads "Refused by the chain's own simulation; nothing was signed: <reason>", with the chain's code kept
  ("abort code: 3, in session::spend"). Other build failures read "Could not build the transaction; nothing was signed".
- Plain numbers for amounts get a clear message instead of a TypeError. `appType` must be a Move struct name, and
  `ownerOf` sends it as a GraphQL variable.

Bets (`@yosuku/sessions/predict`) are unchanged: the gas station picks their gas coin.

## 0.5.0

The library was upgraded on Sui mainnet to version 2 (package `0xa0bbbc406301f2a9d0dcd924cd5bd131da6c74be8b3a9be43cf1de76c9eec26d`,
transaction `4c5Rr5wiQ6reLpmLzA2RDYi1TWuaMMcAUXXbiPPia9z1`). Types keep the first version's address.


- **The library gets a version floor (Move, version 2).** Sui keeps every published version of a package callable, and
  an app keeps calling the version it was built against, so a fault found in the library could stay live in old apps.
  Now the Registry and every Session carry the oldest version allowed to touch them. A later upgrade that retires a
  faulty version raises that floor in its code; every object it touches, or that anyone passes to `migrate` /
  `migrate_registry`, then refuses the older code with `ERetired` (12). Nothing is retired by version 2 itself, so no
  object changes until a later version asks for it.
- **The limit:** version 1 was published before floors existed and does not read them. It keeps working on every
  object. Only version 2 and later can be retired.
- **The SDK calls the newest version.** `DEPLOYMENTS` and `sessions` take `publishedAt`, where the library's calls go;
  types keep the first version's address, as Sui keeps them. Without it, calls go to `package` as before.
- `scripts/upgrade.sh <net> --check` builds, simulates and prices the upgrade without signing; without `--check` it
  signs with `sui keytool sign` (offline) and records the new version in `deployments/`, `Published.toml` and
  `src/app.ts`.

## 0.4.2

The last open item on the path that decides whether money moved, found in review of 0.4.1.

- **"Never reached Sui" is decided by one node, from its own reply.** 0.4.1 read the epoch (or Sui's clock) in one call and
  looked the transaction up in another. Behind a load-balanced endpoint those two calls can reach two nodes at different
  heights: a node ahead gives the epoch, a node behind says "not found", and a request that ran is closed as unspent.
  Now the lookup's own reply decides. Sui stamps every gRPC reply with the node's epoch, time and oldest kept checkpoint,
  so the node that says "not found" is the node whose progress is checked.
- **A day of margin.** Sui adds those stamps as the reply leaves, so a node catching up fast could pass the deadline
  during the lookup itself. A request is now closed for good one full epoch after its expiry, and a bet one day after its
  round closed, by that node's stamp. Until then a retry says it can no longer run and when the answer becomes final,
  and sends nothing.
- **History check.** Nodes prune old transactions. Each recorded request now keeps the checkpoint it was signed at, and
  it is closed only if the node that answered still holds every checkpoint since then. Otherwise the retry says the node
  cannot tell and asks for a full-history node. Records from 0.4.0 and 0.4.1 use the start of the epoch they were signed
  in (bets: of the epoch eight days before the round's close).
- If one node has the transaction and another does not, the retry stops and says so instead of deciding.

Nothing that gets signed changes. A recorded request now also stores `from`, the checkpoint it was signed at. Upgrading
from 0.4.1 needs no code change. The library's shared objects still have no version check; that needs a Move upgrade.

## 0.4.1

Two timing fixes on the path that decides whether money moved, found in review of 0.4.0.

- **A recorded request is no longer closed as "never reached Sui" when it ran at the last moment of its final epoch.**
  When a retry finds a cut-off request, the SDK now reads the epoch first and looks the transaction up second. In
  0.4.0 the lookup came first, so a request that ran between the two calls was closed with "nothing was spent"
  although it had spent, and a new `requestId` would have spent again.
- **A bet's round is judged closed by Sui's clock, not the machine's.** A cut-off bet is closed for good once its
  round has been closed for a minute. 0.4.0 compared the round's close with `Date.now()`, so a machine whose clock
  ran a minute fast could close a bet that could still land. 0.4.1 reads Sui's shared clock (object `0x6`), before
  the lookup for the same reason as above. If Sui's clock cannot be read, nothing is closed and the retry says so.
- **`extra` is built twice with a short pause in between**, so an `extra` that reads a millisecond clock now builds
  differently and is refused before anything is sent (in 0.4.0 both builds usually saw the same millisecond). A clock
  read at coarser resolution can still slip through; a retry of such a request then fails safely with "belongs to a
  different action".
- `funding()` returns `cap` again, as a deprecated alias of `lifetimeCap`, so code written for 0.3.0 still reads it.

No change to what gets signed or sent. Upgrading from 0.4.0 needs no code change.

## 0.4.0

- `openTx` moves one window's worth into the owner's address balance by default, not the whole lifetime cap. Pass
  `fund: 'lifetime'` (or an amount) for more, and use the new `topUpTx` for later windows.
- A recorded request is signed to expire after the next epoch. A retry after that gets a final "never reached Sui"
  answer and the id stays closed.
- A bet that never landed is closed for good once its round has been closed for a minute.
- `extra` must build the same arguments every time; `fingerprint` builds it twice and refuses if they differ.

### Upgrading from 0.3.0

- **Sessions now run dry after their first window unless more is moved in.** 0.3.0's `openTx` funded the whole
  lifetime cap up front; 0.4.0 funds one window. To keep 0.3.0's behaviour, pass `fund: 'lifetime'` to `openTx`.
  Otherwise call `topUpTx({ owner, upTo })` for the owner to sign before each window (or when `funding().short` is
  above 0).
- **`funding()` changed shape.** It returns `target` (what the address balance should hold) and `lifetimeCap` (most
  the session can ever spend). 0.3.0's `cap` was the lifetime cap; 0.4.0 dropped it and 0.4.1 brings it back as a
  deprecated alias. `short` is now measured against `target`, not the lifetime cap.
