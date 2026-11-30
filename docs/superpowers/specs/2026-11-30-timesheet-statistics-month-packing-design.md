# Time Sheet Client Statistics Month Packing

**Status:** Accepted 2026-11-30; supersedes the [2026-08-23 statistics compensation spec](2026-08-23-timesheet-client-statistics-compensation-design.md).

## Scope

The office’s September STATISTICS paper groups the whole month’s leave below the contracted-post line. Main’s per-day compensation and Drivers’ per-employee filler did not match that layout. Both sheets now derive live Client Statistics by packing actual monthly totals independently. Real attendance (`codes`) is unchanged.

## The line and row order

The line is the existing `post_count` boundary from `timesheet_periods`: block 1 is rows 1 through `post_count`; block 2 is every row below. Row numbering starts at 1 on each sheet, but both sheets use the same monthly `post_count`.

Printed order is unchanged: designation `rank_order`, then the numeric part of the employee ID. The lowest pay grades are the lowest-ranked designations in **Settings → Designation order**.

## Monthly packing rule

1. Count `AL`, `SL ` (the wire value has a trailing space), `AB`, and `TR` from real attendance over **all rows of the sheet**, above and below the line.
2. In block 1, write `P` for every in-month day except the fixed cells: `NG`, `-` (off roster), and `X` (red block, not billed). Those cells and `None` (blank past month end) stay as-is in both blocks.
3. In block 2, visit rows in printed order and days from day 1 to the last day of the month within each row. Skip fixed cells without using up any leave totals. Across row boundaries, write all `AL`, then all `SL `, then all `AB`, then all `TR`. Write `P` in every remaining free cell. The block-2 employees’ own non-fixed attendance codes are overwritten in statistics, not in attendance.

Without overflow, the monthly total of each of the four packed codes is conserved per sheet. Per-day totals are not conserved, and the packed codes do not identify the employees who took leave.

## Overflow

If the four totals exceed the number of free block-2 cells, fill every free cell in packing order and raise a blocking month-level issue:

| Field | Value |
| --- | --- |
| `kind` | `stat_overflow` |
| `employee_id` | `""` (no employee is named) |
| `count` | Number of leave days that did not fit |
| `detail` | `N leave days do not fit below the line. Lower the post count.` (`N` is `count`) |

`TimesheetIssue.count` is `int | null` and is `null` for all other issue kinds. Overflow blocks export and close like other blocking issues.

## Worked example

Six rows in a 30-day month, with the line after row 3 and no fixed cells in block 2. The full sheet has `AL` × 40, `SL ` × 10, `AB` × 5, and `TR` × 7. Block 2 has 3 × 30 = 90 free cells: 62 are used for leave and the remaining 28 become `P`.

| Printed row | Statistics, in day order |
| --- | --- |
| 4 | `AL` × 30 |
| 5 | `AL` × 10, `SL ` × 10, `AB` × 5, `TR` × 5 |
| 6 | `TR` × 2, `P` × 28 |

## Drivers, API, and sealed months

Drivers uses the same packing rule as Main. Migration 0126 drops the obsolete `timesheet_stat_fillers` table. `TimesheetPeriodPatch` no longer accepts `fillers`; the period PATCH body contains only `post_count`. `TimesheetRow` no longer exposes `stat_filler`, and `TimesheetFillerUpdate` is removed.

The backend derives live `stat_codes` for the grid and XLSX. Sealed months keep their frozen `stat_codes`; the new derivation does not rewrite them.

## Open question

Should Drivers have a separate post count? The current rule retains one `post_count` per month for both sheets. If Drivers has fewer rows than `post_count`, it has no block 2 and any driver leave overflows.
