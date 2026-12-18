#!/usr/bin/env node
// npx @yosuku/sessions init my_app
//
// Writes a working starter for your own sessions app: a Move module that follows the standard, its tests, the
// sessions library beside it, and a script showing the owner's approval and the session key's action.
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [cmd, rawName, ...rest] = process.argv.slice(2);
const here = dirname(fileURLToPath(import.meta.url));
const lib = resolve(here, '..', 'move', 'sessions');

function usage(code: number): never {
  console.log(`Usage: yosuku-sessions init <name> [--dir <folder>]

  <name>   your app's module name, lower case with underscores: tips, auto_save, my_bot

Makes <folder> (default ./<name>) with:
  move/<name>/                 your module and its tests, following the session standard
  move/vendor/yosuku_sessions  the sessions library it builds against
  sessions.config.json         where your client reads its ids from
  example.mjs                  the owner's approval and the session key's action
  sign-in.mjs                  a device signing in by QR code: scan, approve on the phone, signed in`);
  process.exit(code);
}

if (cmd === '--help' || cmd === '-h' || !cmd) usage(0);
if (cmd !== 'init' || !rawName) usage(1);
const name = rawName.toLowerCase().replace(/[^a-z0-9_]/g, '_');
if (!/^[a-z][a-z0-9_]*$/.test(name)) { console.error('The name must start with a letter.'); process.exit(1); }
const dirFlag = rest.indexOf('--dir');
const out = resolve(dirFlag >= 0 && rest[dirFlag + 1] ? rest[dirFlag + 1] : name);
if (existsSync(out)) { console.error(`${out} already exists. Nothing was written.`); process.exit(1); }

const Type = name.split('_').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join('');
// Names that do not compile, found by building the starter under each (Sui 1.82.3): types the starter already uses,
// framework and library names, and Move keywords.
const TAKEN_TYPES = new Set(['Allowance', 'AllowanceProposal', 'AllowanceWithdrawal', 'Balance', 'Clock', 'Destination', 'Registry', 'Scenario', 'Session', 'Self']);
const TAKEN_NAMES = new Set(['std', 'sui', 'tx_context', 'vector', 'yosuku_sessions']);
const KEYWORDS = new Set(['abort', 'as', 'break', 'const', 'continue', 'copy', 'else', 'enum', 'false', 'for', 'friend', 'fun', 'if', 'let', 'loop', 'match', 'module', 'move', 'mut', 'native', 'public', 'return', 'struct', 'true', 'type', 'use', 'while']);
if (KEYWORDS.has(name)) { console.error(`"${name}" is a Move keyword, so it cannot name a module. Pick another, like ${name.replace(/_+$/, "")}_app. Nothing was written.`); process.exit(1); }
if (TAKEN_TYPES.has(Type) || TAKEN_NAMES.has(name)) { console.error(`"${name}" clashes with a name the starter already uses (${TAKEN_NAMES.has(name) ? name : Type}), so it would not compile. Pick another, like ${name.replace(/_+$/, "")}_app. Nothing was written.`); process.exit(1); }
const FRAMEWORK = '719fb2960ccfbf9f4d33041f8ea5146d30671696';
const dep = (sub: string) => `{ git = "https://github.com/MystenLabs/sui.git", subdir = "crates/sui-framework/packages/${sub}", rev = "${FRAMEWORK}" }`;

