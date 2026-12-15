export function toSpeechText(reply: string, maxChars: number) {
  // Discard attachment directives without resolving model-supplied file paths.
  const text = reply
    .replace(/^\s*(?:（附件 .*沒有傳送）|(?:附件|attachment|attach)\s*[:：].*)$/gim, "")
    .replace(/(?:\x60{3}|~{3})[\s\S]*?(?:\x60{3}|~{3}|$)/g, "程式碼略過")
    .replace(/(?:https?:\/\/|www\.)[^\s<>，。！？、；）)]+/gi, "連結略過")
    .replace(/^\s*(?:[-+•]|\d+[.)、])\s*/gm, "")
    .replace(
      /[*_~#>|<\[\]\x60]|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|[\ufe0f\u20e3\p{Cf}]/gu,
      "",
    )
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const suffix = "後面先略過。";
  const prefix = chars.slice(0, maxChars - suffix.length).join("");
  return (prefix.match(/^.*[。！？.!?]/u)?.[0] ?? prefix) + suffix;
}

export function mostlyChinese(text: string) {
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const latin = text.match(/[A-Za-z]/g)?.length ?? 0;
  return han > 0 && han >= latin;
}
