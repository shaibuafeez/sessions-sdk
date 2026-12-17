# Changelog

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
