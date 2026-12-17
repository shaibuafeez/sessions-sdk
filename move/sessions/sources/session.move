/// Sessions for any protocol, on Sui's native allowances.
///
/// A person approves a spending limit once, in their own wallet. A session key (a bot, a browser, a robot) can
/// then act for them inside that limit, through YOUR module and nothing else. The key never holds their money
/// and is never their key.
///
/// Sui's allowance already enforces the amount per window, the lifetime cap, the expiry, the one spender and the
/// one app, and lets the funder revoke. This module adds what every protocol would otherwise rewrite: a session
/// object with a cap on each single spend, pause and resume, one allowance bound to one session, a list of each
/// owner's sessions, and events with one shape.
///
/// To use it, your module defines an app type and calls two functions:
///
///     public struct MyApp has drop {}
///
///     public fun open<C>(reg: &mut Registry, p: AllowanceProposal<Balance<C>>, max: u64, clock: &Clock, ctx: &mut TxContext) {
///         session::share(session::open<C, MyApp>(reg, p, max, internal::permit<MyApp>(), clock, ctx));
///     }
///
///     public fun act<C>(s: &mut Session<MyApp>, a: &mut Allowance<Balance<C>>, w: AllowanceWithdrawal<Balance<C>>, clock: &Clock, ctx: &mut TxContext) {
///         let money = session::spend(s, a, w, internal::permit<MyApp>(), clock, ctx);
///         // ...the one thing your sessions are for. Where `money` goes is your module's promise to the owner.
///     }
///
/// Only the module that defines `MyApp` can make its permit, so only your module can open or spend its sessions.
module yosuku_sessions::session;

use std::internal::Permit;
use std::string::String;
use std::type_name::{Self, TypeName};
use sui::allowance::{Self, Allowance, AllowanceProposal, AllowanceWithdrawal};
use sui::balance::Balance;
use sui::clock::Clock;
use sui::dynamic_field as df;
use sui::event;
use sui::table::{Self, Table};

const ENotOwner: u64 = 1;
const ENotAgent: u64 = 2;
const EPaused: u64 = 3;
const EOverSpendLimit: u64 = 4;
const EWrongAllowance: u64 = 5;
const ENoExpiry: u64 = 6;
const ENoRateLimit: u64 = 7;
const EBadAgent: u64 = 8;
const EZero: u64 = 9;
const ENameTaken: u64 = 10;
const EWrongCoin: u64 = 11;
const ERetired: u64 = 12;

/// This code's version. The first version was published without one and counts as 1.
const VERSION: u64 = 2;
/// The oldest version still allowed to touch an object this code touches. An upgrade that retires a faulty version
/// raises it, and from then on every object it touches refuses the older code. Nothing is retired yet.
const MIN_VERSION: u64 = 1;

/// Every owner's sessions, so a wallet or an app can list them without an indexer.
public struct Registry has key {
    id: UID,
    by_owner: Table<address, vector<ID>>,
}

/// One approval: `agent` may spend `owner`'s `coin` through app `A`, at most `max_spend` at a time, inside the
/// allowance named `allowance_name`. Always a shared object. It holds no money.
public struct Session<phantom A> has key {
    id: UID,
    owner: address,
    agent: address,
    coin: TypeName,
    max_spend: u64,
    expires_ms: u64,
    paused: bool,
    allowance_name: String,
    spends: u64,
    total_spent: u64,
}

public struct NameKey has copy, drop, store { owner: address, name: String }
/// On a shared object: the oldest version allowed to touch it. Absent means 1, so every version may.
public struct FloorKey has copy, drop, store {}

public struct Opened has copy, drop { session: ID, owner: address, agent: address, app: TypeName, coin: TypeName, max_spend: u64, expires_ms: u64 }
public struct Spent has copy, drop { session: ID, owner: address, agent: address, app: TypeName, amount: u64 }
public struct Changed has copy, drop { session: ID, paused: bool, max_spend: u64 }

fun init(ctx: &mut TxContext) {
    transfer::share_object(Registry { id: object::new(ctx), by_owner: table::new(ctx) });
}

