import * as Haptics from 'expo-haptics'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Image, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { pickFiles, pickImages, prepareWebFiles } from '../../team/attachment-picker'
import { useTeam } from '../../team/context.tsx'
import { abortStagedAttachment, formatBytes, uploadAttachment, type PickedAttachment, type UploadedStage } from '../../team/upload.ts'
import { noteInput } from '../../ui/avatar/host.ts'
import { t } from '../../ui/i18n.ts'
import { ArrowUpIcon, CloseIcon, FileIcon, ImageIcon, PlusIcon, StopIcon } from '../../ui/icons.tsx'
import { radius, shadow, type as typeScale, type Palette } from '../../ui/tokens.ts'
import { enterHandler, submitProps } from './composer.enter'
import { draftTextOf, keepDraftText } from './draft-text.ts'

export interface DraftAttachmentHandle {
  uploadId?: string
  stagedId?: string
  abort?: AbortController
  promise?: Promise<UploadedStage>
}

export interface DraftAttachment {
  item: PickedAttachment
  status: 'queued' | 'uploading' | 'ready' | 'error'
  progress: number
  stagedId?: string
  uploadId?: string
  error?: string
  promise?: Promise<UploadedStage>
  abort?: AbortController
  handle: DraftAttachmentHandle
}

const DEFAULT_MAX_IMAGE_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_CONCURRENT_PRE_UPLOADS = 2

