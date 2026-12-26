# Track record

How accurate is [The Differential](https://the-differential.netlify.app)'s expected points model? Every gameweek, in the 24 hours before the deadline, its predictions for every player are saved here, next to FPL's own estimate. After the gameweek they're compared with the points players actually scored.

Each file's history on GitHub shows it was saved before the deadline. This page is updated automatically.

## So far

No gameweeks have been scored yet. The first results appear once a tracked gameweek has finished.

| Gameweek | Players counted | Model: average miss | FPL: average miss | Closer | Model's top 20: average points vs all counted | Captain pick |
|---|---|---|---|---|---|---|
| GW17 | saved 2026-12-26 01:16 UTC | waiting for results | | | | |

## How it's scored

- **Players counted:** anyone either forecast expected to score at least 2 points, decided before kick-off. This leaves out the hundreds of squad players who never play, which would make both forecasts look better than they are.
- **Average miss:** the average gap between predicted and actual points. Lower is better.
- **Top 20:** the 20 players the model rated highest, and the average points they actually scored, next to the average for everyone counted.
- **One gameweek proves little.** FPL points are noisy, so judge the model over many weeks.

The raw data for each week is in the `gwNN.json` files in this folder.
