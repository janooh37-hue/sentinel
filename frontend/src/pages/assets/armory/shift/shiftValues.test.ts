import { expect, it } from 'vitest'

import { matchSerial } from './shiftValues'

it('matches full serials and unique suffixes with Arabic-Indic digits', () => {
  const registered = { code: 'TEST-R-0001' }
  const rows = [registered, { code: 'TEST-S-0002' }]
  const codeOf = ({ code }: { code: string }) => code
  const match = { hit: registered, ambiguous: false }

  expect(matchSerial('test-r-٠٠٠١', rows, codeOf)).toEqual(match)
  expect(matchSerial('TEST-R-۰۰۰۱', rows, codeOf)).toEqual(match)
  expect(matchSerial('٠٠٠١', rows, codeOf)).toEqual(match)
})
