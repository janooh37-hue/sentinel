import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as RouteLoaders from '@/lib/routeLoaders'

import { prefetchRouteForPath } from './prefetchRoute'

const routeMocks = vi.hoisted(() => ({
  importPage: vi.fn(() => Promise.resolve()),
  vehicleDetail: vi.fn(() => Promise.resolve()),
  dutyCover: vi.fn(() => Promise.resolve()),
  application: vi.fn(() => Promise.resolve()),
  approvals: vi.fn(() => Promise.resolve()),
  signRun: vi.fn(() => Promise.resolve()),
}))

vi.mock('@/lib/routeLoaders', async (importOriginal) => {
  const actual = await importOriginal<typeof RouteLoaders>()
  return {
    ...actual,
    loadVehicleImportPage: routeMocks.importPage,
    loadVehicleDetailPage: routeMocks.vehicleDetail,
    loadTemporaryDutyServicePage: routeMocks.dutyCover,
    loadApplicationPage: routeMocks.application,
    loadApprovalsPage: routeMocks.approvals,
    loadSignRunPage: routeMocks.signRun,
  }
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('prefetchRouteForPath', () => {
  it('prefetches the import chunk before the generic vehicle detail route can match it', () => {
    prefetchRouteForPath('/vehicles/import')

    expect(routeMocks.importPage).toHaveBeenCalledOnce()
    expect(routeMocks.vehicleDetail).not.toHaveBeenCalled()
  })

  it('prefetches the standalone cover form instead of the document catalog chunk', () => {
    prefetchRouteForPath('/services/temporary-duty-cover')

    expect(routeMocks.dutyCover).toHaveBeenCalledOnce()
    expect(routeMocks.application).not.toHaveBeenCalled()
  })

  it('prefetches the signing run chunk instead of the approvals worklist chunk', () => {
    prefetchRouteForPath('/books/approvals/run')

    expect(routeMocks.signRun).toHaveBeenCalledOnce()
    expect(routeMocks.approvals).not.toHaveBeenCalled()
  })
})
