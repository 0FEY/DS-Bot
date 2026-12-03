// Native OS context menu for the desktop app's main window (`webContents` `context-menu`).
// Only runs when the page did not call `event.preventDefault()` on the DOM `contextmenu`
// event, so custom UI menus (sidebar Bot menu, file tree menu) remain untouched while
// selected text, inputs, links, and images get the full native system menu (including
// macOS Look Up, Speech, Services, spellcheck, Copy/Cut/Paste, link and image actions).

const SAFE_EXTERNAL_URL_RE = /^(?:https?|mailto):/iu
const SAFE_IMAGE_URL_RE = /^(?:https?|data|blob):/iu

const LABELS = {
  en: {
    lookUp: text => `Look Up “${text}”`,
    addToDictionary: 'Add to Dictionary',
    openLink: 'Open Link in Browser',
    copyLink: 'Copy Link Address',
    copyImage: 'Copy Image',
    saveImage: 'Save Image As…',
    speech: 'Speech',
    inspect: 'Inspect Element',
  },
  zh: {
    lookUp: text => `查询“${text}”`,
    addToDictionary: '添加到词典',
    openLink: '在浏览器中打开链接',
    copyLink: '复制链接地址',
    copyImage: '复制图片',
    saveImage: '将图片存储为…',
    speech: '语音',
    inspect: '检查元素',
  },
  'zh-TW': {
    lookUp: text => `查詢「${text}」`,
    addToDictionary: '加入詞典',
    openLink: '在瀏覽器中開啟連結',
    copyLink: '複製連結位址',
    copyImage: '複製圖片',
    saveImage: '另存圖片為…',
    speech: '語音',
    inspect: '檢查元素',
  },
  ja: {
    lookUp: text => `“${text}”を調べる`,
    addToDictionary: '辞書に追加',
    openLink: 'ブラウザでリンクを開く',
    copyLink: 'リンクのアドレスをコピー',
    copyImage: '画像をコピー',
    saveImage: '名前を付けて画像を保存…',
    speech: 'スピーチ',
    inspect: '要素を検証',
  },
  ko: {
    lookUp: text => `“${text}” 찾아보기`,
    addToDictionary: '사전에 추가',
    openLink: '브라우저에서 링크 열기',
    copyLink: '링크 주소 복사',
    copyImage: '이미지 복사',
    saveImage: '이미지를 다른 이름으로 저장…',
    speech: '말하기',
    inspect: '요소 검사',
  },
  es: {
    lookUp: text => `Consultar “${text}”`,
    addToDictionary: 'Añadir al diccionario',
    openLink: 'Abrir enlace en el navegador',
    copyLink: 'Copiar dirección del enlace',
    copyImage: 'Copiar imagen',
    saveImage: 'Guardar imagen como…',
    speech: 'Habla',
    inspect: 'Inspeccionar elemento',
  },
  fr: {
    lookUp: text => `Rechercher « ${text} »`,
    addToDictionary: 'Ajouter au dictionnaire',
    openLink: 'Ouvrir le lien dans le navigateur',
    copyLink: 'Copier l’adresse du lien',
    copyImage: 'Copier l’image',
    saveImage: 'Enregistrer l’image sous…',
    speech: 'Parole',
    inspect: 'Inspecter l’élément',
  },
  de: {
    lookUp: text => `„${text}“ nachschlagen`,
    addToDictionary: 'Zum Wörterbuch hinzufügen',
    openLink: 'Link im Browser öffnen',
    copyLink: 'Link-Adresse kopieren',
    copyImage: 'Bild kopieren',
    saveImage: 'Bild sichern unter…',
    speech: 'Sprachausgabe',
    inspect: 'Element untersuchen',
  },
}

function compactLookupLabel(text) {
  const clean = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (clean.length <= 24) return clean
  return `${clean.slice(0, 23).trimEnd()}…`
}

function pushSection(out, items) {
  if (!Array.isArray(items) || items.length === 0) return
  if (out.length > 0 && out.at(-1)?.type !== 'separator') {
    out.push({ type: 'separator' })
  }
  out.push(...items)
}

/**
 * Builds an Electron `Menu.buildFromTemplate` array for a `webContents` `context-menu` event.
 */
