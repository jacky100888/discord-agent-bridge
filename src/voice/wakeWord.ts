function normalize(s: string) {
  return s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}]/gu, "");
}
export function matchWake(transcript: string, wakeWords: string[]) {
  // Keep original UTF-16 offsets so punctuation and case inside the question survive.
  let text = "",
    offset = 0;
  const starts: number[] = [],
    ends: number[] = [];
  for (const char of transcript) {
    const part = normalize(char);
    for (let i = 0; i < part.length; i++) {
      starts.push(offset);
      ends.push(offset + char.length);
    }
    offset += char.length;
    text += part;
  }
  const head = text.replace(/^(?:欸|誒|嘿|嗨|哈囉|hey|hi|hello|那個|請問|好|嗯|喔|啊)+/u, "");
  const tail = head.replace(/[啊呀嗎呢吧喔]+$/u, "");
  const words = wakeWords
    .map(normalize)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const first = words.find((w) => head.startsWith(w));
  if (first) {
    const rest = transcript
      .slice(ends[text.length - head.length + first.length - 1])
      .replace(/^[\s\p{P}]+/u, "")
      .trim();
    return { matched: true, content: /^[啊呀嗎呢吧喔]*$/u.test(normalize(rest)) ? "" : rest };
  }
  const last = words.find((w) => tail.endsWith(w));
  if (last)
    return {
      matched: true,
      content: transcript
        .slice(0, starts[text.length - head.length + tail.length - last.length])
        .replace(/[\s\p{P}]+$/u, "")
        .trim(),
    };
  return { matched: false, content: "" };
}
