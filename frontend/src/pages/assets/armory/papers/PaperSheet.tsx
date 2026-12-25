import { Fragment, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import type { ArmoryPaperLineRead, ArmoryPaperRead, ArmoryPersonRead } from '@/lib/api'
import { FormPapersNotice } from '@/components/stationery/FormPapersNotice'
import { useStationery } from '@/lib/useStationery'

import { Ltr } from '../ArmoryLtr'
import { actorName, displayDate, safeLabel } from '../armoryFormat'
import './paperSheet.css'

interface Row { key: number; name: string; codes: string[]; qty: number; notReturned: number; notReturnedCodes: string[] }

const ARABIC = /\p{Script=Arabic}/u

/** Typed text in either script. Arabic is marked as such so it takes the bundled Arabic face, not the PC's Arial. */
function Typed({ children }: { children: string | null | undefined }) {
  return <bdi lang={children && ARABIC.test(children) ? 'ar' : undefined}>{children}</bdi>
}

/** One printed row per item: numbered units share it, with every serial, or every batch and its quantity. */
function groupRows(lines: ArmoryPaperLineRead[]): Row[] {
  const rows = new Map<number, Row>()
  for (const line of lines) {
    const row = rows.get(line.item.id) ?? { key: line.item.id, name: line.item.name, codes: [], qty: 0, notReturned: 0, notReturnedCodes: [] }
    row.qty += line.qty
    row.notReturned += line.not_returned_qty ?? 0
    const code = (units: number) => line.serial_code ?? (line.batch && `${line.batch.batch_ref} × ${units}`)
    const came = line.qty > 0 && code(line.qty)
    const lost = line.not_returned_qty && code(line.not_returned_qty)
    if (came) row.codes.push(came)
    if (lost) row.notReturnedCodes.push(lost)
    rows.set(line.item.id, row)
  }
  return [...rows.values()]
}

/** More codes than this leave the narrow cell for a counted grid across the sheet. */
const INLINE_CODES = 4
/** Columns of the grid: as many as the longest code leaves room for. */
const gridColumns = (codes: string[]) => Math.max(1, Math.min(6, Math.floor(98 / (Math.max(...codes.map(code => code.length)) + 7))))

function Codes({ codes }: { codes: string[] }) {
  return codes.map((code, index) => <Fragment key={code}><span className="armory-paper-code"><Ltr>{code}</Ltr>{index < codes.length - 1 && ','}</span> </Fragment>)
}

/** One table row per grid line, so a long list breaks between lines and never through one. */
function CodeGrid({ codes, label }: { codes: string[]; label?: ReactNode }) {
  const columns = gridColumns(codes)
  const lines = Array.from({ length: Math.ceil(codes.length / columns) }, (_, line) => codes.slice(line * columns, (line + 1) * columns))
  return <>
    {label && <tr className="armory-paper-grid-label"><td colSpan={4}>{label}</td></tr>}
    {lines.map((line, row) => <tr key={line[0]} className="armory-paper-grid"><td colSpan={4}>
      <div style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
        {line.map((code, column) => <span key={code}><i>{row * columns + column + 1}</i><span className="armory-paper-code"><Ltr>{code}</Ltr></span></span>)}
      </div>
    </td></tr>)}
  </>
}

/**
 * The paper to sign, laid out after the Acknowledgment Form (GS 300-003).
 * Labels are bilingual so one sheet serves both languages.
 */
export function PaperSheet({ paper }: { paper: ArmoryPaperRead }): React.JSX.Element {
  const { i18n } = useTranslation()
  const en = i18n.getFixedT('en')
  const ar = i18n.getFixedT('ar')
  const handing = paper.kind === 'handing'
  const letterhead = useStationery('Armory Paper', paper.person?.employee_id)
  const statement = `assets.armory.sheet.${handing ? 'handingStatement' : paper.lines.some(line => line.not_returned_qty) ? 'partReceivingStatement' : 'receivingStatement'}`
  const both = (key: string) => <><span>{en(`assets.armory.sheet.${key}`)}</span> <bdi lang="ar" dir="rtl">{ar(`assets.armory.sheet.${key}`)}</bdi></>
  const keeper = <><Typed>{actorName(paper.recorded_by, 'en')}</Typed>{paper.recorded_by.employee?.name_ar && <bdi lang="ar" dir="rtl">{paper.recorded_by.employee.name_ar}</bdi>}</>

  // The preview around this is laid out left to right; the notice is not part of the paper.
  if (!letterhead) return <div dir={i18n.dir()}><FormPapersNotice /></div>
  return (
    <article className="armory-paper" lang="en" dir="ltr" aria-label={`${en(`assets.armory.sheet.${handing ? 'handingTitle' : 'receivingTitle'}`)} ${paper.record_ref}`}>
      <table className="armory-paper-head">
        <tbody>
          <tr>
            <td rowSpan={3} className="armory-paper-logo" data-stationery={letterhead.id}><img {...letterhead.logo} alt={letterhead.name} /></td>
            <td className="armory-paper-company">{letterhead.company}</td>
            <th scope="row">{both('record')}</th><td><Ltr>{paper.record_ref}</Ltr></td>
          </tr>
          <tr>
            <td className="armory-paper-title" rowSpan={handing ? 1 : 2}>{both(handing ? 'handingTitle' : 'receivingTitle')}</td>
            <th scope="row">{both('date')}</th><td><Ltr>{displayDate(paper.paper_date)}</Ltr></td>
          </tr>
          <tr>
            {handing && <td>GS 300-003</td>}
            <th scope="row">{both('location')}</th><td><Typed>{safeLabel(paper.safe)}</Typed></td>
          </tr>
        </tbody>
      </table>

      <table className="armory-paper-items">
        <colgroup><col className="armory-paper-narrow" /><col /><col /><col className="armory-paper-narrow" /></colgroup>
        <thead>
          <tr><th colSpan={4} className="armory-paper-bar"><span className="armory-paper-bar-row"><span>{both('items')}</span><Ltr>{paper.record_ref}</Ltr></span></th></tr>
          <tr>{(['number', 'description', 'serials', 'quantity'] as const).map(key => <th key={key} scope="col">{both(key)}</th>)}</tr>
        </thead>
        <tbody>
          {groupRows(paper.lines).map((row, index) => {
            const grid = row.codes.length > INLINE_CODES
            const lostGrid = row.notReturnedCodes.length > INLINE_CODES
            return <Fragment key={row.key}>
              <tr className={grid || lostGrid ? 'armory-paper-lead' : undefined}>
                <td>{index + 1}</td>
                <td><Typed>{row.name}</Typed>{row.notReturned > 0 && <small>{both('notReturned')}: {row.notReturnedCodes.length && !lostGrid ? <Codes codes={row.notReturnedCodes} /> : <Ltr>{row.notReturned}</Ltr>}</small>}</td>
                <td>{grid ? both('listedBelow') : <Codes codes={row.codes} />}</td>
                <td className="armory-paper-qty">{row.qty}</td>
              </tr>
              {grid && <CodeGrid codes={row.codes} />}
              {lostGrid && <CodeGrid codes={row.notReturnedCodes} label={both('notReturned')} />}
            </Fragment>
          })}
        </tbody>
      </table>

      {paper.held_at && <p className="armory-paper-note">{both('heldAt')}: <Typed>{safeLabel(paper.held_at)}</Typed></p>}
      {paper.reference && <p className="armory-paper-note">{both('reference')}: <Typed>{paper.reference}</Typed></p>}
      {paper.note && <p className="armory-paper-note">{both('note')}: <Typed>{paper.note}</Typed></p>}
      <div className="armory-paper-signing">
        <p className="armory-paper-statement">{en(statement)}</p>
        <p className="armory-paper-statement" lang="ar" dir="rtl">{ar(statement)}</p>

        {paper.person && <SignatureBlock title={both(handing ? 'recipient' : 'returnedBy')} both={both} person={paper.person}
          date={<Ltr>{displayDate(paper.paper_date)}</Ltr>} name={<PersonName person={paper.person} />} />}
        {!paper.person && paper.held_at && <SignatureBlock title={both(handing ? 'recipient' : 'returnedBy')} both={both} name={<Typed>{safeLabel(paper.held_at)}</Typed>} />}
        {paper.source && <SignatureBlock title={both('deliveredBy')} both={both}
          name={<>{en(`assets.armory.source.${paper.source}`)} <bdi lang="ar" dir="rtl">{ar(`assets.armory.source.${paper.source}`)}</bdi></>} />}
        <SignatureBlock title={both(handing ? 'handedBy' : 'receivedBy')} both={both} name={keeper} date={<Ltr>{displayDate(paper.paper_date)}</Ltr>} />
      </div>
    </article>
  )
}

function PersonName({ person }: { person: ArmoryPersonRead }) {
  return <><Typed>{person.name_en}</Typed>{person.name_ar && <bdi lang="ar" dir="rtl">{person.name_ar}</bdi>}</>
}

function SignatureBlock({ title, both, name, person, date }: { title: ReactNode; both(key: string): ReactNode; name: ReactNode; person?: ArmoryPersonRead; date?: ReactNode }) {
  return (
    <table className="armory-paper-person">
      <colgroup><col className="armory-paper-label" /><col /><col className="armory-paper-label" /><col /></colgroup>
      <thead><tr><th colSpan={4} className="armory-paper-bar">{title}</th></tr></thead>
      <tbody>
        <tr><th scope="row">{both('name')}</th><td colSpan={3}><span className="armory-paper-names">{name}</span></td></tr>
        {person && <>
          <tr><th scope="row">{both('employeeId')}</th><td><Ltr>{person.employee_id}</Ltr></td><th scope="row">{both('department')}</th><td><Typed>{person.department}</Typed></td></tr>
          <tr><th scope="row">{both('position')}</th><td colSpan={3}><span className="armory-paper-names"><Typed>{person.position}</Typed>{person.position_ar && <bdi lang="ar" dir="rtl">{person.position_ar}</bdi>}</span></td></tr>
        </>}
        <tr className="armory-paper-sign"><th scope="row">{both('signature')}</th><td /><th scope="row">{both('date')}</th><td>{date}</td></tr>
      </tbody>
    </table>
  )
}