// === Versions ===
// Sui keeps every published version of a package callable, and an app keeps calling the version it was built
// against. So a fault found in this library could stay live in old apps. Each shared object therefore carries a
// floor: the oldest version allowed to touch it. Code below the floor stops at once with ERetired.
//
// The floor only rises, and only to the MIN_VERSION of code the package owner has published, so anyone may apply it
// (`migrate`), and every call of this code applies it to the objects it touches. Version 1 was published before
// floors existed and does not read them; it still runs as it did.

fun floor_of(id: &UID): u64 { if (df::exists(id, FloorKey {})) *df::borrow(id, FloorKey {}) else 1 }

fun raise(id: &mut UID, min: u64) {
    assert!(VERSION >= floor_of(id), ERetired);
    if (floor_of(id) < min) {
        if (df::exists(id, FloorKey {})) *df::borrow_mut(id, FloorKey {}) = min
        else df::add(id, FloorKey {}, min);
    }
}

fun gate(id: &mut UID) { raise(id, MIN_VERSION) }

/// Apply this version's floor to the registry. Anyone may: the floor is the package owner's, not the caller's.
public fun migrate_registry(registry: &mut Registry) { gate(&mut registry.id) }

/// Apply this version's floor to a session. Anyone may.
public fun migrate<A>(session: &mut Session<A>) { gate(&mut session.id) }

public fun version(): u64 { VERSION }
public fun registry_floor(registry: &Registry): u64 { floor_of(&registry.id) }
public fun floor<A>(session: &Session<A>): u64 { floor_of(&session.id) }

// === Open ===

/// Open a session from the owner's allowance proposal, made in the same transaction with
/// `sui::allowance::propose_for_app<Balance<C>, A>`. The proposal carries the agent, the amount per window, the
/// lifetime cap and the expiry; this issues it. An expiry and a rate limit are required: a session is never
/// open-ended. Finish with `share`.
public fun open<C, A>(
    registry: &mut Registry,
    proposal: AllowanceProposal<Balance<C>>,
    max_spend: u64,
    permit: Permit<A>,
    clock: &Clock,
    ctx: &mut TxContext,
): Session<A> {
    gate(&mut registry.id);
    let owner = ctx.sender();
    let (agent, expires_ms, name) = {
        let s = proposal.settings();
        assert!(s.funder() == owner, ENotOwner);
        let spender = s.spender();
        assert!(spender.is_some() && *spender.borrow() != owner && *spender.borrow() != @0x0, EBadAgent);
        let exp = s.expiration_timestamp_ms();
        assert!(exp.is_some() && *exp.borrow() > clock.timestamp_ms(), ENoExpiry);
        assert!(s.rate_limit().is_some(), ENoRateLimit);
        (*spender.borrow(), *exp.borrow(), *s.name())
    };
    assert!(max_spend > 0, EZero);
    // One allowance, one session: the name is the binding, so it must be new for this owner.
    let key = NameKey { owner, name };
    assert!(!df::exists(&registry.id, key), ENameTaken);
    df::add(&mut registry.id, key, true);
    allowance::issue<Balance<C>, A>(proposal, allowance::settings_permit(permit), ctx);

    let mut session = Session<A> {
        id: object::new(ctx), owner, agent, coin: type_name::with_defining_ids<C>(), max_spend, expires_ms,
        paused: false, allowance_name: name, spends: 0, total_spent: 0,
    };
    gate(&mut session.id);
    let id = object::id(&session);
    if (registry.by_owner.contains(owner)) registry.by_owner.borrow_mut(owner).push_back(id)
    else registry.by_owner.add(owner, vector[id]);
    event::emit(Opened { session: id, owner, agent, app: type_name::with_defining_ids<A>(), coin: session.coin, max_spend, expires_ms });
    session
}

public fun share<A>(session: Session<A>) { transfer::share_object(session); }

// === Spend ===

