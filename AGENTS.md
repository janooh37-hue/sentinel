# GSSG Manager · Sentinel

FastAPI (Python 3.12) → SQLite and Word COM. React/Vite builds into the backend for same-origin serving.

## Work and release

- Follow `.agents/skills/dev-cycle/SKILL.md` for feature branches from fresh `origin/main`, preflight, preview and separate PR/merge approvals. `dev` is script-managed. For parallel writers or heavy checks use `.agents/skills/dtop-writers/SKILL.md` on dtop, not the laptop. For outstanding work run `bash scripts/unshipped.sh` across both desktop clones.
- Production is the GSSGIT main checkout. Deploy only on explicit request via `.agents/skills/deploy/SKILL.md` after merged-main CI. Before running services, schedulers, senders or connectors on a copied production database require `SERVER-MIGRATION.md`; stop if unavailable. Keep a single writer. For the isolated laptop preview read `docs/adr/0004-dev-channel-on-laptop-with-production-snapshot.md`.
- Remote Codex access: authenticated Remote Control relay or SSH/VPN only. Keep data, PII, generated static assets and accidental Word resaves out of commits.

## Navigate and verify

- Backend: `backend/app/main.py` → `api/v1/` → `services/` → `core/` and `db/repos/`. Use `venv/bin/` on Linux or `venv/Scripts/` on Windows. Run focused `python -m pytest` and format changed files only. CI mypy uses SQLAlchemy 2.1; production stays on 2.0.x (#360).
- Frontend: `pnpm -C frontend exec vitest run <test paths>`. For UI read `PRODUCT.md` and `DESIGN.md` when present. Use the light/dark GSSG wordmarks in `frontend/public/brand/`; the retired globe requires an explicit request.
- Route/schema changes: `sync-api-types` regenerates `backend/openapi.json` and `frontend/src/lib/api.types.ts` together. Capability or visibility changes: `permissions`. Database changes: `new-migration` and `backend/app/db/migrations/CLAUDE.md`.
- CI: `scripts/ci_scope.py` selects test jobs; update it and the shared pytest list in `.github/workflows/checks.yml` for new cross-stack dependencies. For contract failures inspect both static jobs. While the repository is private, the Linux jobs can run on dtop: `docs/ci-runner.md`.
- Routing and editor changes: use the workflow cases in `CODING_STANDARDS.md` before submission. Reviewers use that file for standards and the required `.codex/agents/` specialist prompts.
- Plans belong in `mockups/plan/`. For quality campaign work start at `mockups/plan/sentinel-quality-campaign.md` or issue #203. Author repo skills in `.agents/skills/`; after adding one or changing front matter run `python scripts/sync_claude_skills.py`. `.claude/skills/` contains generated pointers, not body copies.
