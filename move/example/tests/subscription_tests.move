#[test_only]
module sessions_example::subscription_tests;

use sui::allowance::{Self, Allowance};
use sui::balance::Balance;
use sui::clock::{Self, Clock};
use sui::coin;
use sui::test_scenario::{Self as ts, Scenario};
use sessions_example::subscription::{Self, Subscription};
use yosuku_sessions::session::{Self, Registry, Session};

public struct USD has drop, store {}
public struct EUR has drop, store {}

const OWNER: address = @0xA11CE;
const BILLER: address = @0xB0B;
const SHOP: address = @0x5409;
const STRANGER: address = @0xE7E;
const DAY: u64 = 86_400_000;
const START: u64 = 10 * 86_400_000;

fun begin(): (Scenario, Clock) {
    let mut sc = ts::begin(OWNER);
    session::init_for_testing(sc.ctx());
    sc.next_tx(OWNER);
    let mut clock = clock::create_for_testing(sc.ctx());
    clock.set_for_testing(START);
    // The owner's wallet: $100 in its address balance.
    coin::send_funds(coin::mint_for_testing<USD>(100_000_000, sc.ctx()), OWNER);
    (sc, clock)
}

/// The owner approves: up to $10 a charge, `weekly` a week, for `days`, to SHOP, billed by `biller`.
fun subscribe_as(sc: &mut Scenario, clock: &Clock, name: vector<u8>, biller: address, weekly: u256, days: u64, expiry: bool) {
    sc.next_tx(OWNER);
    let mut reg = sc.take_shared<Registry>();
    let proposal = allowance::propose_for_app<Balance<USD>, Subscription>(
        name.to_string(), biller, option::none(), option::none(),
        if (expiry) option::some(START + days * DAY) else option::none(),
        option::some(allowance::periodic_rate_limit(7 * DAY, weekly)),
        sc.ctx(),
    );
    subscription::open<USD>(&mut reg, proposal, 10_000_000, SHOP, clock, sc.ctx());
    ts::return_shared(reg);
}

fun subscribe(sc: &mut Scenario, clock: &Clock) { subscribe_as(sc, clock, b"shop plan", BILLER, 25_000_000, 30, true) }

fun newest<T: key>(sc: &Scenario): T {
    sc.take_shared_by_id<T>(ts::most_recent_id_shared<T>().destroy_some())
}

fun charge_by(sc: &mut Scenario, clock: &Clock, who: address, usd: u64) {
    sc.next_tx(who);
    let mut s = newest<Session<Subscription>>(sc);
    let mut a = newest<Allowance<Balance<USD>>>(sc);
    let w = allowance::new_withdrawal_for_testing(object::id(&a), ts::withdraw_balance_from_address<USD>(OWNER, usd));
    subscription::charge<USD>(&mut s, &mut a, w, clock, sc.ctx());
    ts::return_shared(a);
    ts::return_shared(s);
}

fun finish(sc: Scenario, clock: Clock) { clock.destroy_for_testing(); sc.end(); }

#[test]
fun the_biller_charges_inside_the_limit() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    charge_by(&mut sc, &clock, BILLER, 10_000_000);
    charge_by(&mut sc, &clock, BILLER, 4_000_000);
    sc.next_tx(OWNER);
    let s = newest<Session<Subscription>>(&sc);
    assert!(s.owner() == OWNER && s.agent() == BILLER);
    assert!(s.spends() == 2 && s.total_spent() == 14_000_000);
    assert!(s.max_spend() == 10_000_000 && s.expires_ms() == START + 30 * DAY && !s.paused());
    assert!(subscription::payee(&s) == SHOP);
    // The money is where the module promised: with the payee, out of the owner's wallet, none with the biller.
    assert!(ts::settled_balance<USD>(SHOP) == 14_000_000);
    assert!(ts::settled_balance<USD>(OWNER) == 86_000_000);
    assert!(ts::settled_balance<USD>(BILLER) == 0);
    let reg = sc.take_shared<Registry>();
    assert!(session::sessions_of(&reg, OWNER) == vector[object::id(&s)]);
    assert!(session::sessions_of(&reg, STRANGER) == vector[]);
    ts::return_shared(reg);
    ts::return_shared(s);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = 4, location = yosuku_sessions::session)]
