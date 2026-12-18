// Sui mainnet. The session contract (prediction_agent) is upgradeable by its publisher and has not had an
// independent audit; see the README's "What you are trusting".
export const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';

/** The session contract. Types and events keep the original id (SESSION_TYPE_PACKAGE). Calls use the versions the
 *  live apps use and the gas station sponsors: version 2 for everything, version 3 for the bet itself (it added
 *  place_bet_with_builder). A transaction calls one version only; no flow here mixes them. */
export const SESSION_PACKAGE = '0xe5ed765e2fb77341fc58149c715cc49439c398e853f57637c7ab7f4aaaaf1fe4';
export const SESSION_BET_PACKAGE = '0x9af0fa2411adee5847f39e73465dc88defaa9cd2f39fb6b7b03cc3c82d66162c';
export const SESSION_TYPE_PACKAGE = '0xf2ef30fcf908952540c0efb5575e4c12b34df7f144e875b9f0eb56577cf8800b';
export const SESSION_REGISTRY = '0x68e5783a5edc4085f664c54cbad3617cd0c00e1f2674513693ac28cc6232d263';
/** The app every session allowance is bound to. Only the contract can spend an allowance bound to it. */
export const SESSION_APP = `${SESSION_TYPE_PACKAGE}::prediction_agent::PredictionAgent`;

// DeepBook Predict, the venue the sessions trade on. When DeepBook upgrades, the first two change.
export const VENUE_ORDERS = '0x5fffcc1e52ebd237e304250783b3ce03a20ffa909002fcc147ad50ec054bcd15';
export const VENUE_PREDICT = '0x28d67af320c2d0a31463518780be98e65e734e280492054286ef9075aef6aebb';
export const BTC_MARKET_TYPE = '0x89aea622e7bb3bdd598bde87dde40ee31c9eed4971b9546e23ec83de3c48bbba::expiry_market::ExpiryMarket';
export const ACCOUNT_REGISTRY = '0x8c52c6f5b2374e33f4a726d9c32337b1aee3a71410d41c18faa91d938d66e4bc';
export const DESK = '0x87b0a87262aacf58eaff567eed2fb7cb0f9cbc1f5ce33ef79216cd26d13a1b5b';
export const CONFIG = '0x5fa6efbe7691809565a660adde23f0c184ca1d19cefafa4e1c88d655fe279580';
export const ORACLES = '0x5d62c0d9be43efa769a708ade53fbe5bea98c15c865b64ca7c498c87b045a698';
export const PYTH = '0x4c5d2b4c8238f04b7687c3a8df915b69c50d5f4d291fc49aea44bdb6b52e1a20';
export const BS_VALUES = '0xe83f843b15ae63045b2cea445fb8ea7ad85c5fc2a05f66db122a511e1f2c67bc';
export const BS_SVI = '0xfdd447be39d847747caf18ecf3355031bb33979c472581f1a5481375d3748bfb';
/** Yosuku's builder code. A bet pays its code up to 1% of the payout, out of the bet's own budget. */
export const HOUSE_BUILDER = '0xd61b49f8ea4f47cb97fdaa2b99079b079135e0de068e0b92caa8633423083ec0';
export const HOUSE_BUILDER_FEE = 5_000_000n;          // 0.5% of the payout
export const MAX_BUILDER_FEE = 10_000_000n;           // the contract's cap: 1%

export const SITE = 'https://yosuku.xyz';
export const GAS_URL = 'https://yosuku-gas-mainnet.yosuku.workers.dev';
export const GRPC_URL = 'https://fullnode.mainnet.sui.io:443';
export const GRAPHQL_URL = 'https://graphql.mainnet.sui.io/graphql';

export const WEEK_MS = 604_800_000;
export const MAX_DAYS = 30;                            // the contract's MAX_DURATION
export const MIN_PER_BET_USD = 1.3;                    // the venue's smallest bet with its fees
/** A bet is signed with a floor: it fills at 80% of the quoted payout or better, or it is refunded. */
export const PAYOUT_FLOOR_PCT = 80n;
export const BET_GAS = 50_000_000n;
export const SWEEP_GAS = 20_000_000n;