/// Draw from the owner's wallet for one action of app `A`. The sender must be the session's agent, the session
/// must not be paused, the allowance must be the one this session was opened with, and the amount must be within
/// the per-spend cap. Sui then applies the allowance's own limits and expiry. Returns the money to your module.
public fun spend<C, A>(
    session: &mut Session<A>,
    allowance: &mut Allowance<Balance<C>>,
    withdrawal: AllowanceWithdrawal<Balance<C>>,
    permit: Permit<A>,
    clock: &Clock,
    ctx: &TxContext,
): Balance<C> {
    gate(&mut session.id);
    assert!(ctx.sender() == session.agent, ENotAgent);
    assert!(!session.paused, EPaused);
    assert!(type_name::with_defining_ids<C>() == session.coin, EWrongCoin);
    let s = allowance.settings();
    assert!(s.funder() == session.owner, EWrongAllowance);
    assert!(s.spender().contains(&session.agent), EWrongAllowance);
    assert!(s.name() == &session.allowance_name, EWrongAllowance);
    let money = allowance.app_balance_spend(allowance::spend_permit(permit), withdrawal, clock, ctx);
    let amount = money.value();
    assert!(amount > 0, EZero);
    assert!(amount <= session.max_spend, EOverSpendLimit);
    session.spends = session.spends + 1;
    session.total_spent = session.total_spent + amount;
    event::emit(Spent { session: object::id(session), owner: session.owner, agent: session.agent, app: type_name::with_defining_ids<A>(), amount });
    money
}

// === The owner's controls ===
// To end a session for good the owner revokes its allowance (`sui::allowance::revoke`), which needs no app.

public fun pause<A>(session: &mut Session<A>, ctx: &TxContext) {
    gate(&mut session.id);
    assert!(ctx.sender() == session.owner, ENotOwner);
    session.paused = true;
    event::emit(Changed { session: object::id(session), paused: true, max_spend: session.max_spend });
}

public fun resume<A>(session: &mut Session<A>, ctx: &TxContext) {
    gate(&mut session.id);
    assert!(ctx.sender() == session.owner, ENotOwner);
    session.paused = false;
    event::emit(Changed { session: object::id(session), paused: false, max_spend: session.max_spend });
}

public fun set_max_spend<A>(session: &mut Session<A>, max_spend: u64, ctx: &TxContext) {
    gate(&mut session.id);
    assert!(ctx.sender() == session.owner, ENotOwner);
    assert!(max_spend > 0, EZero);
    session.max_spend = max_spend;
    event::emit(Changed { session: object::id(session), paused: session.paused, max_spend });
}

// === For the app ===

/// Your module's own state for a session (a payee, a strategy, a position) hangs off its id as dynamic fields.
public fun uid<A>(session: &Session<A>): &UID { &session.id }
public fun uid_mut<A>(session: &mut Session<A>, _: Permit<A>): &mut UID { gate(&mut session.id); &mut session.id }

// === Views ===

public fun owner<A>(s: &Session<A>): address { s.owner }
public fun agent<A>(s: &Session<A>): address { s.agent }
public fun coin<A>(s: &Session<A>): TypeName { s.coin }
public fun max_spend<A>(s: &Session<A>): u64 { s.max_spend }
public fun expires_ms<A>(s: &Session<A>): u64 { s.expires_ms }
public fun paused<A>(s: &Session<A>): bool { s.paused }
public fun allowance_name<A>(s: &Session<A>): &String { &s.allowance_name }
public fun spends<A>(s: &Session<A>): u64 { s.spends }
public fun total_spent<A>(s: &Session<A>): u64 { s.total_spent }
public fun sessions_of(registry: &Registry, owner: address): vector<ID> {
    if (registry.by_owner.contains(owner)) *registry.by_owner.borrow(owner) else vector[]
}

#[test_only]
public fun init_for_testing(ctx: &mut TxContext) { init(ctx) }

/// Stands in for a later upgrade whose MIN_VERSION is `min`.
#[test_only]
public fun raise_floor_for_testing<A>(session: &mut Session<A>, min: u64) { raise(&mut session.id, min) }
#[test_only]
public fun raise_registry_floor_for_testing(registry: &mut Registry, min: u64) { raise(&mut registry.id, min) }
