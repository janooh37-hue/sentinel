import { createContext, useContext } from 'react'

/** An employee as the open record names them. */
export interface RecordEmployee {
  id: string
  name_en: string
  name_ar?: string | null
}

/** The employees the open record already names. The lookup refuses one who has since
 *  left the places this user may choose from, so their name comes from the record. */
export const RecordEmployeesContext = createContext<readonly RecordEmployee[]>([])

export function useRecordEmployee(id: string | null): RecordEmployee | undefined {
  return useContext(RecordEmployeesContext).find((employee) => employee.id === id)
}
