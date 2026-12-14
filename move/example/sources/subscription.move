/// An example app on yosuku_sessions: subscriptions.
///
/// The owner approves a merchant's billing key to charge up to an amount per period, until a date. The key can do
/// one thing: `charge`, which pays the payee the owner named when they approved. It cannot send the money
/// anywhere else. The owner pauses with `session::pause` or ends it by revoking the allowance.
///
/// This is the whole integration: an app type, `open` and `charge`.
module sessions_example::subscription;

use std::internal;
use sui::allowance::{Allowance, AllowanceProposal, AllowanceWithdrawal};
use sui::balance::Balance;
use sui::clock::Clock;
use sui::coin;
use sui::dynamic_field as df;
use yosuku_sessions::session::{Self, Registry, Session};

/// The app type the allowances are bound to. Only this module can make its permit.
public struct Subscription has drop {}

public struct Payee has copy, drop, store {}

/// Owner-signed. `proposal` comes from `sui::allowance::propose_for_app<Balance<C>, Subscription>` in the same
/// transaction, naming the billing key as spender.
public fun open<C>(
    registry: &mut Registry,
    proposal: AllowanceProposal<Balance<C>>,
    max_charge: u64,
    payee: address,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    let mut s = session::open<C, Subscription>(registry, proposal, max_charge, internal::permit<Subscription>(), clock, ctx);
    df::add(session::uid_mut(&mut s, internal::permit<Subscription>()), Payee {}, payee);
    session::share(s);
}

/// Billing-key-signed. Every limit is checked by `session::spend` and by Sui; the money goes to the payee only.
public fun charge<C>(
    s: &mut Session<Subscription>,
    allowance: &mut Allowance<Balance<C>>,
    withdrawal: AllowanceWithdrawal<Balance<C>>,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    let money = session::spend(s, allowance, withdrawal, internal::permit<Subscription>(), clock, ctx);
    let payee: address = *df::borrow(session::uid(s), Payee {});
    coin::send_funds(coin::from_balance(money, ctx), payee);
}

public fun payee(s: &Session<Subscription>): address { *df::borrow(session::uid(s), Payee {}) }
