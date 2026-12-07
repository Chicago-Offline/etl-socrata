# Testing against an infra-TAK CloudTAK

Reference box: **steintak.com** — CloudTAK **14.5.2** at `map.steintak.com`, infra-TAK console
at `https://52.14.226.150:5001`.

Two stages. Do stage 1 first; it needs nothing installed on the box.

## Stage 1 — run the task from your laptop, post into a real layer

`@tak-ps/etl`'s `local()` wrapper runs the task directly. Verified commands (from
`node_modules/@tak-ps/etl/dist/index.js`):

| Command | What it does |
|---|---|
| `node dist/task.js` or `... control` | one full fetch + submit cycle |
| `node dist/task.js capabilities` | prints the input/output schema JSON |
| `node dist/task.js control:webhooks` | serves on :5002 (unused by this task) |
| `node dist/task.js control:email` | email invocation (unused by this task) |

**All of them need `ETL_API` *and* `ETL_LAYER` set**, including `capabilities` — verified
2026-12-06 by running it: the constructor throws `No ETL API URL Provided`, then
`No ETL Layer Provided`, both before any command dispatch. There is no offline smoke
test, not even for schema output — you need a real layer id in hand first.

The library reads a `.env` **next to the built file**, i.e. `dist/.env`:

```
ETL_API=https://map.steintak.com
ETL_TOKEN=<CloudTAK API token>
ETL_LAYER=<numeric layer id>
PRESET=Chicago — Traffic Crashes
DEBUG=true
```

Then:

```sh
npm install
npm run build
node dist/task.js
```

With `DEBUG=true` it logs the resolved window, the row count from Socrata, and the
feature count before submit, so a quiet upstream is distinguishable from a broken query.
Features land in the layer you pointed at and expire on their own `stale`.

The layer has to exist in CloudTAK before this works — `submit()` posts to an existing
layer id. **Unverified:** whether CloudTAK 14.5.2 will let you create a layer with no ETL
image installed yet. If it will not, do stage 2 first.

To exercise the generic path rather than a preset, set `PRESET=Custom…` plus
`SOCRATA_DOMAIN`, `SOCRATA_RESOURCE` and `CURSOR_COLUMN`.

## Stage 2 — install it on the box's ETL Runner

Mechanics confirmed from `takwerx/infra-TAK` `modules/etlrunner/__init__.py`:

1. **The ETL must be at the root of its own GitHub repository.** Catalog `source` is
   validated against `^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$` — an
   `owner/repo` pair with no path component. That is why this lives in its own repo
   rather than a subdirectory of `chi-data-atak`.
2. Add an entry to the box's **bundled** `modules/etlrunner/community.json`. The bundled
   catalog wins a serial tie against the fetched one specifically so it can carry local
   edits that are not published yet — that is the supported way to test an unlisted ETL.
   Pin `source`, `ref` and `sha`, and give it a unique `prefix` (CloudTAK keys
   integrations by prefix).
3. `flags` must include `schedule` or `webhook`, otherwise `installable()` returns
   *"This ETL has no way to run on the local runner"*. This one is schedule-driven.
4. A new entry is `reviewed: false`, and `installable()` refuses it unless the box opts
   in to unreviewed entries. Turn that opt-in on for the test box only.
5. The Runner builds the image locally and tags it `etl-local:<prefix>-v<semver>`;
   `docker images etl-local --format '{{.Tag}}'` shows what is installed.

Public listing is a separate step: open an issue on `takwerx/infratak-etl-catalog` with
the repo and tag, pass security review, and the entry gets signed into `catalog.json`
with the offline Ed25519 key.
