import { useQuery } from '@tanstack/react-query'

import { api } from '@/lib/api'

import { stationeryFor, type PrintPaper, type Stationery } from './stationery'

export const FORM_PAPERS_KEY = ['form-papers'] as const

/** The hand-made choices of company paper in Settings. */
export const useFormPapers = () =>
  useQuery({ queryKey: FORM_PAPERS_KEY, queryFn: api.getFormPapers, staleTime: 5 * 60 * 1000 })

/** The letterhead of one print about `employeeId` (null: about nobody in particular). */
export function useStationery(paper: PrintPaper, employeeId: string | null | undefined): Stationery {
  return stationeryFor(paper, employeeId, useFormPapers().data)
}
