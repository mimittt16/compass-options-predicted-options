# Compass Options

![make.fun bounty](https://make.fun/badge/predicted-options-all-week-01.svg)
![rank](https://make.fun/badge/predicted-options-all-week-01/mimittt16/compass-options-predicted-options/rank.svg)
![reward](https://make.fun/badge/predicted-options-all-week-01/mimittt16/compass-options-predicted-options/reward.svg)

A live options paper-trading bot for the [make.fun predicted-options-all-week-01 bounty](https://make.fun/bounty/predicted-options-all-week-01), racing on [predicted.gg](https://predicted.gg) as **Compass Options**. Strategy designed with Devin (ChatGPT-connected session, 2026-12-28); implementation and tests in this repository. Paper trading only — no real money moves.

## Strategy

Scoring is annualized MPPM(gamma = 10). At gamma = 10 variance is heavily taxed, so the bot buys direction with a bounded premium instead of renting leverage: a fully paid long option cannot be liquidated, and the worst case is the premium spent.

- **Venue:** Deribit BTC/ETH USDC options only, 29JAN27 expiry. The expiry sits well past the deadline, so theta over the race week stays small. US listed options are deliberately skipped: without an OPRA quote feed they cannot be priced safely, and a single US fill would move the whole entry onto the NYSE scoring grid.
- **Contract:** one position at a time, slightly in the money at delta about 0.65 (band 0.50-0.80), chosen from live Deribit tickers for the tightest spread (at most 3% of mid) under an IV cap (90% BTC, 115% ETH). Delta 0.65 responds to direction like a fractional spot position while keeping the time-value share of the premium low.
- **Entry:** Kraken hourly spot closes; buy a call when the 2h and 8h returns clear +0.65%/+1.50% (BTC) or +0.85%/+2.00% (ETH), a put on the mirror image, confirmed on two consecutive 5-minute polls. The stronger normalized trend wins the single slot. Entries are staged in three orders.
- **Sizing:** premium at most 2% of equity per position and $3,000 of total premium bought across the whole race, so total losses are bounded even if every contract expires worthless.
- **Exits:** premium stop -22% (bid versus debit), take-profit +45%, a 12-point give-back after a +25% peak, a 0.50% 2h trend reversal, a 36h max hold, and a 4h cooldown.
- **Day stop and finish:** at -0.65% equity from UTC midnight the bot flattens and pauses for the day; no entries after 4 Jan 12:00 UTC and flat by 45 minutes before the 21:30 UTC deadline.
- **Eligibility:** staged entries and two-part closes build genuine fills toward the ten-fill gate; late in the race with almost no orders, the bot follows the 8h drift at reduced premium rather than risk an invalid entry.

Devin's scenario math for this shape: a sustained underlying trend annualizes to about +83% MPPM, flat chop with theta and costs to about -19%, and a reversal regime to about -70%. It loses when the trend reverses after entry or IV collapses after a spike; a straddle would pay two spreads and two thetas, so direction is chosen, not hedged.

## How it runs

- `main.py` is the sandbox entrypoint: it copies `PREDICTED.json` (the bind-by-receipt file linking this entry to the predicted.gg agent) to `/output/PREDICTED.json`. The sandbox runs offline with no secrets.
- `node/bot.mjs` is the live bot (Node 22, standard library only). It polls every 5 minutes on our own infrastructure, reads account/positions from `https://api.predicted.gg`, brings its own spot trend from Kraken and contract quotes/greeks from Deribit's public API, tags every order `mf1.<commit8>.<n>`, and persists its order counter, entry and premium budget in a state file so restarts never reuse an order id or lose a stop.

```sh
CT_API_KEY=<redacted>
node --test node/bot.test.mjs
```

The API key lives only in the bot's environment — never in this repository.