export function buildContextMenuTemplate(params, {
  platform = process.platform,
  lang = 'en',
  isPackaged = true,
  webContents,
  clipboard,
  openExternal,
} = {}) {
  const L = LABELS[lang] ?? LABELS.en
  const isMac = platform === 'darwin'
  const editFlags = params?.editFlags ?? {}
  const selection = typeof params?.selectionText === 'string' ? params.selectionText.trim() : ''
  const isEditable = params?.isEditable === true
  const linkURL = typeof params?.linkURL === 'string' && SAFE_EXTERNAL_URL_RE.test(params.linkURL) ? params.linkURL : ''
  const isImage = params?.mediaType === 'image' && typeof params?.srcURL === 'string' && SAFE_IMAGE_URL_RE.test(params.srcURL)
  const misspelled = isEditable && typeof params?.misspelledWord === 'string' && params.misspelledWord.trim() !== ''
    ? params.misspelledWord.trim()
    : ''

  const template = []

  // 1. Spelling suggestions (editable fields only).
  if (misspelled) {
    const spellingItems = []
    const suggestions = Array.isArray(params?.dictionarySuggestions) ? params.dictionarySuggestions.slice(0, 5) : []
    for (const suggestion of suggestions) {
      if (typeof suggestion !== 'string' || suggestion === '') continue
      spellingItems.push({
        label: suggestion,
        click: () => { webContents?.replaceMisspelling?.(suggestion) },
      })
    }
    if (typeof webContents?.session?.addWordToSpellCheckerDictionary === 'function') {
      spellingItems.push({
        label: L.addToDictionary,
        click: () => { webContents.session.addWordToSpellCheckerDictionary(misspelled) },
      })
    }
    pushSection(template, spellingItems)
  }

  // 2. macOS native Look Up for selected text.
  if (isMac && selection !== '' && typeof webContents?.showDefinitionForSelection === 'function') {
    pushSection(template, [{
      label: L.lookUp(compactLookupLabel(selection)),
      click: () => { webContents.showDefinitionForSelection() },
    }])
  }

  // 3. Link actions.
  if (linkURL !== '') {
    pushSection(template, [
      {
        label: L.openLink,
        click: () => { void openExternal?.(linkURL) },
      },
      {
        label: L.copyLink,
        click: () => { clipboard?.writeText?.(linkURL) },
      },
    ])
  }

  // 4. Image actions.
  if (isImage) {
    const imgItems = []
    if (typeof webContents?.copyImageAt === 'function') {
      imgItems.push({
        label: L.copyImage,
        click: () => { webContents.copyImageAt(params.x, params.y) },
      })
    }
    if (typeof webContents?.downloadURL === 'function') {
      imgItems.push({
        label: L.saveImage,
        click: () => { webContents.downloadURL(params.srcURL) },
      })
    }
    pushSection(template, imgItems)
  }

  // 5. Standard OS text / editing roles.
  if (isEditable) {
    pushSection(template, [
      { role: 'undo', enabled: editFlags.canUndo !== false },
      { role: 'redo', enabled: editFlags.canRedo !== false },
    ])
    const editGroup = [
      { role: 'cut', enabled: editFlags.canCut !== false },
      { role: 'copy', enabled: editFlags.canCopy !== false },
      { role: 'paste', enabled: editFlags.canPaste !== false },
    ]
    if (isMac) {
      editGroup.push({ role: 'pasteAndMatchStyle', enabled: editFlags.canPaste !== false })
    }
    editGroup.push({ role: 'delete', enabled: editFlags.canDelete !== false })
    pushSection(template, editGroup)
    pushSection(template, [
      { role: 'selectAll', enabled: editFlags.canSelectAll !== false },
    ])
  } else if (selection !== '') {
    pushSection(template, [
      { role: 'copy' },
      { role: 'selectAll' },
    ])
  }

  // 6. macOS native Speech submenu when text is selected or editable.
  if (isMac && (selection !== '' || isEditable)) {
    pushSection(template, [{
      label: L.speech,
      submenu: [
        { role: 'startSpeaking' },
        { role: 'stopSpeaking' },
      ],
    }])
  }

  // 7. Unpackaged developer convenience.
  if (!isPackaged && template.length > 0 && typeof webContents?.inspectElement === 'function') {
    pushSection(template, [{
      label: L.inspect,
      click: () => { webContents.inspectElement(params.x, params.y) },
    }])
  }

  return template
}

/**
 * Attaches the OS-native context menu to an Electron BrowserWindow's `webContents`.
 */
export function attachContextMenu(win, {
  Menu,
  clipboard,
  openExternal,
  getLang = () => 'en',
  platform = process.platform,
  isPackaged = true,
} = {}) {
  const contents = win?.webContents
  if (!contents || typeof contents.on !== 'function' || typeof Menu?.buildFromTemplate !== 'function') return () => {}
  const handler = (_event, params) => {
    if (win.isDestroyed?.() || contents.isDestroyed?.()) return
    const template = buildContextMenuTemplate(params, {
      platform,
      lang: getLang(),
      isPackaged,
      webContents: contents,
      clipboard,
      openExternal,
    })
    if (template.length === 0) return
    const menu = Menu.buildFromTemplate(template)
    menu.popup({ window: win })
  }
  contents.on('context-menu', handler)
  return () => { contents.off?.('context-menu', handler) }
}
