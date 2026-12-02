// Desktop-only lazy wrapper for image-lightbox.js (~7.5 KB): only downloads when zoomed.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../image-lightbox.js'),
  /\/image-lightbox(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyImageLightbox = createRetryableLazy(loadMod, m => m.ImageLightbox)

export function ImageLightbox(props) {
  if (!props?.open) return null
  return h(Suspense, { fallback: null }, h(LazyImageLightbox, props))
}
