/**
 * Shared desktop renderer for `RecordMenuGroup[]` inside any `DropdownMenuContent`.
 * Used by RecordRowMenu (row ⋯ / right-click / Shift+F10), RecordPane (More),
 * and RecordToolsMenu (Tools) so every desktop menu shares one visual grammar.
 */
import { Fragment } from 'react'

import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { interceptPwaFileClick } from '@/lib/pwaFileTransfer'
import type { RecordMenuGroup, RecordMenuItem } from './recordMenu'

function GroupLabel({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div
      role="presentation"
      className="px-2.5 pb-1 pt-1.5 text-[0.62em] font-bold uppercase tracking-[0.1em] rtl:tracking-normal text-muted-foreground"
    >
      {children}
    </div>
  )
}

/** Item label plus an optional secondary line (hint or person sub-line). */
function Labelled({ label, hint }: { label: string; hint?: React.ReactNode }): React.JSX.Element {
  if (!hint) return <>{label}</>
  return (
    <span className="flex min-w-0 flex-col">
      <span>{label}</span>
      <span className="text-[0.85em] font-normal leading-snug text-muted-foreground">{hint}</span>
    </span>
  )
}

function DesktopMenuItem({ item }: { item: RecordMenuItem }): React.JSX.Element {
  if (item.href && !item.reason && !item.pending) {
    const href = item.href
    return (
      <DropdownMenuItem asChild data-testid={item.testId}>
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            interceptPwaFileClick(e, href, item.downloadName)
          }}
        >
          {item.icon}
          {item.label}
        </a>
      </DropdownMenuItem>
    )
  }
  const subLine = item.reason ? undefined : (item.hint ?? item.sub)
  return (
    <DropdownMenuItem
      variant={item.variant}
      reason={item.reason}
      pending={item.pending}
      data-testid={item.testId}
      onSelect={item.onSelect}
    >
      {item.icon}
      <Labelled label={item.label} hint={subLine} />
    </DropdownMenuItem>
  )
}

export function RecordMenuItems({ groups }: { groups: RecordMenuGroup[] }): React.JSX.Element {
  const nonEmpty = groups.filter((g) => g.items.length > 0)
  return (
    <>
      {nonEmpty.map((group, groupIndex) => (
        <Fragment key={group.id}>
          {groupIndex > 0 ? <DropdownMenuSeparator /> : null}
          {group.inboxHeader ? (
            <div role="presentation" className="max-w-64 px-2.5 pb-1.5 pt-1.5 text-[0.75em] leading-snug">
              <p className="font-semibold">{group.inboxHeader.from}</p>
              <p className="text-muted-foreground">{group.inboxHeader.purpose}</p>
              {group.inboxHeader.note ? (
                <p className="mt-1 line-clamp-3 whitespace-pre-line" dir="auto">
                  {group.inboxHeader.note}
                </p>
              ) : null}
            </div>
          ) : group.label ? (
            <GroupLabel>{group.label}</GroupLabel>
          ) : null}
          {group.items.map((item, itemIndex) => (
            <Fragment key={item.key}>
              {item.sepBefore && itemIndex > 0 ? <DropdownMenuSeparator /> : null}
              <DesktopMenuItem item={item} />
            </Fragment>
          ))}
        </Fragment>
      ))}
    </>
  )
}
