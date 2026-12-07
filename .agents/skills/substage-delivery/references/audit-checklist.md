# Substage Audit Checklist (Fixed 4 Tracks)

Use this fixed checklist for both Doc Check (Sections 1–2, max 2 passes) and Code Audit (Sections 1–4, max 2 passes). Do not invent new audit layers between rounds.

## Track 1: SQL, Migrations, ACL & 3VL
- Migration directory timestamp is strictly monotonic (`> current P07_HEAD` per `D130`).
- `fixlevelup_runtime` has column-level `GRANT` only (`has_table_privilege = false`), no unsafe `GRANT DELETE`.
- `CHECK` constraints and triggers are 3VL-safe (`IS DISTINCT FROM`, explicit `IS NOT NULL` guards, `CASE TG_TABLE_NAME` where shared).
- SQL queries executed via `withP05Read` / `lexGuardSql` contain zero `--` or `/* */` comments.
- Pins (`p07-profile-catalog.ts`, `legacy-readiness.ts`, migration DB tests) and `prisma/schema.prisma` match the DDL.

## Track 2: Authz, IDOR & 152-ФЗ
- Endpoints use the right guard for their scope (`PERMISSION_CONTRACT` for `SELF`/`GLOBAL`, `P05`/`P09` scope contracts for `CITY`/`GLOBAL`), returning `401` before body parsing and `404` for cross-city/foreign records.
- Actor prefixes are cleanly separated (`M/A`, `T`, `F`, `C`) and `RouteFamilyPolicy` uses leaf prefixes (no greedy `/api/v1/public` or `/api/v1/requests` prefixes) with `skipBodyParser` on binary uploads.
- Zero PII in logs, `Web Push` payloads, analytics, or unauthenticated responses; zero external foreign CDNs/fonts; Telegram remains `FROZEN / A-off` (`D115`).

## Track 3: Transactions, Concurrency & Idempotency
- External I/O (S3, HTTP provider calls) happens outside DB transactions.
- Lock acquisition follows a consistent DAG; concurrent mutations use `If-Match` (`412`/`428`) and idempotency keys (`replayed()`), never storing receipts on `4xx` precheck failures.
- No post-`COMMIT` `journal.abort()` on applied fences; single-use tokens/states finalize strictly after commit.

## Track 4: Composition (`R`/`T`), Error Mapping & Test Reality
- Release build (`R`) contains zero `T`-only modules or `src/channels/telegram`; `build-release.mjs` and composition tests pass.
- Domain errors are mapped via explicit controller/module exception filters (no unintended fallback to `500 INTERNAL_ERROR`).
- Every new/fixed invariant has an automated test that actually ran with `0 skipped`.
