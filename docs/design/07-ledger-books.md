## 7. Ledger Books workspace

> Part of [DESIGN.md](../../DESIGN.md); its conventions apply here. Source paths are
> relative to `frontend/src/` unless noted.

**Sources:** [Books Ledger page](../../frontend/src/pages/ledger/LedgerPage.tsx), [Books routing desk](../../frontend/src/pages/ledger/BooksRoutingDesk.tsx), [purpose mark](../../frontend/src/components/books/PurposeMark.tsx).

- Ledger (المراسلات) is one menu entry with two tabs: Books Ledger (`/ledger`, `books.ledger`) and Email (`/ledger/email`, `ledger.view`). A person with only one of them sees no tabs (`useLedgerTabs`). Earlier `/ledger?tab=email`, `?mail=` and `?action=` links redirect to Email with their state; a person with only Email who opens `/ledger` lands there too.
- Incoming / Done / Outgoing / Archived are personal routing scopes. Done means
  the caller marked their received book done; Archived takes precedence over
  Incoming and Done. Incoming shows the unread count as plain mono text.
- **List.** One full-width list, no placeholder pane. Scope tabs and the search
  field share one bar. From `lg` up, a sticky `aria-hidden` header and every row
  share one grid template (`RECEIVED_GRID`):
  `9.5rem` purpose, `10.5rem` reference, `1fr` subject, `minmax(7rem,12rem)`
  sender, `6.5rem` confidentiality, `6rem` status, `6rem` sent date (end
  aligned). Outgoing (`OUTGOING_GRID`) drops purpose and status and shows the
  creator and created date. Below `lg` the same row stacks in three lines:
  purpose, reference and date; subject; sender, confidentiality and status.
  Rows are `<button>`s: `px-4 py-3 lg:px-6`, `hover:bg-surface-tinted`, inset
  focus ring. Unread subjects are `font-semibold`. A paper count (`FileText` +
  mono number + sr-only plural) follows the subject only when there is more
  than one paper.
- **Status** is text plus shape, never colour alone: New = `h-2 w-2` primary dot +
  `font-semibold`; Read = muted text; Done = `CheckCheck` + `text-success`;
  Archived = `Archive` icon.
- **Purpose mark** (`PurposeMark`): bare lucide glyph (`h-4 w-4`, stroke 1.8) +
  label, no background, no border, no radius. It sits in a fixed column so it
  never competes with the confidentiality chip, which keeps its existing pill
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
- **Book view.** Clicking a row pushes `?book=` (`useUrlOverlay('book', ['view'])`)
  and replaces the list and the Ledger tabs with a full-page view; the list stays
  mounted but hidden. Toolbar Back and browser Back both pop to the list, which
  keeps scope, search and scroll and returns focus to the opened row
  (`aria-current`, `bg-primary-soft`), or to the scope tab when that row left
  the scope.
  1. One toolbar, `bg-surface-raised border-b px-3 py-2 lg:px-4`, `flex-wrap`:
     Back to books (ghost), hairline divider, inbox actions (Mark as done is the
     only `default` button), Send / Forward, reply actions; then at the inline
     end Expand / Collapse (desktop) and Open in Records (ghost link,
     `BookText`). On mobile the toolbar is sticky and wraps.
  2. Title band `px-4 py-4 lg:px-6`: purpose mark, mono reference, confidentiality
     chip, then the subject as `h2 text-xl font-semibold` (`max-w-[75ch]`,
     wrapped in `<bdi>` so it aligns to the page start).
  3. Body: the reused `RecordPaperViewer` (`mode="pane"`, `compact`,
     `initialFit="width"`, capped at actual size) beside a Details aside
     (`w-80 xl:w-96`, `border-s`, own scroll) holding the sender note, a
     two-column `dl` (From, Sent, Opened, Done, Papers; outgoing books show
     Created by, Created, Papers), recipients and thread. Mobile stacks the aside below a `65dvh`
     (min `24rem`) document area and scrolls as a page.
- Expand toggles `view=reader` with replace (not a history step) and hides the
  Details aside so the document takes the full width.
- List queries keep a 30-second fresh cache. Opening patches read state in that
  cache rather than refetching the list, without clearing pending mutation
  invalidation. Queue actions remove the completed row locally and open the next
  book in place (replace), or return to the list when the scope is empty.
- Dates are `DD/MM/YYYY` with Western digits (`formatDmy`, `dir="ltr"` mono) in
  both languages, per §1.7.

**Actions after opening a record.** The row context menu, preview pane's More menu, full record's Tools menu and phone More sheet use [one action list](../../frontend/src/pages/books/recordMenu.tsx). Omit actions without permission. Keep state-blocked actions with the reason; keep Delete last under Administration. A Word-only action on a phone explains that it needs a PC.
