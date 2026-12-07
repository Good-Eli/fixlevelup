---
name: substage-delivery
description: >-
  Bounded, code-first workflow for FixLevelUp substage documentation,
  implementation, and verification. Use whenever the user invokes this skill
  or asks to specify, implement, or audit a FixLevelUp substage by ID
  (e.g. P09A-01, P08A-02, P07-VK-ACTIVE, P10, P11A, P12, P13).
---

# FixLevelUp Substage Delivery

Deliver one substage cleanly without falling into multi-round documentation or audit loops.

## Mode Selection

When the user supplies a substage ID (e.g. `P09A-01`, `P08A`, `P10`):

1. Read [docs/INDEX.md](../../../docs/INDEX.md) and locate the substage plan/spec/contract.
2. Inspect `git status -s` to check the current baseline and ensure you do not mix unrelated uncommitted changes into your scope.
3. Choose the execution path automatically:
   - **Docs-first path (only if `SPEC`/`CONTRACT` for the substage do not exist yet):** Run Phase 1 → Phase 2 (hard-capped). Stop after Phase 2 if the user only asked for docs; otherwise continue straight to Phase 3.
   - **Code-first path (if `SPEC`/`CONTRACT` already exist, or the user asks to implement):** Skip doc re-audits and run Phase 3 → Phase 4.

---

## Phase 1: Lean Specification (Skip if docs already exist)

Write only what an implementer cannot derive from the codebase:

- Business rules, state transitions, invariants, and `R`/`T` composition boundary.
- Data model changes (tables, constraints, monotonic migration stamp `> P07_HEAD` per `D130`).
- External HTTP/DTO contracts, RBAC scopes, and `152-ФЗ` / PII rules.
- Concrete acceptance test scenarios.

**Hard bans in docs:**

- **NO `#L123` line numbers** pointing to mutable code files (cite file paths + symbol names only).
- **NO pre-written TypeScript implementations or full PL/pgSQL trigger bodies** inside Markdown specs.
- **NO duplicating status/metrics** across summary docs (follow `docs/INDEX.md` §3 SSOT rules).

---

## Phase 2: Bounded Doc Check (Hard Cap: Max 2 Passes)

If docs were created or materially changed in Phase 1:

- **Pass 1 (Contract & Feasibility):** Check against [audit-checklist.md](./references/audit-checklist.md) Sections 1–2 (DB/ACL/3VL feasibility, RBAC/152-ФЗ, `R`/`T` isolation, alignment with `DECISIONS.md`).
- **Pass 2 (Confirmation, ONLY if Pass 1 found `BLOCKER` or `HIGH`):** Fix those findings and re-check *only* the changed invariants.

**Stop rule:** Once `0 BLOCKER` and `0 HIGH` remain, **STOP auditing docs**. Fix trivial `MEDIUM`/`LOW` inline; never start Round 3+ for line-number drift, formatting, or wording nits.

---

## Phase 3: Thin-Slice Implementation & Automated Verification

1. Implement the substage in `T` (or `R` only when explicitly gated). Keep edits strictly inside the substage scope.
2. If you add migrations or tests, update the existing central registries/pins directly rather than inventing parallel lists.
3. **Run automated gates BEFORE any code audit** (let compilers and databases catch syntax/type/SQL/import bugs first):
   - Typecheck (`tsc`) and linter (`eslint --max-warnings 0`) for touched packages.
   - Relevant Vitest suites (`0 skipped`), including real PostgreSQL DB tests for migrations/ACL/triggers if DDL changed.
   - Release boundary check (`build-release.mjs` / `p05-release-composition.test.ts` or equivalent).
4. Fix every automated failure until all checks are green.

---

## Phase 4: Bounded Code Audit (Hard Cap: Max 2 Passes)

Run a single structured review using [audit-checklist.md](./references/audit-checklist.md) across the 4 fixed tracks (can be delegated to subagents for large diffs, passing minimal context):

1. **SQL / Migration / ACL / 3VL**
2. **Authz / IDOR / 152-ФЗ / Security**
3. **Transactions / Concurrency / Idempotency**
4. **Composition (`R`/`T`) / Error Mapping / Real Test Evidence**

**Severity triage & stop rule:**

- **`BLOCKER` / `HIGH`:** Fix the code + add a regression test, re-run automated gates, then run **1 targeted confirmation pass** (Pass 2) on the fixed tracks.
- **`MEDIUM`:** Fix inline and verify with tests; do not trigger a separate audit round unless it touches security/data-loss.
- **`LOW` / `NIT`:** Fix inline if trivial or skip — **never** trigger a new audit round for `LOW`/`NIT`.

---

## Phase 5: Handoff & Commit Discipline

- Follow `AGENTS.md` and `docs/COMMIT-PROTOCOL.md`: never commit without explicit owner acceptance; never report unrun checks as passed; clearly state exact test commands run, counts (`passed`, `0 skipped`), and any uncommitted sibling files in the working tree.
- If updating status docs was requested, include the mandatory «Прогресс по этапам» ASCII block per `AGENTS.md`.
