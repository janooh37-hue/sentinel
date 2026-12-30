/**
 * Shared pieces of the printed statements (activity and attendance): the
 * letterhead, the identity table, the provenance and contact footer, the
 * signature boxes, and the sheet that repeats head and foot on every page.
 *
 * The sheet is one table: the masthead (letterhead, red rule, one document
 * line) in `thead`, provenance + contact in `tfoot`, and the body as one
 * table row per block, the page-1 identity first. Chrome repeats a table's
 * header and footer groups on every printed page, but only when the page
 * breaks BETWEEN rows, and only while head + foot stay under roughly a third
 * of the page (landscape A4 is 210 mm tall). The masthead is therefore the
 * only logo on the sheet and is sized to stay under 32 mm (foot under 22 mm)
 * whatever the name length: the document line never wraps, it ellipsizes.
 * Section tables repeat their own column header where they continue.
 */

import type { TFunction } from 'i18next'
import type { ReactNode } from 'react'

import type { EmployeeRead } from '@/lib/api'
import { unitLabel } from '@/lib/dutyUnits'
import type { Stationery } from '@/lib/stationery'

import { formatStatementDate } from '../statementModel'
import { usePaperT } from './paperBlocks'
import type { Orientation, PaperLanguage } from './printSettings'
import { scriptLang } from './paperText'

export interface PaperIssue {
  /** `G3190/1/12/7` once the server issued it; null in the preview. */
  reference: string | null
  /** ISO date of the paper (site date). */
  date: string
  /** "27 Oct 2026, 11:20", site time, Western digits. */
  printedAt: string
  /** "Mariam Al Kaabi, HR Officer": who printed it, in the paper's language. */
  byline: string | null
}

export interface PaperFrame {
  lang: PaperLanguage
  orient: Orientation
  employee: EmployeeRead
  /** The company letterhead the statement prints on. */
  stationery: Stationery
  issue: PaperIssue
  title: string
  period: string
  /** Link back to the screen this paper came from. */
  sourceUrl: string
  lineTotal: string
}

export function Mono({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <bdi dir="ltr" className="st-mono">
      {children}
    </bdi>
  )
}

/** Free text in a `bdi`, tagged with its own script so the paper sets it in the right family. */
export function Txt({ children }: { children: string | null | undefined }): React.JSX.Element {
  return <bdi lang={scriptLang(children)}>{children || '-'}</bdi>
}

/**
 * The one masthead, repeated on every page: letterhead (company logo at the
 * inline start, office block at the inline end, baselines aligned), the red
 * rule, and one line under the rule naming the document.
 */
function Masthead({ frame, t }: { frame: PaperFrame; t: TFunction }): React.JSX.Element {
  const e = frame.employee
  const paper = frame.stationery
  return (
    <div className="st-head" data-testid="statement-head">
      <div className="st-lh">
        <img {...paper.logo} alt={paper.name} data-stationery={paper.id} />
        <dl className="st-office">
          <div>
            <dt>{t('statementPrint.paper.department')}</dt>
            <dd>{t('statementPrint.paper.hrDepartment')}</dd>
          </div>
          <div>
            <dt>{t('statementPrint.paper.date')}</dt>
            <dd>{formatStatementDate(frame.issue.date, frame.lang)}</dd>
          </div>
          <div>
            <dt>{t('statementPrint.paper.ref')}</dt>
            <dd data-testid="statement-reference">
              {frame.issue.reference ? (
                <Mono>{frame.issue.reference}</Mono>
              ) : (
                <span className="st-pending">{t('statementPrint.paper.refPending')}</span>
              )}
            </dd>
          </div>
        </dl>
      </div>
      <div className="st-rule" aria-hidden="true">
        <i />
        <i />
      </div>
      <div className="st-docline">
        <h1>{frame.title}</h1>
        <bdi className="st-who">{frame.lang === 'ar' ? (e.name_ar ?? e.name_en) : e.name_en}</bdi>
        <Mono>{e.id}</Mono>
        <span className="st-period">{frame.period}</span>
      </div>
    </div>
  )
}

/** Page 1 only: who the statement is about, beyond what the head already says. */
function Identity({ frame, t }: { frame: PaperFrame; t: TFunction }): React.JSX.Element {
  const e = frame.employee
  const job = frame.lang === 'ar' ? (e.position_ar ?? e.position) : (e.position ?? e.position_ar)
  const placement = [unitLabel(e.duty_unit, t), e.duty_post].filter(Boolean).join(' / ')
  // The paper's own language first, the other script beside it.
  const names = [
    <bdi key="en" lang="en" dir="ltr">
      {e.name_en}
    </bdi>,
    ...(e.name_ar
      ? [
          <bdi key="ar" lang="ar" dir="rtl">
            {e.name_ar}
          </bdi>,
        ]
      : []),
  ]
  if (frame.lang === 'ar') names.reverse()
  const rows: [string, ReactNode][] = [
    [
      t('statementPrint.paper.name'),
      names.map((name, i) => (
        <span key={i}>
          {i > 0 && ' | '}
          {name}
        </span>
      )),
    ],
    [t('statementPrint.paper.jobTitle'), <Txt key="j">{job}</Txt>],
    [t('statementPrint.paper.departmentField'), <Txt key="d">{e.department}</Txt>],
    [t('statementPrint.paper.unitPost'), <Txt key="u">{placement}</Txt>],
    [t('statementPrint.paper.joined'), e.doj ? formatStatementDate(e.doj, frame.lang) : '-'],
  ]
  return (
    <dl className="st-identity" data-testid="statement-identity">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  )
}

