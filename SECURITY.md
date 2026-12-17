# Security

This library moves people's money, so a fault in it matters more than most.

## Report a problem privately

Use GitHub's private report: [Report a vulnerability](https://github.com/shaibuafeez/sessions-sdk/security/advisories/new)
(the Security tab of this repo). Only the maintainers see it. Please don't post it in a public issue, a chat or on X
until it is fixed.

Include what you can: the version or package id, the steps, and what moved or could move that shouldn't.

## What counts

- A session key spending outside what the owner approved: more than the per-spend cap, the window limit or the
  lifetime cap, after the expiry, after a pause or revoke, from another session's allowance, or in another coin.
- Anyone other than the owner changing or ending a session.
- The client acting twice for one request id, or closing a request as "never ran" when it ran.
- The client signing or sending something other than what its caller asked for.

## What happens next

We confirm the report, fix it, and tell you before anything is public. If the Move library is at fault, the fix ships
as a package upgrade, and the faulty version can be retired with the version floor (see `SPEC.md`). Version 1 of the
library cannot be retired this way, because it was published before the floor existed.

There is no bug bounty yet, and the library has not had an independent audit.

## Supported versions

The latest npm release and the latest version of the library on mainnet.
