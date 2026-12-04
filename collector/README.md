# hyrts collector

A Cloudflare Worker with a D1 database that receives the statistics `hyrts`
records (one event per `run`, `collect` and `verify`) and serves a dashboard
per project and branch.

```
hyrts (laptop, CI) ──POST /v1/events (NDJSON, bearer token)──▶ Worker ──▶ D1 `hyrts`
browser ──Cloudflare Access──▶ GET /, /api/view ──▶ Worker (verifies the Access JWT again)
```

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /v1/events` | ingest token (`Authorization: Bearer`) | up to 500 NDJSON events, 1 MiB |
| `GET /healthz` | none | liveness |
| `GET /`, `/ui/*`, `/api/view` | Cloudflare Access, JWT verified in the Worker | dashboard |

Deployed at `https://hyrts.dangdt.com` (account of dangdt.com). Access
applications: **hyrts dashboard** (whole host, admin only) and **hyrts ingest**
(bypass for `/v1/events` and `/healthz`, where the Worker checks its own tokens).

## Levels

The dashboard drills down in three levels; filters (time range, CI/local) apply
to all of them and live in the URL, so every view is a link.

1. **All projects**: overall grade, totals, one row per project.
2. **Project**: same metrics, one row per branch (the default branch is tagged),
   the 100 latest runs.
3. **Branch**: the metrics and runs of one branch.

A project is the Go module path (or `HYRTS_PROJECT`); the repository URL and the
default branch are stored as well, so two modules of one repository stay apart.

## Metrics

Computed the same way by `hyrts stats` (internal/stats/summary.go) and the
dashboard (src/metrics.ts); a shared fixture in both test suites keeps them equal.

| Metric | Definition | Reads as |
| --- | --- | --- |
| Selected share | median over selective runs of `tests_selected / tests_total` | how much of the suite a change usually needs; lower is better |
| Fallback rate | runs that ran everything / runs; split by reason (`go.mod`/`go.sum`, Go version, build tags, vendor) | how often selection could not help, and why |
| Time saved | Σ over selective runs of `est_full_sec − est_selected_sec` (per-test durations from the last collect) | test time not spent; an estimate, since `go test` runs packages in parallel |
| Time spent | Σ `select_sec + test_sec + update_sec` of runs | what hyrts runs actually cost |
| Overhead | Σ (selection + re-collection) / time spent | the price of hyrts itself |
| Speedup | median wall time of a full `go test` (verify runs and fallbacks) / median wall time of a selective run | measured, not estimated; across projects: mean of project speedups weighted by runs |
| Early failures | selective runs whose tests failed | feedback obtained without the full suite |
| Missed | from `hyrts verify`: tests not selected whose outcome flipped against the database | safety; must stay 0 |

### Grades

Each dimension is graded; the overall grade is the worst one. Efficiency grades
need at least 5 runs in the window, otherwise they read "not enough data".

| Dimension | Good | Needs attention | Poor |
| --- | --- | --- | --- |
| Selected share | ≤ 25 % | ≤ 50 % | > 50 % |
| Fallback rate | ≤ 10 % | ≤ 30 % | > 30 % |
| Overhead | ≤ 25 % | ≤ 50 % | > 50 % |
| Speedup | ≥ 3× | ≥ 1.5× | < 1.5× |
| Safety | verified, 0 missed | never verified | (any miss: critical) |

## Use

On a laptop (zsh), with the token kept in the Keychain:

```sh
security add-generic-password -a "$USER" -s hyrts-metrics-token -w '<token>'
# ~/.zshrc
export HYRTS_METRICS_URL=https://hyrts.dangdt.com
export HYRTS_METRICS_TOKEN="$(security find-generic-password -a "$USER" -s hyrts-metrics-token -w 2>/dev/null)"
```

In CI, set `HYRTS_METRICS_URL` and a masked `HYRTS_METRICS_TOKEN` variable;
`hyrts run` pushes at the end of the job. `hyrts stats push` resends whatever
failed to go out. Running `hyrts verify` on release tags or nightly feeds the
safety and speedup metrics.

## Tokens

Only the SHA-256 of a token is stored. A token may report only the projects it
lists (`*`, an exact name, or `prefix*`).

```sh
scripts/token.sh create laptop '*'                                   # prints the token once
scripts/token.sh create shield-ci 'gitlab.com/platform-core-ops/shield*'
scripts/token.sh list
scripts/token.sh revoke laptop
```

## Develop and deploy

Node ≥ 22 (`.nvmrc`), pnpm.

```sh
pnpm install
pnpm run check                       # wrangler types --check, tsc, vitest (Workers runtime, local D1)
printf 'DASHBOARD_INSECURE_LOCAL=1\n' > .dev.vars
pnpm exec wrangler d1 migrations apply hyrts --local
scripts/token.sh create local '*' --local
pnpm run dev                         # http://localhost:8787
node scripts/seed-local.mjs http://localhost:8787 <token>   # 45 days of sample data
pnpm run deploy                      # check, remote migrations, wrangler deploy (needs `wrangler login`)
```

`DASHBOARD_INSECURE_LOCAL` skips Access for `wrangler dev` and tests only; it
lives in the git-ignored `.dev.vars` and is never set in production.

Schema changes: add `migrations/NNNN_*.sql`; never edit an applied one.
Event format changes: bump `stats.Schema` in Go and accept the new `v` here
before releasing the client.
