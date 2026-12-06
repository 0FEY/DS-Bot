// Base64 plus the RPC envelope must fit in one 4 MiB secure link message.
const MAX_DOCUMENT_BYTES = 3_000_000

export interface DocumentAttachment { name: string; data: string; bytes: number }

export async function prepareDocument(name: string, file: { size: number; base64: () => Promise<string> }): Promise<DocumentAttachment> {
  const bytes = file.size
  if (bytes > MAX_DOCUMENT_BYTES) throw new Error('This file is too large to send (max 3 MB)')
  const base = (name.split(/[\\/]/).pop() ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 255)
  const filename = base === '' || base === '.' || base === '..' ? 'upload.bin' : base
  return { name: filename, data: await file.base64(), bytes }
}

export async function stageDocuments(call: (endpoint: string, payload: unknown) => Promise<unknown>, documents: DocumentAttachment[]) {
  const ids: string[] = []
  for (const { name, data } of documents) {
    ids.push(((await call('stage-file', { name, data })) as { id: string }).id)
  }
  return ids
}
