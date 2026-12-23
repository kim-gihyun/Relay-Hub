/** Keeps the start and the end of a text that is too long: conclusions usually sit at the end. */
export function clipMiddle(text, maxLen, hint = '') {
  const full = String(text || '').trim();
  if (full.length <= maxLen) return full;
  const head = Math.floor(maxLen * 0.55);
  const tail = maxLen - head;
  const left = full.length - head - tail;
  return `${full.slice(0, head).trimEnd()}\n\n[… ${left} characters left out${hint ? `; ${hint}` : ''} …]\n\n${full.slice(-tail).trimStart()}`;
}

/**
 * Fits texts (oldest first) into one budget. The newest are kept whole as far as possible,
 * because that is what the next agent continues from; older ones are clipped, then dropped.
 */
export function fitToBudget(items, { total = 48000, newest = 24000, older = 6000 } = {}) {
  const kept = [];
  let room = total;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const recent = items.length - 1 - i < 2;
    const cap = Math.min(room, recent ? newest : older);
    if (cap < 200) break;
    const text = clipMiddle(items[i].text, cap, items[i].hint);
    room -= text.length;
    kept.unshift({ ...items[i], text });
  }
  return { kept, dropped: items.length - kept.length };
}
