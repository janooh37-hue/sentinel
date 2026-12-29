import { beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { loadDutyRoster } from '@/lib/dutyRoster'

vi.mock('@/lib/api', () => ({ api: { lookupEmployees: vi.fn() } }))

function page(ids: string[], total: number, offset: number) {
  return {
    items: ids.map((id) => ({ id, name_en: id, name_ar: null })),
    total,
    limit: 500,
    offset,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('loadDutyRoster', () => {
  it('loads every page of the roster', async () => {
    const first = Array.from({ length: 500 }, (_, index) => `G${index}`)
    const second = Array.from({ length: 42 }, (_, index) => `G${index + 500}`)
    vi.mocked(api.lookupEmployees)
      .mockResolvedValueOnce(page(first, 542, 0) as never)
      .mockResolvedValueOnce(page(second, 542, 500) as never)

    const roster = await loadDutyRoster()

    expect(roster.map((employee) => employee.id)).toEqual([...first, ...second])
    expect(api.lookupEmployees).toHaveBeenNthCalledWith(1, { limit: 500, offset: 0 })
    expect(api.lookupEmployees).toHaveBeenNthCalledWith(2, { limit: 500, offset: 500 })
  })

  it('stops when a page comes back empty', async () => {
    vi.mocked(api.lookupEmployees)
      .mockResolvedValueOnce(page(['G1', 'G2'], 5, 0) as never)
      .mockResolvedValueOnce(page([], 5, 2) as never)

    const roster = await loadDutyRoster()

    expect(roster.map((employee) => employee.id)).toEqual(['G1', 'G2'])
    expect(api.lookupEmployees).toHaveBeenCalledTimes(2)
  })

  it('rejects instead of returning a partial roster when a later page fails', async () => {
    vi.mocked(api.lookupEmployees)
      .mockResolvedValueOnce(page(['G1'], 2, 0) as never)
      .mockRejectedValueOnce(new Error('page 2 failed'))

    await expect(loadDutyRoster()).rejects.toThrow('page 2 failed')
  })
})
