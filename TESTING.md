# Testing against an infra-TAK CloudTAK

Reference box: **steintak.com** — CloudTAK **14.5.2** at `map.steintak.com`, infra-TAK console
at `https://52.14.226.150:5001`.

Everything below was read from the code that runs on the box — infra-TAK `app.py` and
`modules/etlrunner/` (`main`, 2026-12-07), CloudTAK `v14.5.2`, and
`node_modules/@tak-ps/etl/dist/index.js` — not from docs.

## Why you cannot test from a laptop first

It looks like `@tak-ps/etl`'s `local()` wrapper should let you run `node dist/task.js` against
the box. Three things stop that until the ETL is installed on the box:

1. `PRESET`, `WINDOW_HOURS`, `DEBUG` and the rest are **not** read from the process
   environment. `env()` fetches `GET /api/layer/:id` and validates
   `layer.incoming.environment` — the form you fill in on the layer in CloudTAK. A `.env`
   only ever supplies `ETL_API`, `ETL_LAYER`, `ETL_TOKEN`.
2. `POST /api/layer/:id/cot` is `Auth.as_resource`: a **user** API token is rejected with
   *"Only a resource token can access this resource"*. The only token that works is the one
   CloudTAK mints for the layer itself, `etl.<jwt {access:'layer', id, internal:true}>`
   signed with the box's `SigningSecret`, and that token exists only once the layer does.
3. `fetchLayer()` throws `Remote layer is not of type: etl-socrata` unless the layer's
   `task` starts with `etl-socrata` — so it has to be a layer created from this ETL's card.

So the order is: install on the box → create a layer in CloudTAK → run. A laptop loop is
possible *after* that (last section).

## 0. Before touching the box

- The repo is public and the commit you want to test is pushed. The box fetches
  `https://github.com/Chicago-Offline/etl-socrata.git` by **SHA**, unauthenticated.
- The image builds. Same Dockerfile and base image as the box uses:

  ```sh
  docker build --platform linux/amd64 -t etl-local:etl-socrata-v1.0.0 .
  ```

  Verified 2026-12-07 at `aad9577`.
- `version` in `package.json` matches the catalog `version` you are about to write. The
  image tag and the CloudTAK task name are both `etl-socrata-v<version>`.

## 1. On the box — hand-off for whoever has shell access

Two files need editing. There is no UI or API for either (`allow_unreviewed` is only ever
read from settings; `_etl_catalog()` reads the bundled `catalog.json`, not `community.json`).
Both are re-read on the next request, so no console restart.

```sh
# Install dir of the console (usually /opt/infratak). CONFIG_DIR is $D/.config unless the
# unit sets Environment=CONFIG_DIR=...
D=$(systemctl cat takwerx-console | sed -n 's/^WorkingDirectory=//p'); echo "$D"
SHA=<40-hex commit of Chicago-Offline/etl-socrata to test>

sudo env SHA="$SHA" python3 - "$D" <<'PY'
import json, os, sys
d = sys.argv[1]; cfg = os.environ.get('CONFIG_DIR') or os.path.join(d, '.config'); sha = os.environ['SHA']

# 1. opt this box in to unreviewed catalog entries (installable() refuses them otherwise)
p = os.path.join(cfg, 'settings.json'); s = json.load(open(p))
s.setdefault('etl_runner', {})['allow_unreviewed'] = True
json.dump(s, open(p, 'w'), indent=2)

# 2. add the entry to the bundled catalog. Bundled wins over the fetched catalog only on a
#    serial tie, so lift the serial to the cached fetched one if that is higher.
p = os.path.join(d, 'modules/etlrunner/catalog.json'); c = json.load(open(p))
c['entries'] = [e for e in c['entries'] if e['prefix'] != 'etl-socrata'] + [{
  "prefix": "etl-socrata", "name": "Socrata Open Data", "version": "1.0.0",
  "source": "Chicago-Offline/etl-socrata", "ref": "main", "sha": sha,
  "repo_url": "https://github.com/Chicago-Offline/etl-socrata",
  "readme": f"https://raw.githubusercontent.com/Chicago-Offline/etl-socrata/{sha}/README.md",
  "logo": None, "author": "Chicago Offline", "community": True, "reviewed": None,
  "note": "Test install; not yet in the public catalog.",
  "description": "Generic ETL for any Socrata open-data portal, with presets for Chicago feeds.",
  "compute": {"memory": 512, "timeout": 120}, "has_capabilities": True,
  "flags": {"schedule": True, "webhook": False, "email": False, "outgoing": False, "installable": True}
}]
f = os.path.join(cfg, 'etl-catalog', 'catalog.json')
if os.path.exists(f): c['serial'] = max(c['serial'], json.load(open(f))['serial'])
json.dump(c, open(p, 'w'), indent=1)
print('ok', p, 'serial', c['serial'])
PY
```