fun one_charge_cannot_pass_the_per_spend_cap() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    charge_by(&mut sc, &clock, BILLER, 10_000_001);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = 2, location = yosuku_sessions::session)]
fun a_stranger_cannot_charge() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    charge_by(&mut sc, &clock, STRANGER, 1_000_000);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = 2, location = yosuku_sessions::session)]
fun the_owner_is_not_the_agent() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    charge_by(&mut sc, &clock, OWNER, 1_000_000);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = sui::allowance::EExceedsRateLimit)]
fun sui_holds_the_weekly_limit() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    charge_by(&mut sc, &clock, BILLER, 10_000_000);
    charge_by(&mut sc, &clock, BILLER, 10_000_000);
    charge_by(&mut sc, &clock, BILLER, 5_000_001);
    finish(sc, clock);
}

#[test]
fun the_limit_comes_back_next_week() {
    let (mut sc, mut clock) = begin();
    subscribe(&mut sc, &clock);
    charge_by(&mut sc, &clock, BILLER, 10_000_000);
    charge_by(&mut sc, &clock, BILLER, 10_000_000);
    charge_by(&mut sc, &clock, BILLER, 5_000_000);
    clock.increment_for_testing(7 * DAY);
    charge_by(&mut sc, &clock, BILLER, 10_000_000);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = sui::allowance::EExpired)]
fun sui_ends_it_at_the_expiry() {
    let (mut sc, mut clock) = begin();
    subscribe(&mut sc, &clock);
    clock.increment_for_testing(30 * DAY);
    charge_by(&mut sc, &clock, BILLER, 1_000_000);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = 3, location = yosuku_sessions::session)]
fun a_paused_session_cannot_spend() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    sc.next_tx(OWNER);
    let mut s = newest<Session<Subscription>>(&sc);
    session::pause(&mut s, sc.ctx());
    ts::return_shared(s);
    charge_by(&mut sc, &clock, BILLER, 1_000_000);
    finish(sc, clock);
}

#[test]
fun the_owner_resumes_and_changes_the_cap() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    sc.next_tx(OWNER);
    let mut s = newest<Session<Subscription>>(&sc);
    session::pause(&mut s, sc.ctx());
    session::resume(&mut s, sc.ctx());
    session::set_max_spend(&mut s, 2_000_000, sc.ctx());
    ts::return_shared(s);
    charge_by(&mut sc, &clock, BILLER, 2_000_000);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = 1, location = yosuku_sessions::session)]
fun only_the_owner_pauses() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    sc.next_tx(BILLER);
    let mut s = newest<Session<Subscription>>(&sc);
    session::pause(&mut s, sc.ctx());
    ts::return_shared(s);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = 1, location = yosuku_sessions::session)]
fun the_agent_cannot_raise_its_own_cap() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    sc.next_tx(BILLER);
    let mut s = newest<Session<Subscription>>(&sc);
    session::set_max_spend(&mut s, 99_000_000, sc.ctx());
    ts::return_shared(s);
    finish(sc, clock);
}

/// Two sessions for one owner and one biller. The first session cannot draw from the second one's allowance.
#[test, expected_failure(abort_code = 5, location = yosuku_sessions::session)]
fun a_session_spends_only_its_own_allowance() {
    let (mut sc, clock) = begin();
    subscribe_as(&mut sc, &clock, b"small plan", BILLER, 5_000_000, 30, true);
    sc.next_tx(OWNER);
    let first = ts::most_recent_id_shared<Session<Subscription>>().destroy_some();
    subscribe_as(&mut sc, &clock, b"big plan", BILLER, 90_000_000, 30, true);
    sc.next_tx(BILLER);
    let mut small = sc.take_shared_by_id<Session<Subscription>>(first);
    let mut big = newest<Allowance<Balance<USD>>>(&sc);
    let w = allowance::new_withdrawal_for_testing(object::id(&big), ts::withdraw_balance_from_address<USD>(OWNER, 9_000_000));
    subscription::charge<USD>(&mut small, &mut big, w, &clock, sc.ctx());
    ts::return_shared(big);
    ts::return_shared(small);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = 10, location = yosuku_sessions::session)]
fun one_name_one_session() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    subscribe(&mut sc, &clock);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = 6, location = yosuku_sessions::session)]
fun a_session_must_have_an_end_date() {
    let (mut sc, clock) = begin();
    subscribe_as(&mut sc, &clock, b"forever", BILLER, 25_000_000, 0, false);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = 8, location = yosuku_sessions::session)]
