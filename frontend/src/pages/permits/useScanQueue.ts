import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'

import { useCapabilities } from '@/lib/useCapabilities'
import { maySendScans } from './lostAccess'
import type { RowsUpdate, ScanState } from './rosterRows'

/**
 * Reads scans into rows. Several are read one at a time, because the server reads two at
 * once for everyone, and a scan that was replaced or whose row was removed is not read.
 */
export function useScanQueue<T extends { key: string; scan: ScanState }>({
  onRows,
  blank,
  isBlank,
  start,
  read,
}: {
  onRows: RowsUpdate<T>
  blank: () => T
  isBlank: (row: T) => boolean
  start: (row: T, file: File) => T
  /** Reads one scan and gives the change it makes to its row. Rejects only when the right to
   *  read scans is gone: then the waiting ones are not sent. */
  read: (file: File) => Promise<(row: T) => T>
}): { pick: (key: string, file: File) => void; readMany: (files: File[]) => void; drop: (key: string) => void } {
  const qc = useQueryClient()
  /** The scan each row holds now. */
  const picked = useRef(new Map<string, File>())
  useEffect(() => {
    const waiting = picked.current
    // Closed: do not take the reader's time for scans nobody will see.
    return () => waiting.clear()
  }, [])
  const mayScan = useCapabilities().has('permits.edit')
  useEffect(() => {
    // Nor go on with them by itself when the right comes back.
    if (!mayScan) picked.current.clear()
  }, [mayScan])

  const readInto = async (key: string, file: File): Promise<void> => {
    if (picked.current.get(key) !== file) return
    try {
      // A refusal may have come to the other list of this form.
      if (!maySendScans(qc)) throw new Error('No right to read scans')
      const change = await read(file)
      onRows((rows) => rows.map((row) => (row.key === key ? change(row) : row)))
    } catch {
      picked.current.clear()
      onRows((rows) => rows.map((row) => (row.scan === 'reading' ? { ...row, scan: 'failed' } : row)))
    }
  }

  return {
    pick: (key, file) => {
      picked.current.set(key, file)
      onRows((rows) => rows.map((row) => (row.key === key ? start(row, file) : row)))
      void readInto(key, file)
    },
    readMany: (files) => {
      if (files.length === 0) return
      // Each row holds its scan from the start, so a waiting row is never taken for a blank one.
      const added = files.map((file) => start(blank(), file))
      added.forEach((row, index) => picked.current.set(row.key, files[index]))
      onRows((rows) => [...rows.filter((row) => !isBlank(row)), ...added])
      void added.reduce((queue, row, index) => queue.then(() => readInto(row.key, files[index])), Promise.resolve())
    },
    drop: (key) => {
      picked.current.delete(key)
    },
  }
}
