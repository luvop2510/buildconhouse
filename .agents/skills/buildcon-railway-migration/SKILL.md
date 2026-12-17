---
name: buildcon-railway-migration
description: Safely prepare, migrate, verify, cut over, resume, or roll back BuildCon House Railway production using discovered account identities and repository runbooks.
argument-hint: "[prepare|backup|migrate|verify|cutover|rollback|resume]"
---

# BuildCon Railway migration

Invoke with `$buildcon-railway-migration migrate` (or another phase above). Use connected Railway/Vercel tools and the current checkout. Read `manifest.json`, the nearest `AGENTS.md`, and `docs/deployment/current-backend.json`; those checked-in deployment records can be stale, so verify every live account, project, environment, service, domain, and deployment before acting. Never print or save secret values.

## Safety gates

- `prepare`: identify the user-authorized source and destination from Railway `whoami`, workspaces, projects, services, and environment descriptions. If identities are ambiguous or the source is inaccessible, stop production changes, save `.buildcon-railway-migration.checkpoint.json` with non-secret facts, and ask only for the missing access or destination. Do not infer authorization from a project name.
- Check Railway's current project-transfer documentation first. Prefer transfer when source and destination membership/plan requirements are met; transfer to another user requires adding that user to the source project. Otherwise migrate a separate service. Never point production traffic at an unverified project.
- `backup`: before writes or cutover, verify a recoverable source backup and restore path. MongoDB Atlas is external; retain its URI/database unless explicitly migrating it. If moving databases, use native `mongodump --archive --gzip` and verify a `mongorestore --dryRun`/isolated restore, indexes, counts, IDs, and financial totals before production restore. The app's `scripts/backup_db.py` omits Mongo `_id`; do not treat it as an ID-preserving full migration backup. R2 is external; preserve its account/bucket/key configuration and verify object inventory/checksums and representative private/public downloads. Do not copy external stores unnecessarily.
- Before destination deploy, transfer secrets directly through authorized platform controls; never write them to files, logs, Git, or chat. Confirm database/network allowlists, R2 access, CORS, JWT/MFA secrets, port/host, health check, PDF dependencies, volume mounts, and workers. Do not let old and new schedulers run duplicate jobs.
- Keep the source service available. Do not switch Vercel/domain until destination smoke tests pass, including a generated, uploaded, opened, and downloaded valid PDF. Compare source/destination IDs/counts, financial totals, and file integrity. After cutover, reconcile new writes before rollback; rollback must never discard them.

## Runbook

- `prepare`: check transfer eligibility; inspect only relevant Railway/Vercel settings, env variable *names*, backend Dockerfile/railway config, database settings, storage adapters, and release scripts. Establish a maintenance/write-freeze window only if the final sync needs it. Record each gate in the local checkpoint.
- `backup`: take/verify native database and R2 backups as applicable. Run the repo's read-only source/integrity checks. Record opaque backup references, timestamps, counts, and hashes only.
- `migrate`: transfer the existing Railway project if eligible; otherwise configure the destination service from the working production commit and existing Dockerfile/config. Keep external Atlas/R2 pointed at the authorized existing stores unless database migration was explicitly selected. Restore only after verified backup and destination isolation.
- `verify`: use `python scripts/predeploy_backend_gate.py` and `python scripts/predeploy_media_integrity.py` where supported; run targeted authenticated smoke tests for all four floors, writes, permissions, quotation/lead/visit/follow-up flows, private files, images, and PDF/Excel generation/download. Do not claim PDF success from status codes alone. Save concise evidence in the checkpoint.
- `cutover`: after all gates pass, update only the actual Vercel backend URL setting, redeploy only if required, verify `buildconhouse.in` and authenticated production workflows, then record cutover time and keep the old service for rollback.
- `rollback`: restore the old backend routing only after identifying and reconciling all post-cutover writes. Keep both services and backups until reconciliation and stability are confirmed.
- `resume`: read the local checkpoint, re-discover current platform identities/state, verify recorded evidence is still valid, and continue from the first incomplete gate. Never repeat a completed destructive/import step blindly.

## Checkpoint

Use a local, non-secret `.buildcon-railway-migration.checkpoint.json` at the workspace root. Update it after each gate with phase, opaque resource IDs, timestamps, status, evidence paths/hashes, blockers, and whether production was changed. Exclude credentials, customer data, raw environment values, and backup contents. Keep the file untracked.
