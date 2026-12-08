const FENCE = /^\s*```/;
const ALIGNED_RULE = /^:?-{3,}:?$/;

function splitCells(line: string): string[] {
  let raw = line.trim();
  if (raw.startsWith("|")) raw = raw.slice(1);
  if (raw.endsWith("|")) raw = raw.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\\" && raw[i + 1] === "|") {
      current += "|";
      i++;
      continue;
    }
    if (raw[i] === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += raw[i];
  }
  cells.push(current.trim());
  return cells;
}

function isSeparator(line: string): boolean {
  const cells = splitCells(line);
  return cells.length >= 2 && cells.every((cell) => ALIGNED_RULE.test(cell));
}

function isRow(line: string): boolean {
  return line.includes("|") && splitCells(line).length >= 2 && !isSeparator(line);
}

function bold(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("**") && trimmed.endsWith("**") && trimmed.length >= 4) return trimmed;
  return `**${trimmed}**`;
}

function renderTable(header: string[], rows: string[][]): string[] {
  const lines: string[] = [];
  for (const row of rows) {
    const block: string[] = [];
    const title = (row[0] ?? "").trim();
    if (title) block.push(bold(title));
    const width = Math.max(header.length, row.length);
    for (let column = 1; column < width; column++) {
      const value = (row[column] ?? "").trim();
      if (!value) continue;
      const label = (header[column] ?? "").trim();
      block.push(label ? `${bold(label)}：${value}` : value);
    }
    if (block.length === 0) continue;
    if (lines.length) lines.push("");
    lines.push(...block);
  }
  return lines;
}

/**
 * Discord shows **bold**, *italic*, `__underline__`, `code` and `#` headings.
 * It does not render Markdown tables, so those become one block per row.
 * Fenced code is left as written.
 */
export function toDiscordDisplay(text: string): string {
  if (!text.includes("|")) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  let inFence = false;
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (FENCE.test(line)) {
      inFence = !inFence;
      out.push(line);
      index++;
      continue;
    }
    if (!inFence && isRow(line) && index + 1 < lines.length && isSeparator(lines[index + 1])) {
      const header = splitCells(line);
      let cursor = index + 2;
      const rows: string[][] = [];
      while (cursor < lines.length && lines[cursor].trim() !== "" && isRow(lines[cursor])) {
        rows.push(splitCells(lines[cursor]));
        cursor++;
      }
      if (rows.length === 0) {
        out.push(line);
        index++;
        continue;
      }
      const rendered = renderTable(header, rows);
      if (out.length > 0 && out[out.length - 1] !== "") out.push("");
      out.push(...rendered);
      if (cursor < lines.length && lines[cursor] !== "" && out[out.length - 1] !== "") out.push("");
      index = cursor;
      continue;
    }
    out.push(line);
    index++;
  }

  return out.join("\n");
}
