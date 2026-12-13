import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

// Imported only by PDF render paths. Bust immutable browser caches that
// stored the worker with the old text/plain MIME.
GlobalWorkerOptions.workerSrc = `${workerUrl}?mime=javascript`

export { getDocument }
