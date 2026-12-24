import { Fragment, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import type { ArmoryPaperLineRead, ArmoryPaperRead, ArmoryPersonRead } from '@/lib/api'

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

/**
 * The paper to sign, laid out after the Acknowledgment Form (GS 300-003).
 * Labels are bilingual so one sheet serves both languages.
 */
export function PaperSheet({ paper }: { paper: ArmoryPaperRead }): React.JSX.Element {
  const { i18n } = useTranslation()
  const en = i18n.getFixedT('en')
  const ar = i18n.getFixedT('ar')
  const handing = paper.kind === 'handing'
  const statement = `assets.armory.sheet.${handing ? 'handingStatement' : paper.lines.some(line => line.not_returned_qty) ? 'partReceivingStatement' : 'receivingStatement'}`
  const both = (key: string) => <><span>{en(`assets.armory.sheet.${key}`)}</span> <bdi lang="ar" dir="rtl">{ar(`assets.armory.sheet.${key}`)}</bdi></>
  const keeper = <><Typed>{actorName(paper.recorded_by, 'en')}</Typed>{paper.recorded_by.employee?.name_ar && <bdi lang="ar" dir="rtl">{paper.recorded_by.employee.name_ar}</bdi>}</>

  return (
    <article className="armory-paper" lang="en" dir="ltr" aria-label={`${en(`assets.armory.sheet.${handing ? 'handingTitle' : 'receivingTitle'}`)} ${paper.record_ref}`}>
      <table className="armory-paper-head">
        <tbody>
          <tr>
            <td rowSpan={3} className="armory-paper-logo"><img src="/brand/protect-logo.png" alt="PROTECT" width={556} height={726} /></td>
            <td className="armory-paper-company">PROTECT SECURITY VITAL INSTALLATIONS</td>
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
          <tr><th colSpan={4} className="armory-paper-bar">{both('items')}</th></tr>
          <tr>{(['number', 'description', 'serials', 'quantity'] as const).map(key => <th key={key} scope="col">{both(key)}</th>)}</tr>
        </thead>
        <tbody>
          {groupRows(paper.lines).map((row, index) => (
            <tr key={row.key}>
              <td>{index + 1}</td>
              <td><Typed>{row.name}</Typed>{row.notReturned > 0 && <small>{both('notReturned')}: <Ltr>{row.notReturnedCodes.join(', ') || row.notReturned}</Ltr></small>}</td>
              <td>{row.codes.map((code, position) => <Fragment key={code}><span className="armory-paper-code"><Ltr>{code}</Ltr>{position < row.codes.length - 1 && ','}</span> </Fragment>)}</td>
              <td>{row.qty}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {paper.held_at && <p className="armory-paper-note">{both('heldAt')}: <Typed>{safeLabel(paper.held_at)}</Typed></p>}
      {paper.reference && <p className="armory-paper-note">{both('reference')}: <Typed>{paper.reference}</Typed></p>}
      {paper.note && <p className="armory-paper-note">{both('note')}: <Typed>{paper.note}</Typed></p>}
      <p className="armory-paper-statement">{en(statement)}</p>
      <p className="armory-paper-statement" lang="ar" dir="rtl">{ar(statement)}</p>

      {paper.person && <SignatureBlock title={both(handing ? 'recipient' : 'returnedBy')} both={both} person={paper.person}
        date={<Ltr>{displayDate(paper.paper_date)}</Ltr>} name={<PersonName person={paper.person} />} />}
      {!paper.person && paper.held_at && <SignatureBlock title={both(handing ? 'recipient' : 'returnedBy')} both={both} name={<Typed>{safeLabel(paper.held_at)}</Typed>} />}
      {paper.source && <SignatureBlock title={both('deliveredBy')} both={both}
        name={<>{en(`assets.armory.source.${paper.source}`)} <bdi lang="ar" dir="rtl">{ar(`assets.armory.source.${paper.source}`)}</bdi></>} />}
      <SignatureBlock title={both(handing ? 'handedBy' : 'receivedBy')} both={both} name={keeper} date={<Ltr>{displayDate(paper.paper_date)}</Ltr>} />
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
