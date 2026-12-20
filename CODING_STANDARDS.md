# Sentinel review standards

Cite the affected consumer and a reproducible consequence. Skip rules already enforced by tooling. A missing test alone does not prove a defect.

## Workflow checks

- **Access:** Users without a capability never see its action, including read-only or disabled copies. Verify the API and every list, detail and document surface, not just navigation. Disabled state is for an unavailable action the user owns.
- **Record routing:** Run `backend/tests/test_ld_record_route.py` before submission. Trace version changes through permits, return, approval, ordinary forwarding and new official sends. Recall must revoke dependent reviewed and direct deliveries without revoking independent recipients. Check mixed legacy receipts in both orders against list, facets, bulk actions and filing rules. Preserve other users' state.
- **Editors:** Exercise the actual owner. Fail autosave, switch away and return, then retry with the original revision. A 503 background refresh preserves text and queued files through recovery; distinguish a cold load. Access loss (401/403, permanent 404) and sign-out hide and evict protected state. Resolve a pending request after account or record changes and check for leaks. Only an acknowledged open clears unread counts. Use `DirectComposer.test.tsx` and `PostDesk.test.tsx` in `frontend/src/pages/ledger/{chat,post}/` as examples, not substitutes for the changed consumer.
- **React lifecycle:** Trace each hook to its owner and the parent's actual JSX. Cite an identity change that keeps that owner mounted before reporting stale local state. A changed key remounts it; a key below the owner does not. Check shared caches separately.
- **Review evidence:** Generated contracts and lockfiles are deliberately excluded from full patches. Check the exact head and the affected schema, property or importer. An omitted excerpt is not proof of absence. For a refuted finding, identify what changed in the relevant code or evidence before raising it again. Never suppress a demonstrated regression because a previous review dismissed it.

## Required specialist reviews

Use the relevant `.codex/agents/<name>.toml` instructions with the diff against the actual base. Outside Codex pass `developer_instructions` and the diff to a read-only reviewer.

- UI strings, layouts, documents and notifications: `i18n-rtl-reviewer`. Check Arabic and English together, `frontend/src/locales/{en,ar}.json`, logical CSS, translated statuses, and both desktop inline and phone modal actions (`RecordExpansion` and `TabRecords`). Verify the actual consumer, not only a helper.
- SMS, WhatsApp, push and notification copy: also `notification-template-reviewer`. Check `backend/app/services/notify_format.py` and `sms_templates.py`. In-app SSE and external channels have distinct delivery gates.
- Migrations and schema changes: `alembic-migration-reviewer`. Preserve the single linear Alembic head and a real SQLite-safe inverse.
- DOCX changes: verify tokens and signature images through `core/signature_render.py`, not accidental Word saves. PDF conversion uses `core/pdf_chain.py` and interactive Admin Word COM, not LocalSystem. A substitute renderer does not prove Word layout.
