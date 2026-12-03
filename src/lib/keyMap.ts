/**
 * Maps browser KeyboardEvent.code to Android KeyEvent.KEYCODE_* constants.
 */
const CODE_MAP: Record<string, number> = {
  Enter: 66,
  NumpadEnter: 66,
  Backspace: 67,
  Delete: 112,
  Tab: 61,
  Space: 62,
  Escape: 4, // Back
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93,
  Minus: 69,
  Equal: 70,
  BracketLeft: 71,
  BracketRight: 72,
  Backslash: 73,
  Semicolon: 74,
  Quote: 75,
  Slash: 76,
  Comma: 55,
  Period: 56,
  Backquote: 68,
};

export function mapKeyToAndroid(e: KeyboardEvent): { keycode?: number; text?: string } | null {
  if (e.ctrlKey || e.metaKey || e.altKey) {
    return null;
  }
  if (e.code in CODE_MAP) {
    return { keycode: CODE_MAP[e.code] };
  }
  // Single printable character -> send via text injection / clipboard
  if (e.key.length === 1) {
    return { text: e.key };
  }
  return null;
}