// The composer card: min height 44, radius 22 (18 when multi-line), level-1
// shadow; send is a 36px accent circle. While the Bot runs and the draft is
// empty a stop button shows instead of send. "+" adds photos and files,
// pre-staging uploads immediately over chunked binary RPC so sending is instant.
export function Composer({
  chatKey,
  name,
  running,
  canStop,
  canAttachImages,
  canAttachFiles,
  canChunkUpload,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  sends,
  onSend,
  onStop,
  p,
}: {
  chatKey: string
  name: string
  running: boolean
  canStop: boolean
  canAttachImages: boolean
  canAttachFiles: boolean
  canChunkUpload: boolean
  maxImageBytes?: number
  maxFileBytes?: number
  sends: boolean
  onSend: (text: string, attachments: DraftAttachment[]) => Promise<void>
  onStop: () => void
  p: Palette
}) {
  const { call, callBinary } = useTeam()
  const [text, setText] = useState(() => draftTextOf(chatKey))
  const [attachments, setAttachments] = useState<DraftAttachment[]>([])
  const [preparing, setPreparing] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [pickError, setPickError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const attachmentsRef = useRef<DraftAttachment[]>([])
  const activeUploadsRef = useRef(0)
  const pendingQueueRef = useRef<string[]>([])
  const transferredIdsRef = useRef(new Set<string>())

  const insets = useSafeAreaInsets()
  const bottom = Math.max(insets.bottom, 10)
  const canAttach = canAttachImages || canAttachFiles
  const draft = text.trim()
  const ready = (draft !== '' || attachments.length > 0) && !preparing

  // Abort and clean up any unsent draft attachments on unmount.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      pendingQueueRef.current = []
      for (const entry of attachmentsRef.current) {
        if (transferredIdsRef.current.has(entry.item.id)) continue
        entry.handle.abort?.abort()
        const uploadId = entry.handle.uploadId ?? entry.uploadId
        const stagedId = entry.handle.stagedId ?? entry.stagedId
        if (uploadId || stagedId) {
          void abortStagedAttachment(call, { uploadId, id: stagedId })
        }
        entry.item.cleanup?.()
      }
      attachmentsRef.current = []
    }
  }, [call])

  const commitAttachments = useCallback((next: DraftAttachment[]) => {
    attachmentsRef.current = next
    if (mountedRef.current) setAttachments(next)
  }, [])

  const patchAttachment = useCallback((id: string, patch: Partial<DraftAttachment>) => {
    const next = attachmentsRef.current.map(entry => (entry.item.id === id ? { ...entry, ...patch } : entry))
    commitAttachments(next)
  }, [commitAttachments])

  const pumpUploads = useCallback(() => {
    if (!mountedRef.current) return
    while (activeUploadsRef.current < MAX_CONCURRENT_PRE_UPLOADS && pendingQueueRef.current.length > 0) {
      const nextId = pendingQueueRef.current.shift()!
      const entry = attachmentsRef.current.find(a => a.item.id === nextId)
      if (entry === undefined || entry.status !== 'queued') continue

      activeUploadsRef.current += 1
      const abort = new AbortController()
      const handle = entry.handle
      handle.abort = abort
      handle.uploadId = undefined
      const promise = uploadAttachment(entry.item, {
        call,
        callBinary,
        canChunkUpload,
        signal: abort.signal,
        onUploadId: (uploadId) => {
          handle.uploadId = uploadId
          patchAttachment(nextId, { uploadId })
        },
        onProgress: (loaded, total) => {
          const pct = total > 0 ? Math.min(1, loaded / total) : 1
          patchAttachment(nextId, { progress: pct })
        },
      })
      handle.promise = promise
      patchAttachment(nextId, { status: 'uploading', progress: 0.02, abort, promise, error: undefined })

      void promise.then((staged) => {
        handle.stagedId = staged.id
        handle.uploadId = undefined
        patchAttachment(nextId, { status: 'ready', progress: 1, stagedId: staged.id, uploadId: undefined })
      }, (failure) => {
        handle.uploadId = undefined
        if (abort.signal.aborted) return
        const msg = failure instanceof Error ? failure.message : String(failure)
        patchAttachment(nextId, { status: 'error', error: msg, uploadId: undefined })
      }).finally(() => {
        activeUploadsRef.current = Math.max(0, activeUploadsRef.current - 1)
        if (mountedRef.current) pumpUploads()
      })
    }
  }, [call, callBinary, canChunkUpload, patchAttachment])

  const enqueueItems = useCallback((items: PickedAttachment[]) => {
    if (items.length === 0) return
    if (!mountedRef.current) {
      for (const item of items) item.cleanup?.()
      return
    }
    const accepted: DraftAttachment[] = []
    let firstError: string | null = null
    for (const item of items) {
      if (item.kind === 'image' && !canAttachImages) {
        item.cleanup?.()
        continue
      }
      if (item.kind === 'file' && !canAttachFiles) {
        item.cleanup?.()
        continue
      }
      const limit = item.kind === 'image' ? maxImageBytes : maxFileBytes
      if (item.size > limit) {
        firstError ??= `${item.name}: max ${formatBytes(limit)}`
        item.cleanup?.()
        continue
      }
      accepted.push({ item, status: 'queued', progress: 0, handle: {} })
      pendingQueueRef.current.push(item.id)
    }
    if (firstError !== null) setPickError(firstError)
    if (accepted.length > 0) {
      commitAttachments([...attachmentsRef.current, ...accepted])
      queueMicrotask(pumpUploads)
    }
  }, [canAttachFiles, canAttachImages, commitAttachments, maxFileBytes, maxImageBytes, pumpUploads])

  // Web remote: clipboard paste (Cmd/Ctrl+V screenshots & files) and drag-and-drop.
  useEffect(() => {
    if (Platform.OS !== 'web' || !canAttach || typeof window === 'undefined') return
    let dragDepth = 0

    const onPaste = (event: ClipboardEvent) => {
      const files: File[] = []
      const list = event.clipboardData?.files
      if (list && list.length > 0) {
        for (let i = 0; i < list.length; i += 1) {
          const f = list[i]
          if (f) files.push(f)
        }
      } else if (event.clipboardData?.items) {
        for (let i = 0; i < event.clipboardData.items.length; i += 1) {
          const item = event.clipboardData.items[i]
          if (item && item.kind === 'file') {
            const f = item.getAsFile()
            if (f) files.push(f)
          }
        }
      }
      if (files.length === 0) return
      event.preventDefault()
      setPickError(null)
      setPreparing(true)
      void prepareWebFiles(files, canAttachFiles ? 'auto' : 'image')
        .then(enqueueItems, err => { if (mountedRef.current) setPickError(err instanceof Error ? err.message : String(err)) })
        .finally(() => { if (mountedRef.current) setPreparing(false) })
    }

    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files')
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepth += 1
      setDragging(true)
    }
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    }
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return
      dragDepth = Math.max(0, dragDepth - 1)
      if (dragDepth === 0) setDragging(false)
    }
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepth = 0
      setDragging(false)
      const files = Array.from(e.dataTransfer?.files ?? [])
      if (files.length === 0) return
      setPickError(null)
      setPreparing(true)
      void prepareWebFiles(files, canAttachFiles ? 'auto' : 'image')
        .then(enqueueItems, err => { if (mountedRef.current) setPickError(err instanceof Error ? err.message : String(err)) })
        .finally(() => { if (mountedRef.current) setPreparing(false) })
    }

    window.addEventListener('paste', onPaste)
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('paste', onPaste)
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [canAttach, canAttachFiles, enqueueItems])

  const changeText = (value: string) => {
    keepDraftText(chatKey, value)
    setText(value)
  }

  const removeAttachment = (entry: DraftAttachment) => {
    entry.handle.abort?.abort()
    pendingQueueRef.current = pendingQueueRef.current.filter(id => id !== entry.item.id)
    const uploadId = entry.handle.uploadId ?? entry.uploadId
    const stagedId = entry.handle.stagedId ?? entry.stagedId
    if (uploadId || stagedId) {
      void abortStagedAttachment(call, { uploadId, id: stagedId })
    }
    entry.item.cleanup?.()
    commitAttachments(attachmentsRef.current.filter(a => a.item.id !== entry.item.id))
  }

  const retryAttachment = (entry: DraftAttachment) => {
    if (entry.status !== 'error') return
    patchAttachment(entry.item.id, { status: 'queued', progress: 0, error: undefined })
    pendingQueueRef.current.push(entry.item.id)
    queueMicrotask(pumpUploads)
  }

  // The message shows in the chat at once; the composer is free for the next one.
  const send = () => {
    if (!ready) return
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    const sending = attachmentsRef.current
    for (const entry of sending) transferredIdsRef.current.add(entry.item.id)
    pendingQueueRef.current = []
    setMenuOpen(false)
    changeText('')
    commitAttachments([])
    void onSend(draft, sending)
  }

  const runPick = async (kind: 'images' | 'files') => {
    setMenuOpen(false)
    setPickError(null)
    setPreparing(true)
    try {
      const items = kind === 'images' ? await pickImages() : await pickFiles()
      enqueueItems(items)
    } catch (failure) {
      if (mountedRef.current) setPickError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      if (mountedRef.current) setPreparing(false)
    }
  }

  const onPressAttach = () => {
    if (canAttachImages && canAttachFiles) {
      setMenuOpen(open => !open)
    } else if (canAttachImages) {
      void runPick('images')
    } else if (canAttachFiles) {
      void runPick('files')
    }
  }

  const multi = text.includes('\n') || text.length > 80 || attachments.length > 0
  return (
    <View style={{ marginBottom: bottom }}>
      {dragging ? (
        <View style={[styles.dropBanner, { borderColor: p.accent, backgroundColor: p.card }]}>
          <Text style={[typeScale.small, { color: p.accent, fontWeight: '500' }]}>{t('Drop photos or files to attach')}</Text>
        </View>
      ) : null}
      {pickError !== null ? <Text style={[typeScale.small, { color: p.danger, textAlign: 'center', marginBottom: 4, marginHorizontal: 16 }]}>{pickError}</Text> : null}
      {menuOpen && canAttachImages && canAttachFiles ? (
        <View style={[styles.menu, { backgroundColor: p.card, borderColor: p.line2 }, shadow(2)]}>
          <Pressable accessibilityRole="button" onPress={() => void runPick('images')}
            style={({ pressed }) => [styles.menuRow, pressed && { backgroundColor: p.hover }]}>
            <ImageIcon size={17} color={p.ink2} />
            <Text style={[typeScale.small, { color: p.ink, fontWeight: '500' }]}>{t('Photos')}</Text>
          </Pressable>
          <View style={[styles.menuDivider, { backgroundColor: p.line }]} />
          <Pressable accessibilityRole="button" onPress={() => void runPick('files')}
            style={({ pressed }) => [styles.menuRow, pressed && { backgroundColor: p.hover }]}>
            <FileIcon size={17} color={p.ink2} />
            <Text style={[typeScale.small, { color: p.ink, fontWeight: '500' }]}>{t('Files')}</Text>
          </Pressable>
        </View>
      ) : null}
      <View style={[styles.card, { backgroundColor: p.card, borderRadius: multi ? radius.composerLong : radius.composer, borderColor: dragging ? p.accent : p.line2 }]}>
        {attachments.length > 0 || preparing ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={styles.attachments} keyboardShouldPersistTaps="handled">
            {attachments.map(entry => {
              const uploading = entry.status === 'uploading' || entry.status === 'queued'
              const failed = entry.status === 'error'
              if (entry.item.kind === 'image' && entry.item.previewUri !== undefined) {
                return (
                  <View key={entry.item.id} style={styles.thumbWrap}>
                    <Pressable onPress={failed ? () => retryAttachment(entry) : undefined} style={[styles.photoBox, { backgroundColor: p.hover, borderColor: failed ? p.danger : p.line }]}>
                      <Image source={{ uri: entry.item.previewUri }} style={styles.photo} resizeMode="cover" />
                      {uploading ? (
                        <View style={styles.progressTrack}>
                          <View style={[styles.progressFill, { backgroundColor: p.accent, width: `${Math.max(8, Math.round(entry.progress * 100))}%` }]} />
                        </View>
                      ) : null}
                      {failed ? (
                        <View style={styles.failedBadge}>
                          <Text style={[typeScale.caption, { color: '#fff', fontWeight: '600' }]}>{t('Retry')}</Text>
                        </View>
                      ) : null}
                    </Pressable>
                    <Pressable accessibilityRole="button" accessibilityLabel={t('Remove')} hitSlop={8} onPress={() => removeAttachment(entry)}
                      style={[styles.unpick, { backgroundColor: p.ink }]}>
                      <CloseIcon size={10} color={p.main} />
                    </Pressable>
                  </View>
                )
              }
              const pctLabel = uploading && entry.progress > 0 ? `${Math.round(entry.progress * 100)}%` : ''
              const sub = failed
                ? t('Retry')
                : [formatBytes(entry.item.size), pctLabel || (uploading ? t('Uploading…') : '')].filter(Boolean).join(' · ')
              return (
                <View key={entry.item.id} style={styles.fileWrap}>
                  <Pressable onPress={failed ? () => retryAttachment(entry) : undefined}
                    style={[styles.fileChip, { backgroundColor: p.hover, borderColor: failed ? p.danger : p.line2 }]}>
                    <FileIcon size={18} color={failed ? p.danger : p.ink2} />
                    <View style={styles.fileMeta}>
                      <Text style={[typeScale.caption, { color: p.ink, fontWeight: '500' }]} numberOfLines={1}>{entry.item.name}</Text>
                      <Text style={[typeScale.caption, { color: failed ? p.danger : p.ink3 }]} numberOfLines={1}>{sub}</Text>
                    </View>
                    {uploading ? (
                      <View style={styles.fileProgressTrack}>
                        <View style={[styles.progressFill, { backgroundColor: p.accent, width: `${Math.max(8, Math.round(entry.progress * 100))}%` }]} />
                      </View>
                    ) : null}
                  </Pressable>
                  <Pressable accessibilityRole="button" accessibilityLabel={t('Remove')} hitSlop={8} onPress={() => removeAttachment(entry)}
                    style={[styles.unpick, { backgroundColor: p.ink }]}>
                    <CloseIcon size={10} color={p.main} />
                  </Pressable>
                </View>
              )
            })}
            {preparing ? <View style={[styles.photoBox, { backgroundColor: p.hover, borderColor: p.line, alignItems: 'center', justifyContent: 'center' }]}><ActivityIndicator color={p.ink3} /></View> : null}
          </ScrollView>
        ) : null}
        <View style={styles.line}>
          {canAttach ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={canAttachFiles ? t('Add photos or files') : t('Add photos')}
              onPress={onPressAttach}
              hitSlop={6}
              style={styles.attach}
            >
              <PlusIcon size={20} color={menuOpen ? p.accent : p.ink2} />
            </Pressable>
          ) : null}
          <TextInput
            value={text}
            onChangeText={next => { noteInput(); changeText(next) }}
            onFocus={() => { if (menuOpen) setMenuOpen(false) }}
            placeholder={t('Message {name}', { name })}
            placeholderTextColor={p.ink3}
            multiline
            {...submitProps(sends)}
            onKeyPress={enterHandler(sends, send)}
            onSubmitEditing={sends ? send : undefined}
            style={[styles.input, { color: p.ink, paddingLeft: canAttach ? 2 : 6 }]}
            accessibilityLabel={t('Message {name}', { name })}
          />
          {running && canStop && !ready
            ? <Pressable accessibilityRole="button" accessibilityLabel={t('Stop')} onPress={onStop} hitSlop={6}
                style={[styles.send, { backgroundColor: p.accent }]}>
                <StopIcon size={14} />
              </Pressable>
            : <Pressable accessibilityRole="button" accessibilityLabel={t('Send')} disabled={!ready} onPress={send} hitSlop={6}
                style={[styles.send, { backgroundColor: p.accent, opacity: ready ? 1 : 0.35 }]}>
                <ArrowUpIcon size={18} />
              </Pressable>}
        </View>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  dropBanner: { marginHorizontal: 12, marginBottom: 6, paddingVertical: 8, paddingHorizontal: 14, borderRadius: 12, borderWidth: 1, borderStyle: 'dashed', alignItems: 'center' },
  menu: { alignSelf: 'flex-start', marginLeft: 12, marginBottom: 6, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden', minWidth: 148 },
  menuRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 11 },
  menuDivider: { height: StyleSheet.hairlineWidth },
  card: { marginHorizontal: 12, paddingHorizontal: 7.5, paddingVertical: 7.5, borderWidth: 0.5, ...shadow(1) },
  line: { flexDirection: 'row', alignItems: 'flex-end' },
  attachments: { gap: 10, paddingHorizontal: 6, paddingTop: 8, paddingBottom: 8, alignItems: 'center' },
  thumbWrap: { position: 'relative' },
  photoBox: { width: 64, height: 64, borderRadius: 12, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth },
  photo: { width: '100%', height: '100%' },
  progressTrack: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 3, backgroundColor: 'rgba(0,0,0,0.28)' },
  fileProgressTrack: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 2, backgroundColor: 'rgba(0,0,0,0.12)' },
  progressFill: { height: '100%' },
  failedBadge: { position: 'absolute', inset: 0, backgroundColor: 'rgba(0,0,0,0.55)', alignItems: 'center', justifyContent: 'center' },
  fileWrap: { position: 'relative' },
  fileChip: { flexDirection: 'row', alignItems: 'center', gap: 9, height: 64, maxWidth: 212, minWidth: 136, paddingLeft: 12, paddingRight: 18, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  fileMeta: { flex: 1, minWidth: 0, gap: 1 },
  unpick: { position: 'absolute', top: -5, right: -5, width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  attach: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  input: { flex: 1, fontSize: 16, lineHeight: 22, paddingTop: 7, paddingBottom: 7, paddingRight: 6, maxHeight: 130 },
  send: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
})