const files: Record<string, string> = {
  [`move/${name}/Move.toml`]: `[package]
name = "${name}"
edition = "2024"
version = "0.1.0"
implicit-dependencies = false

[dependencies]
sui = ${dep('sui-framework')}
std = ${dep('move-stdlib')}
yosuku_sessions = { local = "../vendor/yosuku_sessions" }

[addresses]
${name} = "0x0"
`,

  [`move/${name}/sources/${name}.move`]: `/// ${Type}: sessions for your protocol.
///
/// A person approves a limit once in their own wallet. After that a session key can call \`act\` inside that
/// limit, and nothing else. This starter sends the money to one destination the owner chose when they approved.
/// Replace the body of \`act\` with the one thing your sessions are for (a swap, a deposit, an order), and keep
/// the rule that matters: the owner must be able to read, in this file, where their money can go.
module ${name}::${name};

use std::internal;
use sui::allowance::{Allowance, AllowanceProposal, AllowanceWithdrawal};
use sui::balance::Balance;
use sui::clock::Clock;
use sui::coin;
use sui::dynamic_field as df;
use yosuku_sessions::session::{Self, Registry, Session};

/// Your app type. Sessions are bound to it, and only this module can make its permit.
public struct ${Type} has drop {}

/// What this app remembers about a session: here, where its money goes.
public struct Destination has copy, drop, store {}

/// Owner-signed, once. Standard shape: (registry, proposal, max_spend, ...yours, clock).
public fun open<C>(
    registry: &mut Registry,
    proposal: AllowanceProposal<Balance<C>>,
    max_spend: u64,
    destination: address,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    let mut s = session::open<C, ${Type}>(registry, proposal, max_spend, internal::permit<${Type}>(), clock, ctx);
    df::add(session::uid_mut(&mut s, internal::permit<${Type}>()), Destination {}, destination);
    session::share(s);
}

/// Session-key-signed. Standard shape: (session, allowance, withdrawal, ...yours, clock).
/// \`session::spend\` checks the key, the pause, the allowance and the per-spend cap; Sui checks the rest.
public fun act<C>(
    s: &mut Session<${Type}>,
    allowance: &mut Allowance<Balance<C>>,
    withdrawal: AllowanceWithdrawal<Balance<C>>,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    let money = session::spend(s, allowance, withdrawal, internal::permit<${Type}>(), clock, ctx);
    // Your one action goes here. Whatever it does, \`money\` must end where the owner agreed.
    coin::send_funds(coin::from_balance(money, ctx), destination(s));
}

public fun destination(s: &Session<${Type}>): address { *df::borrow(session::uid(s), Destination {}) }
`,

  [`move/${name}/tests/${name}_tests.move`]: `#[test_only]
module ${name}::${name}_tests;

use sui::allowance::{Self, Allowance};
use sui::balance::Balance;
use sui::clock::{Self, Clock};
use sui::coin;
use sui::test_scenario::{Self as ts, Scenario};
use ${name}::${name}::{Self as app, ${Type}};
use yosuku_sessions::session::{Self, Registry, Session};

public struct USD has drop, store {}

const OWNER: address = @0xA11CE;
const KEY: address = @0xB0B;
const DEST: address = @0xD357;
const STRANGER: address = @0xE7E;
const DAY: u64 = 86_400_000;

/// The owner holds $100 and approves: $10 an action, $25 a week, 30 days.
fun setup(): (Scenario, Clock) {
    let mut sc = ts::begin(OWNER);
    session::init_for_testing(sc.ctx());
    sc.next_tx(OWNER);
    let clock = clock::create_for_testing(sc.ctx());
    coin::send_funds(coin::mint_for_testing<USD>(100_000_000, sc.ctx()), OWNER);
    let mut reg = sc.take_shared<Registry>();
    let proposal = allowance::propose_for_app<Balance<USD>, ${Type}>(
        b"my session".to_string(), KEY, option::none(), option::none(), option::some(30 * DAY),
        option::some(allowance::periodic_rate_limit(7 * DAY, 25_000_000)), sc.ctx(),
    );
    app::open<USD>(&mut reg, proposal, 10_000_000, DEST, &clock, sc.ctx());
    ts::return_shared(reg);
    (sc, clock)
}

fun act_as(sc: &mut Scenario, clock: &Clock, who: address, amount: u64) {
    sc.next_tx(who);
    let mut s = sc.take_shared<Session<${Type}>>();
    let mut a = sc.take_shared<Allowance<Balance<USD>>>();
    let w = allowance::new_withdrawal_for_testing(object::id(&a), ts::withdraw_balance_from_address<USD>(OWNER, amount));
    app::act<USD>(&mut s, &mut a, w, clock, sc.ctx());
    ts::return_shared(a);
    ts::return_shared(s);
}

#[test]
fun the_key_acts_and_the_money_goes_where_the_owner_agreed() {
    let (mut sc, clock) = setup();
    act_as(&mut sc, &clock, KEY, 10_000_000);
    sc.next_tx(OWNER);
    assert!(ts::settled_balance<USD>(DEST) == 10_000_000);
    assert!(ts::settled_balance<USD>(OWNER) == 90_000_000);
    assert!(ts::settled_balance<USD>(KEY) == 0);
    clock.destroy_for_testing();
    sc.end();
}

#[test, expected_failure(abort_code = 4, location = yosuku_sessions::session)]
fun one_action_cannot_pass_the_cap() {
    let (mut sc, clock) = setup();
    act_as(&mut sc, &clock, KEY, 10_000_001);
    clock.destroy_for_testing();
    sc.end();
}

#[test, expected_failure(abort_code = 2, location = yosuku_sessions::session)]
fun a_stranger_cannot_act() {
    let (mut sc, clock) = setup();
    act_as(&mut sc, &clock, STRANGER, 1_000_000);
    clock.destroy_for_testing();
    sc.end();
}

#[test, expected_failure(abort_code = sui::allowance::EExceedsRateLimit)]
fun the_weekly_limit_holds() {
    let (mut sc, clock) = setup();
    act_as(&mut sc, &clock, KEY, 10_000_000);
    act_as(&mut sc, &clock, KEY, 10_000_000);
    act_as(&mut sc, &clock, KEY, 5_000_001);
    clock.destroy_for_testing();
    sc.end();
}
`,

  'sessions.config.json': JSON.stringify({
    package: '0xYOUR_PUBLISHED_PACKAGE', module: name,
    coinType: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
    network: 'mainnet',
  }, null, 2) + '\n',

  'example.mjs': `// Both sides of a session, with your module. Fill in sessions.config.json after you publish.
import { readFileSync } from 'node:fs';
import { defineApp, newSessionKey } from '@yosuku/sessions';

const app = defineApp(JSON.parse(readFileSync(new URL('./sessions.config.json', import.meta.url), 'utf8')));

// 1. Your bot makes a session key. It is not the person's key. Store the secret.
const { key, secret } = newSessionKey();

// 2. The person approves once, in their own wallet: $10 an action, $25 a week, 30 days.
//    Hand this transaction to their wallet to sign (dapp-kit's signAndExecuteTransaction, or any Sui wallet).
export const approval = (owner, destination) => app.openTx({
  owner, agent: key.toSuiAddress(), maxSpend: 10_000_000n, perWindow: 25_000_000n, days: 30,
  label: '${Type}', extra: (tx) => [tx.pure.address(destination)],
});

// 3. From then on the key acts alone, inside the limit. Store the owner's address when they approve, and name each
//    action with a request id (an order id): a retry with the same id never acts twice (pass a durable store in a bot).
export const act = (owner, amount, requestId) => app.act({ signer: key, owner, fn: 'act', amount, requestId });

// 4. The owner stays in charge: pause, resume, lower the cap, or end it.
export const end = async (owner) => {
  const s = await app.session(owner, key.toSuiAddress());
  if (!s) throw new Error('No live session to end.');
  return app.manageTx(s, 'revoke');
};
`,

  'sign-in.mjs': `// This script is a device (a bot, a robot, a terminal) signing in from someone's phone. It prints a QR code; they
// scan it, Slush opens your approve page, they approve one limit, and the device is signed in.
//
//   APPROVE_URL=https://your.app/approve node sign-in.mjs
//
// Your approve page reads the request with readSignIn(location.href), shows the device's name, the code and the
// limits, and asks their wallet to sign app.openTx({ owner, agent, ... }). See the README's "Sign in from another device".
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { defineApp, newSessionKey, qrCode, sessionKeyFromSecret, signInRequest } from '@yosuku/sessions';

const app = defineApp(JSON.parse(readFileSync(new URL('./sessions.config.json', import.meta.url), 'utf8')));
const approveUrl = process.env.APPROVE_URL;
if (!approveUrl) { console.error('Set APPROVE_URL to your approve page.'); process.exit(1); }

// This device's own key. Its secret stays here, in a file only you can read (gitignored). It holds none of their money.
const keyFile = new URL('./device-key.json', import.meta.url);
let key;
if (existsSync(keyFile)) key = sessionKeyFromSecret(JSON.parse(readFileSync(keyFile, 'utf8')).secret);
else { const made = newSessionKey(); key = made.key; writeFileSync(keyFile, JSON.stringify({ secret: made.secret }), { mode: 0o600 }); }

const request = signInRequest({ approveUrl, agent: key.toSuiAddress(), device: process.env.DEVICE_NAME ?? 'Terminal' });
console.log(qrCode(request.slushUrl, 'text'));
console.log(\`Scan this with your phone (or open \${request.url}).\\nApprove only if the page shows \${request.code}.\\n\`);

const session = await app.waitForSession(key.toSuiAddress());
if (!session) { console.log('Nobody approved in 10 minutes. Run it again.'); process.exit(1); }
writeFileSync(new URL('./device-owner.json', import.meta.url), JSON.stringify({ owner: session.owner }) + '\\n');
console.log(\`Signed in to the wallet ending \${session.owner.slice(-4)}, until \${new Date(session.expiresMs).toLocaleString()}. If that is not your wallet, revoke it.\`);
console.log('From now on this device acts with app.act({ signer: key, owner, ... }), inside that limit.');
`,

  '.gitignore': `node_modules
device-key.json
device-owner.json
.sessions
`,

  'README.md': `# ${name}

Sessions for your protocol, on Sui allowances. Made with \`@yosuku/sessions\`.

1. **Make it yours.** Open \`move/${name}/sources/${name}.move\` and replace the body of \`act\` with the one thing your sessions do.
2. **Test.** \`cd move/${name} && sui move test\` (Sui 1.82 or newer).
3. **Publish** your package with \`sui client publish\`, and put its id in \`sessions.config.json\`.
4. **Use it.** \`example.mjs\` has the owner's approval and the session key's action.
5. **Sign a device in by QR.** \`APPROVE_URL=https://your.app/approve node sign-in.mjs\` prints a QR code; the person approves on their phone.

The rules your module must keep are in the standard: node_modules/@yosuku/sessions/SPEC.md
`,
};

