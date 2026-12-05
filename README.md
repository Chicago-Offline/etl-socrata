# etl-chicago-data

CloudTAK ETL for Chicago Data Portal (Socrata) incident feeds. Built on
[`@tak-ps/etl`](https://github.com/dfpc-coe/etl-base), same shape as the
`dfpc-coe/etl-*` tasks.

## Feeds

Pick one per layer with the `CHICAGO_FEED` environment field. Lag measured
2026-12-04 via `max(<cursor>)` on each resource.

| `CHICAGO_FEED` | Resource | Cursor | Observed lag | Default window |
|---|---|---|---|---|
| `311 Service Requests` | `v6vf-nfxy` | `created_date` | ~1.5 h | 24 h |
| `Traffic Crashes` | `85ca-t3if` | `crash_date` | same day | 24 h |
| `Shooting Victims` | `gumc-mgzr` | `date` | ~3 days | 168 h |
| `Crimes (weekly digest)` | `x2n5-8w5q` | `date_of_occurrence` | ~8 days, date-only | 336 h |

Run one layer per feed. The default window is sized to the feed's lag on purpose —
a 24 h window against the crimes resource returns zero rows and looks like a broken
ETL rather than a stale upstream.

## Stale time

Each feature's `stale` is `observed + window`, so a crash marker expires on its own
once it falls out of the window that produced it. No cleanup pass, no orphaned markers
when the ETL is disabled.

## Environment

| Field | Default | Notes |
|---|---|---|
| `CHICAGO_FEED` | `Traffic Crashes` | one of the four above |
| `WINDOW_HOURS` | per-feed | override the look-back |
| `MAX_FEATURES` | `2000` | hard cap per run |
| `SOCRATA_APP_TOKEN` | — | optional; raises the shared throttle limit |
| `DEBUG` | `false` | log row counts and the resolved window |

## Not included: arrests

The public Arrests resource (`dpt3-jri9`, 756k rows) has no geography at all — no
lat/lon, no `location`, not even `beat` or `district`. It cannot be mapped. Use the
`arrest` flag on the crimes feed instead. See `../../docs/FEEDS.md`.

## Catalog listing

To be installable by [infra-TAK](https://github.com/takwerx/infra-TAK)'s ETL Runner this
task has to live at the **root of its own repository** with its `Dockerfile` and
`capabilities.json`, then be added to `takwerx/infratak-etl-catalog` by issue, pinned to
a commit SHA, and pass security review. It is developed here first; split it out with
`git subtree` when we are ready to submit.
