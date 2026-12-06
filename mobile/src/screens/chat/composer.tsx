import * as DocumentPicker from 'expo-document-picker'
import { File } from 'expo-file-system'
import * as Haptics from 'expo-haptics'
import * as ImagePicker from 'expo-image-picker'
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator'
import { useState } from 'react'
import { ActivityIndicator, Alert, Image, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { noteInput } from '../../ui/avatar/host.ts'
import { t } from '../../ui/i18n.ts'
import { ArrowUpIcon, CloseIcon, PlusIcon, StopIcon } from '../../ui/icons.tsx'
import { radius, shadow, type as typeScale, type Palette } from '../../ui/tokens.ts'
import { enterHandler, submitProps } from './composer.enter'
import { checkDocumentCount, prepareDocument, type DocumentAttachment } from './documents.ts'
import { draftTextOf, keepDraftText } from './draft-text.ts'

// A photo ready to send: shown from `uri`, sent as base64 JPEG.
export interface Photo { uri: string; mediaType: string; data: string }
type Attachment = Photo | DocumentAttachment

// Photos are made smaller on the phone before they go: the long side at most
// 2048 px as JPEG, which keeps one photo well under what the link carries in a
// message and is as much as the models look at.
const LONG_SIDE = 2048
async function prepare(asset: ImagePicker.ImagePickerAsset): Promise<Photo> {
  const long = Math.max(asset.width ?? 0, asset.height ?? 0)
  const resize = long > LONG_SIDE ? [{ resize: asset.width >= asset.height ? { width: LONG_SIDE } : { height: LONG_SIDE } }] : []
  const out = await manipulateAsync(asset.uri, resize, { compress: 0.82, format: SaveFormat.JPEG, base64: true })
  return { uri: out.uri, mediaType: 'image/jpeg', data: out.base64 ?? '' }
}

// The composer card: min height 44, radius 22 (18 when multi-line), level-1
// shadow; send is a 36px accent circle. While the Bot runs and the draft is
// empty a stop button shows instead of send.
export function Composer({ chatKey, name, running, canStop, canPickPhotos, canStageDocuments, sends, onSend, onStop, p }: {
  chatKey: string; name: string; running: boolean; canStop: boolean; canPickPhotos: boolean; canStageDocuments: boolean
  sends: boolean
  onSend: (text: string, photos: Photo[], documents: DocumentAttachment[]) => Promise<void>; onStop: () => void; p: Palette
}) {
  const [text, setText] = useState(() => draftTextOf(chatKey))
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [preparing, setPreparing] = useState(false)
  const [pickError, setPickError] = useState<string | null>(null)
  // Float above the home indicator (iOS) or the gesture bar (Android, drawn edge to
  // edge). The matching negative keyboardVerticalOffset in ChatView keeps the card
  // hugging the keyboard.
  const insets = useSafeAreaInsets()
  const bottom = Math.max(insets.bottom, 10)
  const draft = text.trim()
  const ready = (draft !== '' || attachments.length > 0) && !preparing
  const changeText = (value: string) => {
    keepDraftText(chatKey, value)
    setText(value)
  }
  // The message shows in the chat at once; the composer is free for the next one.
  const send = () => {
    if (!ready) return
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    const photos = attachments.filter(attachment => 'uri' in attachment)
    const documents = attachments.filter(attachment => 'name' in attachment)
    changeText(''); setAttachments([])
    void onSend(draft, photos, documents)
  }
  const pick = async (read: () => Promise<Attachment[]>) => {
    setPickError(null)
    setPreparing(true)
    try {
      const picked = await read()
      if (picked.length > 0) setAttachments(prev => [...prev, ...picked])
    } catch (failure) {
      setPickError(t(failure instanceof Error ? failure.message : String(failure)))
    } finally { setPreparing(false) }
  }
  const pickPhotos = () => void pick(async () => {
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsMultipleSelection: true, selectionLimit: 0, quality: 1, orderedSelection: true })
    if (result.canceled) return []
    return (await Promise.all(result.assets.map(prepare))).filter(photo => photo.data !== '')
  })
  const pickDocuments = () => void pick(async () => {
    const result = await DocumentPicker.getDocumentAsync({ type: '*/*', multiple: true, copyToCacheDirectory: true })
    if (result.canceled) return []
    const count = attachments.filter(attachment => 'name' in attachment).length + result.assets.length
    return await Promise.all(result.assets.map(async asset => {
      const file = new File(asset.uri)
      try {
        checkDocumentCount(count)
        return await prepareDocument(asset.name, file)
      } finally {
        try { file.delete() } catch {}
      }
    }))
  })
  const canPickDocuments = Platform.OS === 'android' && canStageDocuments
  const canAttach = canPickPhotos || canPickDocuments
  const openPicker = () => {
    if (!canPickDocuments) { pickPhotos(); return }
    if (!canPickPhotos) { pickDocuments(); return }
    Alert.alert(t('Add attachments'), undefined, [
      { text: t('Cancel'), style: 'cancel' },
      { text: t('Photos'), onPress: pickPhotos },
      { text: t('Files'), onPress: pickDocuments },
    ], { cancelable: true })
  }
  const multi = text.includes('\n') || text.length > 80 || attachments.length > 0
  return (
    <View style={{ marginBottom: bottom }}>
      {pickError !== null ? <Text style={[typeScale.small, { color: p.danger, textAlign: 'center', marginBottom: 4 }]}>{pickError}</Text> : null}
      <View style={[styles.card, { backgroundColor: p.card, borderRadius: multi ? radius.composerLong : radius.composer, borderColor: p.line2 }]}>
        {attachments.length > 0 || preparing ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={styles.attachments} keyboardShouldPersistTaps="handled">
            {attachments.map((attachment, index) => (
              <View key={'uri' in attachment ? attachment.uri : `${index}:${attachment.name}`}>
                {'uri' in attachment
                  ? <Image source={{ uri: attachment.uri }} style={[styles.photo, { backgroundColor: p.hover }]} />
                  : <View style={[styles.document, { backgroundColor: p.hover }]}>
                      <Text style={[typeScale.small, { color: p.ink }]} numberOfLines={2}>{attachment.name}</Text>
                    </View>}
                <Pressable accessibilityRole="button" accessibilityLabel={t('Remove')} hitSlop={8} onPress={() => setAttachments(prev => prev.filter(entry => entry !== attachment))}
                  style={[styles.unpick, { backgroundColor: p.ink }]}>
                  <CloseIcon size={10} color={p.main} />
                </Pressable>
              </View>
            ))}
            {preparing ? <View style={[styles.photo, { backgroundColor: p.hover, alignItems: 'center', justifyContent: 'center' }]}><ActivityIndicator color={p.ink3} /></View> : null}
          </ScrollView>
        ) : null}
        <View style={styles.line}>
          {canAttach ? (
            <Pressable accessibilityRole="button" accessibilityLabel={t(canPickDocuments ? 'Add attachments' : 'Add photos')} disabled={preparing} onPress={openPicker} hitSlop={6} style={styles.attach}>
              <PlusIcon size={20} color={p.ink2} />
            </Pressable>
          ) : null}
          <TextInput value={text} onChangeText={next => { noteInput(); changeText(next) }} placeholder={t('Message {name}', { name })} placeholderTextColor={p.ink3}
            multiline {...submitProps(sends)} onKeyPress={enterHandler(sends, send)} onSubmitEditing={sends ? send : undefined}
            style={[styles.input, { color: p.ink, paddingLeft: canAttach ? 2 : 6 }]} accessibilityLabel={t('Message {name}', { name })} />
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
  card: { marginHorizontal: 12, paddingHorizontal: 7.5, paddingVertical: 7.5, borderWidth: 0.5, ...shadow(1) },
  line: { flexDirection: 'row', alignItems: 'flex-end' },
  attachments: { gap: 8, paddingHorizontal: 6, paddingTop: 6, paddingBottom: 8 },
  photo: { width: 64, height: 64, borderRadius: 12 },
  document: { width: 140, height: 64, borderRadius: 12, paddingHorizontal: 10, justifyContent: 'center' },
  unpick: { position: 'absolute', top: -5, right: -5, width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  attach: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  input: { flex: 1, fontSize: 16, lineHeight: 22, paddingTop: 7, paddingBottom: 7, paddingRight: 6, maxHeight: 130 },
  send: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
})
