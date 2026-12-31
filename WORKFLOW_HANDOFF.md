# Workflow handoff

- Canonical handoff: https://github.com/pyw31337/macmini-workflow-handoff
- Read the canonical repository `AGENTS.md` and latest `inventory/workflows.json` before changing automated jobs.
- Any change to `.github/workflows/`, collection cadence, deployment triggers, secrets names, or local scheduler replacements must update this file and the canonical handoff repository in the same change.
- Never commit secret values, `.env` files, tokens, cookies, or machine-specific paths.

The authoritative workflow files remain in this repository under `.github/workflows/`. GitHub-hosted Actions do not depend on the old Mac.

### Resilience and Self-Healing Enhancements
- `commit_and_push_changes.sh`: Auto-stashes uncommitted/untracked changes before attempting `git rebase origin/main` in push-retry loops, preventing `error: cannot rebase: You have unstaged changes` during concurrent bot pushes.
- `refresh_z3_cache.py`: When external government ITS servers (`its.go.kr`) experience transient timeouts or geoblocking from GitHub runners, existing valid cache is preserved and status is logged as `STALE_UPSTREAM_UNREACHABLE` rather than crashing the workflow.
- `browser-canary.yml` / `browser_canary.mjs`: Structural catalog regressions (`hard_failed > 0`, incl. duplicate identities, mapping errors, page JS errors, fewer than four panel slots) always fail the canary. A playback failure in a core region (`guri`, `namyangju`, `highway_gyeongbu` — 수도권·고속도로) fails the workflow only when the run has no external-outage evidence; when network/console evidence shows an external stream/proxy outage (HTTP 4xx/5xx, connection refused, startup-timeout/failover), it is recorded as a service-impact warning and the workflow passes (`scripts/browser_canary_gate.py`). Non-core regions (독도·제주·대전·진도) are always warnings. These failures are operational signals and never grounds to delete a camera.
- `update_cctv.yml`: Validation step safely rolls back to previous snapshot if validation encounters issues, preventing unhandled step exits.
- `scripts/guard_data_preservation.py`: When a provider omits records during a partial refresh, retain the prior camera as `manual_check`, identify it by source ID to avoid alias duplicates, and regenerate the core/extended views before publishing. A source timeout alone never deletes a camera.

The Mac mini playback-address launchd job runs `ops/refresh-playback-addresses.sh` from a disposable operations checkout every 30 minutes. The job records its PID in `refresh.lock/pid` and removes stale locks after an interrupted process so a crash cannot permanently suppress future refreshes. It only publishes `data/z3_cache.json` and `data/cache_status.json`; it does not alter the developer checkout.

### 2026-11-30 playback collector assignment
The Mac mini or configured operations host stays the primary local collector. The GitHub fallback at `:17` every third hour UTC skips the upstream request and commit when the published map is less than 45 minutes old and populated. Manual dispatch still forces a refresh. If the guard must be rolled back, revert the fallback workflow change while leaving the local owner's schedule in place.

### 2026-12-31 camera ledger (cross-service ledger link contract)
Deploy Pages regenerates `ledger/index.json`, `ledger/name-shards/cctv_camera/*.json` and `ledger/retired-ids.json` with `scripts/build_cctv_ledger.py` right after `scripts/split_cctv_data.py`, so the published ledger always matches the deployed camera catalogue. No trigger, schedule, secret or permission changed. Quality Gate runs `scripts/build_cctv_ledger.py --check` so a committed ledger that drifted from the camera data fails the PR. `retired-ids.json` carries forward ids that were in the previously committed ledger and disappeared, so it must stay committed.
