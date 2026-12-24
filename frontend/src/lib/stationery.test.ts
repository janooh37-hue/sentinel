import { describe, expect, it } from 'vitest'

import { stationeryFor } from './stationery'

describe('stationeryFor', () => {
  it.each(['G3190', 'g3190', ' G0123 ', '3190'])('prints %j on GSSG paper', (id) => {
    expect(stationeryFor(id).id).toBe('gssg')
  })
  it.each(['T0123', 't0123', '', '  ', null, undefined])('prints %j on PROTECT paper', (id) => {
    expect(stationeryFor(id).id).toBe('protect')
  })
})