fun the_owner_cannot_be_their_own_agent() {
    let (mut sc, clock) = begin();
    subscribe_as(&mut sc, &clock, b"self", OWNER, 25_000_000, 30, true);
    finish(sc, clock);
}

/// A different coin through the same session is refused even with a matching allowance name.
#[test, expected_failure(abort_code = 11, location = yosuku_sessions::session)]
fun a_session_is_for_one_coin() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    sc.next_tx(OWNER);
    coin::send_funds(coin::mint_for_testing<EUR>(50_000_000, sc.ctx()), OWNER);
    let p = allowance::propose_for_app<Balance<EUR>, Subscription>(
        b"shop plan eur".to_string(), BILLER, option::none(), option::none(), option::some(START + 30 * DAY),
        option::some(allowance::periodic_rate_limit(7 * DAY, 25_000_000)), sc.ctx(),
    );
    let mut reg = sc.take_shared<Registry>();
    subscription::open<EUR>(&mut reg, p, 10_000_000, SHOP, &clock, sc.ctx());
    ts::return_shared(reg);
    sc.next_tx(BILLER);
    // The USD session (older), handed the EUR allowance.
    let eur_session = ts::most_recent_id_shared<Session<Subscription>>().destroy_some();
    let reg = sc.take_shared<Registry>();
    let ids = session::sessions_of(&reg, OWNER);
    ts::return_shared(reg);
    let usd_session = if (ids[0] == eur_session) ids[1] else ids[0];
    let mut s = sc.take_shared_by_id<Session<Subscription>>(usd_session);
    let mut a = newest<Allowance<Balance<EUR>>>(&sc);
    let w = allowance::new_withdrawal_for_testing(object::id(&a), ts::withdraw_balance_from_address<EUR>(OWNER, 1_000_000));
    subscription::charge<EUR>(&mut s, &mut a, w, &clock, sc.ctx());
    ts::return_shared(a);
    ts::return_shared(s);
    finish(sc, clock);
}

// === Versions ===

#[test]
fun a_session_starts_open_to_every_version() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    charge_by(&mut sc, &clock, BILLER, 1_000_000);
    sc.next_tx(STRANGER);
    let mut s = newest<Session<Subscription>>(&sc);
    let mut reg = sc.take_shared<Registry>();
    assert!(session::version() == 2 && s.floor() == 1 && session::registry_floor(&reg) == 1);
    // Anyone may apply this version's floor; it changes nothing until an upgrade raises it.
    session::migrate(&mut s);
    session::migrate_registry(&mut reg);
    assert!(s.floor() == 1 && session::registry_floor(&reg) == 1);
    ts::return_shared(reg);
    ts::return_shared(s);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = 12, location = yosuku_sessions::session)]
fun a_retired_version_cannot_spend() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    // A later upgrade retires this version (floor 3) and touches the session.
    sc.next_tx(STRANGER);
    let mut s = newest<Session<Subscription>>(&sc);
    session::raise_floor_for_testing(&mut s, 3);
    assert!(s.floor() == 3);
    ts::return_shared(s);
    charge_by(&mut sc, &clock, BILLER, 1_000_000);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = 12, location = yosuku_sessions::session)]
fun a_retired_version_cannot_open() {
    let (mut sc, clock) = begin();
    sc.next_tx(STRANGER);
    let mut reg = sc.take_shared<Registry>();
    session::raise_registry_floor_for_testing(&mut reg, 3);
    ts::return_shared(reg);
    subscribe(&mut sc, &clock);
    finish(sc, clock);
}

#[test, expected_failure(abort_code = 12, location = yosuku_sessions::session)]
fun a_retired_version_cannot_pause() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    sc.next_tx(OWNER);
    let mut s = newest<Session<Subscription>>(&sc);
    session::raise_floor_for_testing(&mut s, 3);
    session::pause(&mut s, sc.ctx());
    ts::return_shared(s);
    finish(sc, clock);
}

#[test]
fun the_floor_never_falls() {
    let (mut sc, clock) = begin();
    subscribe(&mut sc, &clock);
    sc.next_tx(STRANGER);
    let mut s = newest<Session<Subscription>>(&sc);
    session::raise_floor_for_testing(&mut s, 2);
    session::migrate(&mut s);   // this version's floor is 1: lower, so nothing changes
    assert!(s.floor() == 2);
    ts::return_shared(s);
    charge_by(&mut sc, &clock, BILLER, 1_000_000);   // floor 2 still lets version 2 spend
    finish(sc, clock);
}