Then in the console: **CloudTAK → ETL**. The ETL Runner must already be **on** (same page).
"Socrata Open Data" should now list as installable; press **Install** and watch the log.
What it does (`_etlcat_job` / `_etlcat_build` in `app.py`): `git fetch --depth 1 <sha>`,
`docker build --network cloudtak_etl` through the root broker, tag
`etl-local:etl-socrata-v1.0.0` with the `capabilities.json` label, then
`POST /api/integration {prefix: etl-socrata}` to CloudTAK. First build takes a few minutes.

Checks:

```sh
sudo docker images etl-local --format '{{.Tag}}'      # etl-socrata-v1.0.0
```

Caveats for the box owner:

- The bundled `catalog.json` is a tracked file in the infra-TAK checkout; a console **Update**
  may reset it. Re-apply after updates until the ETL is in the public catalog.
- A later *published* catalog with a higher serial will shadow the bundled file and the entry
  disappears from the list. Installed images and CloudTAK layers are unaffected.
- `allow_unreviewed: true` applies to every unreviewed entry, not just this one. Test box only.

## 2. In CloudTAK — create the layer and run it

Sign in to `https://map.steintak.com` as an admin.

1. **Connections → (pick one) → Layers → New Layer**. Choose the **Socrata Open Data** card,
   version `1.0.0`. Name it, e.g. `Chicago — Traffic Crashes`.
2. On the layer's **Incoming** config, fill in the environment form: `PRESET` (leave the
   default or pick one), `DEBUG = true`. Save. `capabilities.json` sets the default schedule to
   `rate(15 minutes)`.
3. Press **Run** on the layer (CloudTAK calls `POST
   /api/connection/:cid/layer/:lid/task/invoke`), then open its **Logs**. The shim serves
   `docker logs` of the run as if they were CloudWatch.

Expected log lines, from `task.ts`:

```
ok - GET http://api:5000/api/layer/<id>
ok - data.cityofchicago.org/85ca-t3if window=24h since=… rows=N
ok - submitting N features from data.cityofchicago.org/85ca-t3if
ok - posting N features
```

If `rows=0`, the next line explains whether the window is shorter than the dataset's lag or
upstream is just quiet. Features show on the map under the connection, each expiring at its
own `stale`.

API equivalents, with an admin user token, if the UI is in the way:

```
POST  /api/connection/:cid/layer                  {name, task: "etl-socrata-v1.0.0", memory: 512, timeout: 120}
POST  /api/connection/:cid/layer/:lid/incoming    {cron: "rate(15 minutes)"}
PATCH /api/connection/:cid/layer/:lid/incoming    {environment: {PRESET: "Chicago — Traffic Crashes", DEBUG: true}}
POST  /api/connection/:cid/layer/:lid/task/invoke
GET   /api/connection/:cid/layer/:lid/task/logs
```

Under the shim, creating the layer is a `CreateStack` it records without checking the image
exists, so a layer whose image never built fails at run time, not at creation.

## 3. Iterating

Push a new commit, then on the box change `sha` in the catalog entry and press **Update** in
the console. Same `version` re-tags `etl-local:etl-socrata-v1.0.0` in place (the build is
skipped only when the image's SHA label already matches). To be certain the layer picks up
the new build, bump `version` in `package.json` *and* the catalog entry, and select the new
version on the layer in CloudTAK.

## 4. Laptop loop, once the layer exists

Skips the image build. The layer token is in the shim's state file, so this needs the box
once:

```sh
sudo docker exec cloudtak-etl-shim-1 cat /data/stacks.json   # find your layer's fn.Env.ETL_TOKEN
```

`@tak-ps/etl` reads a **JSON** file at `dist/.env` (next to the built file), not
`KEY=VALUE`:

```json
{ "ETL_API": "https://map.steintak.com", "ETL_LAYER": "<numeric layer id>", "ETL_TOKEN": "etl.<jwt>" }
```

```sh
npm install && npm run build
node dist/task.js                # one fetch + submit against the real layer
node dist/task.js capabilities   # schema JSON (still needs all three vars)
```

`PRESET` etc. still come from the layer in CloudTAK; change them there. Setting `DEBUG` in
the shell additionally makes the library print every feature to stderr.

## Public listing

Separate from all of the above: open an issue on `takwerx/infratak-etl-catalog` with the
repo and tag, pass security review, and the entry is signed into `catalog.json` with the
offline Ed25519 key. From then on the box owner's hand edits are unnecessary.
