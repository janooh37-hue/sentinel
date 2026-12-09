import { Fragment } from 'react'

import type { WorkforceCrewName } from '@/lib/api'

export function WorkforceCrewNames({ crews, isAr }: {
  crews: readonly WorkforceCrewName[]
  isAr: boolean
}): React.JSX.Element {
  return (
    <>
      {crews.map((crew, index) => {
        const en = crew.name_en?.trim()
        const ar = crew.name_ar?.trim()
        const lang = ar && (isAr || !en) ? 'ar' : en ? 'en' : undefined
        return (
          <Fragment key={crew.code}>
            {index > 0 && ' · '}
            <bdi lang={lang}>{(lang === 'ar' ? ar : en) || crew.code}</bdi>
          </Fragment>
        )
      })}
    </>
  )
}
