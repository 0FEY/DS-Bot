// Base64 plus the RPC envelope must fit in one 4 MiB secure link message.
const MAX_DOCUMENT_BYTES = 3_000_000
// The host only keeps 20 staged files at once.
const MAX_DOCUMENTS = 20
const MAX_FILENAME_LENGTH = 255

export interface DocumentAttachment { name: string; data: string; bytes: number }

export function checkDocumentCount(count: number) {
  if (count > MAX_DOCUMENTS) throw new Error('You can send up to 20 files per message')
}

export async function prepareDocument(name: string, file: { size: number; base64: () => Promise<string> }): Promise<DocumentAttachment> {
  if (file.size > MAX_DOCUMENT_BYTES) throw new Error('This file is too large to send (max 3 MB)')
  const base = (name.split(/[\\/]/).pop() ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim()
  const dot = base.lastIndexOf('.')
  const extension = dot > 0 && base.length - dot < MAX_FILENAME_LENGTH ? base.slice(dot) : ''
  const filename = base === '' || base === '.' || base === '..' ? 'upload.bin'
    : base.length <= MAX_FILENAME_LENGTH ? base : base.slice(0, MAX_FILENAME_LENGTH - extension.length) + extension
  const data = await file.base64()
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  const bytes = data.length / 4 * 3 - padding
  if (bytes > MAX_DOCUMENT_BYTES) throw new Error('This file is too large to send (max 3 MB)')
  return { name: filename, data, bytes }
}

export async function stageDocuments(call: (endpoint: string, payload: unknown) => Promise<unknown>, documents: DocumentAttachment[]) {
  checkDocumentCount(documents.length)
  const ids: string[] = []
  for (const { name, data } of documents) {
    ids.push(((await call('stage-file', { name, data })) as { id: string }).id)
  }
  return ids
}
