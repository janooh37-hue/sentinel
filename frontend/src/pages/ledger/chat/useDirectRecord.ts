import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { directApi } from './directApi'

export function useDirectRecord(id: number, oversight: boolean, onUnavailable?: () => void) {
  const navigate = useNavigate()
  const [opening, setOpening] = useState(false)
  const [recordError, setRecordError] = useState<unknown>(null)
  const recordRequest = useRef<AbortController | null>(null)
  useEffect(() => () => recordRequest.current?.abort(), [id])

  async function openRecord(entryId: number, bookId: number) {
    recordRequest.current?.abort()
    const controller = new AbortController()
    recordRequest.current = controller
    setOpening(true)
    setRecordError(null)
    try {
      const load = oversight ? directApi.inspectRecord : directApi.openRecord
      const record = await load(id, entryId, bookId, controller.signal)
      if (!controller.signal.aborted) {
        navigate(`/books/${record.book_id}${record.version_id === null ? '' : `?version_id=${record.version_id}`}`)
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setRecordError(error)
        onUnavailable?.()
      }
    } finally {
      if (recordRequest.current === controller) {
        recordRequest.current = null
        if (!controller.signal.aborted) setOpening(false)
      }
    }
  }

  return { opening, openRecord, recordError }
}
