// Desktop-only lazy wrapper for speech.js: defers loading WAV encoding and audio-capture
// helpers until dictation or voice preparation is actually invoked.
import { createChunkLoader } from '../retryable-lazy.js'

const baseLoadSpeech = createChunkLoader(
  () => import('../../../../ds-bot/src/client/speech.js'),
  /\/speech(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let attempt = 0
const loadSpeech = () => baseLoadSpeech(attempt).then(
  (mod) => {
    attempt = 0
    return mod
  },
  (err) => {
    attempt += 1
    throw err
  },
)

export const speechCatalog = async (...args) => (await loadSpeech()).speechCatalog(...args)
export const requestPreparation = async (...args) => (await loadSpeech()).requestPreparation(...args)
export const openCapture = async (...args) => (await loadSpeech()).openCapture(...args)
export const transcribeWave = async (...args) => (await loadSpeech()).transcribeWave(...args)