function Foot({ frame, t }: { frame: PaperFrame; t: TFunction }): React.JSX.Element {
  const paper = frame.stationery
  return (
    <>
      {/* The line total floats beside the first line only, so the source line and its URL get the full width. */}
      <div className="st-prov">
        <b data-testid="statement-line-total">{frame.lineTotal}</b>
        {t('statementPrint.paper.printed', { at: frame.issue.printedAt })}
        {frame.issue.byline && ` · ${t('statementPrint.paper.printedBy', { name: frame.issue.byline })}`}
        <br />
        {t('statementPrint.paper.source', { id: frame.employee.id })}{' '}
        {/* The separator travels with the URL (no-break space, unbreakable mono): a wrapped URL starts its line with "·". */}
        ·&nbsp;<Mono>{frame.sourceUrl}</Mono>
      </div>
      <div className="st-contact">
        <span>
          <img src="/brand/icon-location.png" alt="" />
          {t('statementPrint.paper.location')}
        </span>
        <span>
          <img src="/brand/icon-email.png" alt="" />
          <Mono>{paper.email}</Mono> · <Mono>{paper.website}</Mono>
        </span>
        {paper.phone && (
          <span>
            <img src="/brand/icon-phone.png" alt="" />
            {t('statementPrint.paper.phone')} <Mono>{paper.phone}</Mono> · {t('statementPrint.paper.fax')}{' '}
            <Mono>{paper.fax}</Mono>
          </span>
        )}
      </div>
    </>
  )
}

export function StatementSheet({
  frame,
  blocks,
  attendanceHead,
}: {
  frame: PaperFrame
  /** The biometric calendar includes its identity in the repeating masthead. */
  attendanceHead?: ReactNode
  /** Body blocks; each becomes one unbreakable table row. */
  blocks: ReactNode[]
}): React.JSX.Element {
  const t = usePaperT(frame.lang)
  return (
    <div className="print-statement" data-orient={frame.orient}>
      <table
        className={attendanceHead ? 'statement-sheet biometric' : 'statement-sheet'}
        data-orient={frame.orient}
        lang={frame.lang}
        dir={frame.lang === 'ar' ? 'rtl' : 'ltr'}
      >
        <thead>
          <tr>
            <td>
              {attendanceHead ?? <Masthead frame={frame} t={t} />}
            </td>
          </tr>
        </thead>
        <tfoot>
          <tr>
            <td>
              <Foot frame={frame} t={t} />
            </td>
          </tr>
        </tfoot>
        <tbody>
          {!attendanceHead && (
            <tr className="st-row">
              <td>
                <Identity frame={frame} t={t} />
              </td>
            </tr>
          )}
          {blocks.map((block, index) => (
            <tr className="st-row" key={index}>
              <td>{block}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** A single quiet line ("Not included: ..."). Nothing when empty. */
export function NoteLine({
  label,
  items,
  testId,
  t,
}: {
  label: string
  items: string[]
  testId: string
  t: TFunction
}): React.JSX.Element | null {
  if (items.length === 0) return null
  return (
    <p className="st-note" data-testid={testId}>
      <b>{label}:</b> {items.join(t('statementPrint.paper.listJoin'))}.
    </p>
  )
}

/** "Not included: ..." Printed only when something is left out. */
export function ScopeLine({ t, items }: { t: TFunction; items: string[] }): React.JSX.Element | null {
  return <NoteLine label={t('statementPrint.paper.notIncluded')} items={items} testId="statement-scope" t={t} />
}

/**
 * Signature boxes laid out like a letter: role on top, writing space, the
 * line, then the name and "Signature and date" under it. One box never
 * splits across pages.
 */
export function SignatureBlocks({
  t,
  boxes,
}: {
  t: TFunction
  boxes: { role: string; name: string | null }[]
}): React.JSX.Element {
  return (
    <div className="st-sign" data-testid="statement-signatures" data-count={boxes.length}>
      {boxes.map((box) => (
        <div className="b" key={box.role} data-testid="statement-signature">
          <div className="role">{box.role}</div>
          <div className="line" aria-hidden="true" />
          {box.name && <bdi className="nm">{box.name}</bdi>}
          <small>{t('statementPrint.paper.signatureDate')}</small>
        </div>
      ))}
    </div>
  )
}
