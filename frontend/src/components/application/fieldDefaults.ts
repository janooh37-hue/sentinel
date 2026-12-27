import { createContext } from 'react'

/** A control that writes its own default, possibly late, says so here first:
 *  it is not the user's work, so it must not start or replace a draft. */
export const FieldDefaultContext = createContext<(name: string, value: unknown) => void>(() => {})
