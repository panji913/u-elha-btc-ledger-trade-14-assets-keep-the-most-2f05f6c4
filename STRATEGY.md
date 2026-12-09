# STRATEGY.md — BTC Ledger bot

## The game

The bot starts with 1.0 BTC of paper money and trades ETH, SOL and RAY
against BTC on 15-minute candles. Every filled trade pays a 0.3% fee, and
the score is `final BTC × (1 − worst drawdown)`. Two facts shape everything
below:

1. Holding BTC is the only position with zero drawdown by definition —
   equity is measured in BTC, so BTC itself never falls.
2. Every trade costs 0.6% round-trip in fees, so a trade must earn more
   than that just to break even, and every losing trade also deepens the
   worst drawdown the score multiplies by.

So the bot's job is not to trade a lot. It is to sit in BTC most of the
time, step into an asset only when the trend is unmistakable, and get out
early when the trend fails. In the local replay tests the bot made 0–12
trades over a 72-hour window and never traded at all on flat data.

## How it decides

One decision per candle line, in this order:

1. **Settle the fill first.** An order decided on one line fills at the
   next candle's open for the same asset, so when a line arrives the bot
   applies any pending order for that asset against this line's open,
   using the house's exact integer math (0.3% fee, floored quantities).
   An order whose asset skipped a candle never fills and is dropped.
   The bot tracks its BTC balance, each position's size, entry price and
   best close, and the spend of buys still waiting to fill, so it never
   orders more BTC than it actually has free.
2. **Update the trend.** Each asset keeps a fast (12-bar) and a slow
   (48-bar) exponential average of its close, quoted in BTC, plus a short
   history of the slow average. Nothing is traded before 48 bars of
   history exist for that asset.
3. **Exits before entries.** If the bot holds the asset it checks, in
   order: the equity guard (below), a broken trend (fast average under
   slow), a trailing stop (close 4% under the position's best close), and
   a hard stop (close 6% under the entry close). Any hit sells the whole
   position (`pct: 100`, which always closes it) and starts a 12-bar
   cooldown before that asset can be bought again.
4. **Entries need four confirmations at once:** the fast average clears
   the slow one by 0.5%, the close sits above the fast average, the slow
   average itself has risen at least 0.2% over the last 12 bars, and the
   bot is not in a guard or defensive state. The last two are the chop
   filter: in sideways markets the averages cross constantly while the
   slow one goes nowhere, and those crossings are exactly the trades that
   lose money to fees. Each entry buys 30% of total holdings (falling
   back to 20%, the harness minimum, when 30% does not fit the free BTC
   balance). No new trades open in the last 18 bars of the window, where
   a fill would be liquidated almost immediately for another fee.

## How it protects the score

- **Equity guard (3%).** If total holdings fall 3% below their peak
  since the last reset, the bot sells every position and stops buying
  until it is flat, then re-baselines the peak. One bad episode is
  capped; it does not block the rest of the window.
- **Defensive floor (5%).** The all-time peak is never reset. If equity
  ever falls 5% under it, the bot unwinds everything and stops trading
  for the rest of the run. This caps the worst drawdown the score can
  suffer at roughly 5% plus one bar of gap, however bad the market gets.
- **One position per asset, no pyramiding.** A second buy into an asset
  already held is never placed, so exposure stays bounded at three
  slices of 30%.

## Determinism and limits

The bot is a pure function of its input: no clock, no randomness, no
network, no files. The same candles always produce the same answers byte
for byte, which the harness requires (it runs each entry twice and the two
action logs must match). It writes nothing to stderr, answers every line
(including a malformed one, with a hold), and exits promptly on EOF.

## Local replay results

Tested against a local re-implementation of the house engine on six
synthetic 288-step windows (seeded, reproducible):

| window | trades | final BTC | worst DD | score |
| --- | --- | --- | --- | --- |
| steady uptrend | 9 | 1.1130 | 2.09% | 1.0898 |
| steady downtrend | 6 | 0.9761 | 2.39% | 0.9527 |
| sideways chop | 8 | 0.9485 | 5.41% | 0.8971 |
| crash then recovery | 12 | 1.1022 | 3.85% | 1.0598 |
| mixed (ETH up, RAY down) | 6 | 1.0310 | 2.25% | 1.0078 |
| flat | 0 | 1.0000 | 0.00% | 1.0000 |

The pattern is the intended one: the bot makes money when a real trend
exists, gives back little when there is none, and its worst case is the
chop window, where the defensive floor stops the bleeding near 5%.
