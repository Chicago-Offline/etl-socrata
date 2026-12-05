# etl-socrata

CloudTAK ETL for **Socrata** (Tyler Data & Insights) open-data portals. Built on
[`@tak-ps/etl`](https://github.com/dfpc-coe/etl-base), same shape as the
`dfpc-coe/etl-*` tasks.

Thousands of US agencies publish on Socrata, and they all expose the same contract:

```
https://<domain>/resource/<four-by-four>.json?$where=...&$order=...&$limit=...
```

So this is one connector, not one per city. Set `PRESET` to `Custom…` and give it a
domain, a resource id and a timestamp column, and it will map any point dataset on any
Socrata portal.

## Why this isn't just a GeoJSON fetch

`dfpc-coe/etl-geojson` already exists. Two things break a naive fetch against Socrata:

**1. Geometry is not uniform.** Socrata datasets publish coordinates as flat
`latitude`/`longitude` columns, as a `location` object with its own lat/lon strings, or
as a GeoJSON Point in `the_geom`, `point` or `geocoded_column` — and the choice is per
dataset, often per *publisher within the same portal*. `resolveGeom()` tries all four and
rejects out-of-range and null-island coordinates, so an operator never has to name the
column.

**2. Publication lag varies wildly and fails silently.** A 24-hour look-back against a
dataset published on an 8-day lag returns zero rows and looks exactly like a broken ETL.
When a run comes back empty, this task probes `max(<cursor>)` and logs the dataset's
actual newest record plus whether `WINDOW_HOURS` is the problem:

```
ok - 0 rows in a 24h window. Newest row upstream is 2026-11-26T00:00:00 (~204.6h old).
     That is older than the window: raise WINDOW_HOURS above 205 or this layer will
     always be empty.
```

## Presets

Lag measured 2026-12-04 via `max(<cursor>)` on each resource.

| `PRESET` | Resource | Cursor | Observed lag | Default window |
|---|---|---|---|---|
| `Chicago — 311 Service Requests` | `v6vf-nfxy` | `created_date` | ~1.5 h | 24 h |
| `Chicago — Traffic Crashes` | `85ca-t3if` | `crash_date` | same day | 24 h |
| `Chicago — Shooting Victims` | `gumc-mgzr` | `date` | ~3 days | 168 h |
| `Chicago — Crimes (weekly digest)` | `x2n5-8w5q` | `date_of_occurrence` | ~8 days, date-only | 336 h |

One layer per feed. The default windows are sized to measured lag on purpose.

## Environment

| Field | Applies to | Default | Notes |
|---|---|---|---|
| `PRESET` | all | `Chicago — Traffic Crashes` | a preset above, or `Custom…` |
| `SOCRATA_DOMAIN` | Custom… | — | portal host, eg `data.cityofnewyork.us` |
| `SOCRATA_RESOURCE` | Custom… | — | four-by-four id, eg `85ca-t3if` |
| `CURSOR_COLUMN` | Custom… | — | timestamp column for the look-back |
| `TITLE_COLUMN` | Custom… | — | column used for the marker callsign |
| `REMARKS_COLUMNS` | Custom… | — | comma-separated columns listed in remarks |
| `ID_COLUMN` | Custom… | — | stable upstream key, so re-fetched rows update in place |
| `COT_TYPE` | Custom… | `b-m-p-s-p-i` | CoT type for emitted markers |
| `LABEL` | Custom… | resource id | short callsign prefix |
| `WINDOW_HOURS` | all | per preset / 24 | override the look-back |
| `MAX_FEATURES` | all | `2000` | hard cap per run |
| `SOCRATA_APP_TOKEN` | all | — | optional; raises the shared throttle limit |
| `DEBUG` | all | `false` | log the resolved window and row counts |

## Stale time

Each feature's `stale` is `observed + window`, so a marker expires on its own once it
falls out of the window that produced it. No cleanup pass, and no orphaned markers if
the layer is disabled.

## Finding a resource id

Any Socrata dataset page URL ends in its id: `.../Traffic-Crashes/85ca-t3if`. To check a
dataset's freshness before you wire it up:

```sh
curl -s 'https://data.cityofchicago.org/resource/85ca-t3if.json?$select=max(crash_date)'
```

Portals also expose a catalog at `https://<domain>/api/views.json`.

## Datasets that won't work

Not everything with rows is mappable. Chicago's public Arrests extract (`dpt3-jri9`,
756k rows) carries **no geography at all** — no lat/lon, no `location`, not even `beat`
or `district`. Probe for a geometry column before assuming a dataset is a layer.

## Catalog listing

To be installable by [infra-TAK](https://github.com/takwerx/infra-TAK)'s ETL Runner this
task lives at the **root of its own repository** with its `Dockerfile` and
`capabilities.json`. Public listing goes through an issue on
`takwerx/infratak-etl-catalog`, pinned to a commit SHA, with security review. See
[`TESTING.md`](./TESTING.md) for running it against a box before that.

## Related

Dataset selection, polygon overlays and the static-POI packager live in
[`Chicago-Offline/chi-data-atak`](https://github.com/Chicago-Offline/chi-data-atak).
