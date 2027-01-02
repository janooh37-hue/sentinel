## 7. Ledger Books workspace

> Part of [DESIGN.md](../../DESIGN.md); its conventions apply here. Source paths are
> relative to `frontend/src/` unless noted.

**Sources:** [Books Ledger page](../../frontend/src/pages/ledger/LedgerPage.tsx), [the desk](../../frontend/src/pages/ledger/post/PostDesk.tsx), [sent Record](../../frontend/src/pages/ledger/post/SentRecord.tsx), [Record dossier](../../frontend/src/pages/ledger/records/RecordDossier.tsx), [purpose mark](../../frontend/src/components/books/PurposeMark.tsx).

- Ledger (المراسلات) is one menu entry with two tabs: Books Ledger (`/ledger`, `books.ledger`) and Email (`/ledger/email`, `ledger.view`). A person with only one of them sees no tabs (`useLedgerTabs`). Earlier `/ledger?tab=email`, `?mail=` and `?action=` links redirect to Email with their state; a person with only Email who opens `/ledger` lands there too.
- **One desk.** A Record sent from its quick menu, a reviewed Record send and a written
  message are all correspondence in the same boxes (Inbox, Requires my review, Sent, Drafts,
  Completed, Archived, Shared work). There is no separate queue for Records or for sends that
  predate the desk. A direct Record send has no department, so it stays with the reader's
  primary one. Former `?scope=` and `?workspace=records` links redirect to the matching box.
- **Create new** (`CreateMenu`) is the desk's only create button: a 44px navy pill on
  the rail tokens, with a list of New message, New book and New report. It lists only what the
  person may create; with one kind, the button is that action. Phones show the short label.
- **Status is shared.** Opened, done and archived are the same in the Ledger and in Records.
  Work addressed to a whole department is the exception: its handler completes it.
- **Row.** Person and date; subject; then purpose mark and reference. A Record send shows the
  Record's own reference. Its sender also sees opened and done counts (`Eye`, `CheckCheck`).
- **Rail order.** Inbox, Direct Messages, Requires my review, Sent and Drafts come first, then a
  line, then Completed, Archived and Shared work. Folders and filing rules wait at the foot under
  **Folders and more** (`RailFolders`), closed until the person opens it and remembered per account
  on that device. Following a folder link or dragging a row opens it; an unread rule notice shows
  on the closed row. The department switch stays in sight for a
  person with more than one department, because the boxes show one at a time.
- **Record folders** (personal and team) sit under the department folders and list
  Records in the same column. Opening one shows the correspondence that sent it, or a dossier
  when it was never sent.
- **Purpose mark** (`PurposeMark`): bare lucide glyph (`h-4 w-4`, stroke 1.8) +
  label, no background, no border, no radius. It sits on the row's third line,
  before the reference, so it never competes with the confidentiality chip, which keeps its existing pill
  (`ConfidentialityChip`, uppercase, tinted background; General renders nothing).
  The glyph shape and label carry the meaning; the tone only helps scanning.
  No new tokens.

  | Purpose     | Glyph                | Glyph tone              | Label weight    | RTL                |
  | ----------- | -------------------- | ----------------------- | --------------- | ------------------ |
  | `info`      | `Eye`                | `text-muted-foreground` | `font-medium`   | unchanged          |
  | `action`    | `ClipboardCheck`     | `text-primary`          | `font-semibold` | unchanged          |
  | `reply`     | `MessageSquareReply` | `text-warning`          | `font-medium`   | `rtl:-scale-x-100` |
  | `circulate` | `Megaphone`          | `text-success`          | `font-medium`   | `rtl:-scale-x-100` |

  Glyphs avoid `Flag` (Email follow-up) and the chip icons (`Lock`, `UserRound`,
  `Send`).
- **Reading a Record send.** The paper is shown in place with the reused `RecordPaperViewer`
  once the recipient's opening is recorded. Forward opens the same Send dialog as Records.
  Reply answers the message; Reply with a book creates an official reply.
- Dates are `DD/MM/YYYY` with Western digits (`formatDmy`, `dir="ltr"` mono) in
  both languages, per §1.7.

**Actions after opening a record.** The row context menu, preview pane's More menu, full record's Tools menu and phone More sheet use [one action list](../../frontend/src/pages/books/recordMenu.tsx). Omit actions without permission. Keep state-blocked actions with the reason; keep Delete last under Administration. A Word-only action on a phone explains that it needs a PC.