if (!existsSync(lib)) { console.error('The sessions library is missing from this install.'); process.exit(1); }
for (const [path, content] of Object.entries(files)) {
  const full = join(out, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}
mkdirSync(join(out, 'move', 'vendor'), { recursive: true });
cpSync(join(lib, 'sources'), join(out, 'move', 'vendor', 'yosuku_sessions', 'sources'), { recursive: true });
cpSync(join(lib, 'Move.toml'), join(out, 'move', 'vendor', 'yosuku_sessions', 'Move.toml'));
// With its publish record, your package links to the library already on chain and does not publish a second copy.
if (existsSync(join(lib, 'Published.toml'))) cpSync(join(lib, 'Published.toml'), join(out, 'move', 'vendor', 'yosuku_sessions', 'Published.toml'));

if (name !== rawName) console.log(`Using the name "${name}" (Move module names are lower case with underscores; you typed "${rawName}").`);
console.log(`Made ${out}

  cd ${out}/move/${name} && sui move test     the starter's tests (needs Sui 1.82 or newer)
  edit sources/${name}.move                    put your one action in act()
  then publish, fill in sessions.config.json, and see example.mjs`);

// Allowances arrived in Sui 1.82. On an older CLI every starter test fails with an error that does not say why.
try {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(execFileSync('sui', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  if (m && (Number(m[1]) < 1 || (Number(m[1]) === 1 && Number(m[2]) < 82))) {
    console.log(`\nYour Sui is ${m[0]}. The tests need 1.82 or newer; on ${m[0]} they all fail with UNEXPECTED_VERIFIER_ERROR in sui::funds_accumulator. Update Sui first (brew upgrade sui, or suiup).`);
  }
} catch {
  console.log('\nNo `sui` command was found. Install Sui 1.82 or newer to run the tests.');
}
