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
        return (
          <Fragment key={crew.code}>
            {index > 0 && ' · '}
            <bdi>{(isAr ? ar || en : en || ar) || crew.code}</bdi>
          </Fragment>
        )
      })}
    </>
  )
}
