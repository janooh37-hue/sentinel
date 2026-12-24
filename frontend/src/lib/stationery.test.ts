import { describe, expect, it } from 'vitest'

import { stationeryFor } from './stationery'

const paper = 'Leave Report'

describe('stationeryFor', () => {
  it.each(['G3190', 'g3190', ' G0123 ', '3190'])('prints %j on GSSG paper', (id) => {
    expect(stationeryFor(paper, id).id).toBe('gssg')
  })
  it.each(['T0123', 't0123', '', '  ', null, undefined])('prints %j on PROTECT paper', (id) => {
    expect(stationeryFor(paper, id).id).toBe('protect')
  })
  it('puts the choice in Settings before the letter, for that print only', () => {
    const rules = { protect_only: false, forms: { [paper]: 'protect' as const } }
    expect(stationeryFor(paper, 'G3190', rules).id).toBe('protect')
    expect(stationeryFor('Armory Paper', 'G3190', rules).id).toBe('gssg')
  })
  it('prints everything on PROTECT once the move is complete', () => {
    const rules = { protect_only: true, forms: { [paper]: 'gssg' as const } }
    expect(stationeryFor(paper, 'G3190', rules).id).toBe('protect')
  })
})
