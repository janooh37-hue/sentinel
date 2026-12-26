import { useEffect, useRef } from 'react'

import type { RowsUpdate } from './rosterRows'

/**
 * Reads scans into rows. Several are read one at a time, because the server reads two at
 * once for everyone, and a scan that was replaced or whose row was removed is not read.
 */
export function useScanQueue<T extends { key: string }>({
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
  /** Reads one scan and gives the change it makes to its row. Never rejects. */
  read: (file: File) => Promise<(row: T) => T>
}): { pick: (key: string, file: File) => void; readMany: (files: File[]) => void; drop: (key: string) => void } {
  /** The scan each row holds now. */
  const picked = useRef(new Map<string, File>())
  useEffect(() => {
    const waiting = picked.current
    // Closed: do not take the reader's time for scans nobody will see.
    return () => waiting.clear()
  }, [])

  const readInto = async (key: string, file: File): Promise<void> => {
    if (picked.current.get(key) !== file) return
    const change = await read(file)
    onRows((rows) => rows.map((row) => (row.key === key ? change(row) : row)))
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
