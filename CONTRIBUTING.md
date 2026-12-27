# Contributing

Thanks for helping. Issues, questions and pull requests are all welcome.

## Found a way to spend outside a limit?

Don't open a public issue. Report it privately: see [SECURITY.md](SECURITY.md).

## Set up

```bash
git clone https://github.com/shaibuafeez/sessions-sdk && cd sessions-sdk
npm ci
npm test                                   # build + offline unit tests
cd move/example && sui move test           # Move tests (Sui 1.82 or newer; CI uses 1.86.1)
```

The whole flow on a local Sui network (publish, approve, charge, every limit, revoke):

```bash
sui start --with-faucet --force-regenesis --with-graphql  # in another terminal (needs Postgres)
npm run test:local
```

## Where things live

| Path | What it is |
|---|---|
| `move/sessions` | The Move library (`yosuku_sessions::session`), published on Sui mainnet |
| `move/example` | A subscription app built on it, and all the Move tests |
| `src/app.ts` | `defineApp`: open, act, manage and read sessions for any app |
| `src/chain.ts` | Sui reads and the rules for retrying a cut-off request |
| `src/cli.ts` | `npx @yosuku/sessions init` |
| `SPEC.md` | The rules an app and a client follow, and what is guaranteed |

## Pull requests

- One change per pull request, with a test that fails without it.
- `npm test` and the Move tests pass. CI runs both.
- Say in plain words what changes for someone using the SDK, and add a line to `CHANGELOG.md`.
- Anything that signs, sends or decides whether money moved needs a test for the failure case too (the node is down, the reply is late, the retry comes a day later).
- No keys, tokens or wallet files in commits.

## Changing the Move library

The library is live on mainnet and is changed by package upgrade, so a change must stay upgrade-compatible: no change
to a public function's signature or to an existing struct's fields; new functions and structs are fine. Every function
that changes a Registry or a Session calls `gate` first, so the version floor keeps working. Say in the pull request
whether it needs an upgrade.

## Questions

Open an issue with the "Use it in my app" template. Tell us what your app does and what a session should be allowed
to do; we'll help you wire it in.
