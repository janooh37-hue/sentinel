# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

GSSG staff use desktop browsers and phones to look up employees, file service forms, check duty and attendance, route correspondence, and approve work. A storekeeper receiving a delivery on a phone needs the camera and a way to correct a misread quantity. A reviewer at a desk needs the paper and its routing history together. Neither should see another team's records just because the layout has room for them.

## Product Purpose

GSSG Manager keeps an operational action connected to its evidence: who requested it, what document was produced, who reviewed it, and where the signed copy was filed. A saved draft, a generated reference, a submitted approval and a completed action are different states. Name the state the system can establish.

## Positioning

An employee file, an official paper and its correspondence are parts of the same workflow. Keep the generated reference and approval history available when staff move between them.

## Operating Context

The office runs a same-origin web application on the LAN. The Windows server uses Microsoft Word for DOCX-to-PDF conversion; a phone does not need Word to browse records or review a paper. Actions that require desktop Word should say so. The packaged Windows webview is another client, not the baseline for layout or input.

## Capabilities and Constraints

- **Employee and workforce records:** profiles, leave, attendance, rosters and monthly timesheets. A scheduled shift is not proof of attendance. Show only the employee or organizational scope the viewer can access.
- **Services and approvals:** staff generate official forms, route books for review and attach signed returns. The monthly inmate register requires distinct preparer, reviewer and approving manager. Only the final, post-month-end approval seals the reviewed rows. Changes before sealing require a fresh review; reopening requires a reason and preserves prior approval history.
- **Correspondence:** the Ledger separates routed books from email. Mailbox access is scoped. Compose prepares an Outlook draft or hands off to a mail client; it does not establish delivery. Sent-folder reconciliation confirms the send.
- **Holdings:** receiving and issuing stock, tracking uniforms and recording custody create operational records. Distinguish a posted transaction from its supporting attachment: an attachment retry must not post the transaction again.
- **Permissions:** hide features the user cannot access. If a permitted action is temporarily blocked, keep the reason visible. Apply the same distinction to desktop menus and phone sheets.

## Brand Commitments

Use the GSSG wordmark. Labels should match the form or record the operator is handling. Errors identify what needs correction; confirmations say what was saved or filed. Service-specific artwork helps staff recognize a form before reading its title; keep the title, and use the established glyph fallback when artwork is unavailable.

## Anti-references

- **Marketing dashboards:** no generic hero metrics, identical KPI-card walls, decorative gradient text or glass effects on routine forms. The dashboard greeting uses a navy gradient; the lock screen blurs sensitive work behind it. Those treatments serve specific surfaces.
- **Crowded enterprise chrome:** avoid SAP-style toolbars, stacked dialogs and dense tables without room for labels. A busy office workflow is not a reason to give every action equal prominence.
- **Legacy desktop forms:** preserve the official paper, not the Tkinter panel layout. Use accessible web controls that work with a keyboard or a phone.

## Evidence on Hand

Use the [route map](frontend/src/App.tsx), [official templates](backend/templates/) and [design guide](DESIGN.md) as references. A mockup is not evidence that a feature shipped.

## Product Principles

1. **Keep the paper authoritative.** Screen theme, font scale and UI language must not recolor or reshape a prescribed printed form. A bilingual workspace may produce an Arabic-only official document.
2. **Keep the next action close to its evidence.** Put the review controls beside the paper and route back to the operator's queue. Do not make a phone user return to a desktop for an action the phone supports.
3. **Keep sensitive details within scope.** A lock-screen count does not need employee names, mail subjects or record references. A personal draft is not a team-wide statistic.
4. **Restraint over decoration.** Use navy for structure and red sparingly. A recognizable service icon helps a user find a form; an ornamental accent that competes with the title does not.
5. **Bilingual as a peer.** Arabic users must be able to locate the same record, understand the same status and finish the same action as English users. Translating a label is not enough if it clips or the action moves out of reach.
6. **Approval means the exact reviewed rows.** A preparer or reviewer does not seal the monthly register. If source rows or corrections change before final approval, submit the changed report for review again.

## Accessibility & Inclusion

English and Arabic are peer operating languages. Verify both directions, both themes, keyboard and touch. Target WCAG AA contrast, label fields and icon-only controls, retain visible focus and respect reduced motion. Do not rely on color alone. Keep identifiers, dates and time ranges readable in Arabic with Western digits and directional isolation. See the [design guide](DESIGN.md) for implementation patterns.
