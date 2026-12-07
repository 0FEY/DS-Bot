// A show_view text node only carries its string. This prefix tells the card to draw it
// exactly as written: escaping cannot, because Markdown links bare addresses anyway.
export const PLAIN_TEXT = ''
export const plainText = text => PLAIN_TEXT + String(text ?? '')
