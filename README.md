# meridian-steady-1223

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/bjh33396fan-hash/meridian-steady-1223/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/bjh33396fan-hash/meridian-steady-1223/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

**4 symbols · 0–75% adaptive gross · 5 NYSE sessions · 20–35 fills target · cash-ballasted**

Meridian Steady Equities is a live US equities bot for the predicted.gg
week race (`predicted-stocks-week-01`, five NYSE sessions from 2026-12-23
to 2026-12-30). Entries are ranked by annualized MPPM at gamma=10, which
punishes daily variance roughly 4.5x harder than it rewards mean return,
and only MPPM above the cash par floor can take a prize. This bot is
built to bank five small positive days rather than chase one big move.

## How it trades

- **Universe**: SPY (40% of gross, 30% equity cap), QQQ (32%, 25% cap),
  AAPL and MSFT (14% each, 12% cap), confirmed tradable and shortable via
  the venue instruments endpoint before any order. No high-volatility
  single names, no earnings lottery tickets.
- **Trend-sized gross**: the index decides exposure — 75% on a strong
  up day (above prior close, 5-day above 20-day, intraday trend intact),
  55% on a plain up day, 13% when weak, 5% soft-down, and a capped 10%
  short basket only on a clear down day with shorting confirmed.
  The first 20 minutes after the open are skipped.
- **Profit ratchet, loss budget**: cumulative +0.4% trims gross to 35%,
  +0.8% trims to 20% to lock the par floor; a -0.35% day halves size and
  cumulative -0.6% caps gross at 10%. No doubling down to win it back.
- **Low turnover**: core positions are held across sessions and only
  rebalanced outside a wide band; whole-week traded notional is budgeted
  at 2.0x starting equity. The first order is a $1,800 SPY probe whose
  fill measures the venue fee rate, and the rebalance band widens when
  fees are real.
- **Calendar**: exposure is cut to at most 15% before the early close on
  Dec 24 ahead of the four-day Christmas gap, and the book is flattened
  into the final close on Dec 30 so the deadline snapshot is pure cash.
- **Execution hygiene**: every order is clipped to at most $2,000 and
  shrunk on a venue volume-cap answer, tagged `mf1.<commit8>.<n>` with a
  persisted idempotent counter, and isolated per symbol so one failure
  never stops the basket. Quotes come from an external feed; a failed
  quote means no new risk that poll, never a blind order.

## Run it

```sh
# bind once (writes PREDICTED.json)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=... node bind.mjs
# trade live (commit8 = first 8 hex of the submitted commit)
CT_API_KEY=... RACE_COMMIT8=... BOT_STATE_PATH=./bot-state.json node bot.mjs
```

The sandbox entrypoint `main.ts` only copies `PREDICTED.json` to
`/output/PREDICTED.json`; it runs offline with no secrets. The bot runs
on the entrant's own machine against `https://api.predicted.gg`, with
state persisted outside the repository so a restart resumes the order
counter instead of double-trading.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
