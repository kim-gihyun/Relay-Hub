// Small differences between the systems and browsers the window runs in.
export const IS_MAC = /Mac/i.test(navigator.platform);
export const COPY_KEYS = IS_MAC ? '⌘C' : 'Ctrl+C';

/**
 * Enter pressed to finish a Korean, Japanese or Chinese word, not to send. Safari's engine can
 * report isComposing too early, so its key code for such keys (229) counts as well.
 */
export const isComposingKey = (event) => event.isComposing || event.keyCode === 229;
