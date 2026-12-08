import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";

/** Folders the agent may hand files from (OpenMausBot bot workspaces). */
export const DEFAULT_ATTACHMENT_ROOTS = [
  join(homedir(), ".openmausbot", "task-workspaces"),
  join(homedir(), ".openmausbot", "workspaces"),
];
/** Discord's upload cap for bots in a non-boosted server. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;

/** A line like `附件: /abs/path.jpg` (also `附件：`, `ATTACH:`). */
const MARKER = /^\s*(?:附件|attach(?:ment)?)\s*[:：]\s*(\/\S.*?)\s*$/i;

export interface ReplyFile {
  attachment: string;
  name: string;
}

export interface ExtractedAttachments {
  text: string;
  files: ReplyFile[];
}

function insideRoots(path: string, roots: string[]): boolean {
  return roots.some((root) => {
    let r = root;
    try {
      r = realpathSync(root);
    } catch {
      /* keep literal root */
    }
    return path === r || path.startsWith(r.endsWith(sep) ? r : r + sep);
  });
}

/**
 * Pull `附件: /path` lines out of an agent reply and turn them into Discord uploads.
 * Only regular files inside the allowed roots, ≤ 10 MB, at most 10, are attached;
 * anything refused leaves a short note in the text instead of silently vanishing.
 */
export function extractAttachments(
  text: string,
  roots: string[] = DEFAULT_ATTACHMENT_ROOTS,
): ExtractedAttachments {
  const files: ReplyFile[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  const kept: string[] = [];
  let inFence = false;

  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const m = inFence ? null : MARKER.exec(line);
    if (!m) {
      kept.push(line);
      continue;
    }
    const raw = m[1].replace(/^[`"'<]+|[`"'>]+$/g, "");
    const name = basename(raw);
    let real: string;
    try {
      real = realpathSync(raw);
    } catch {
      notes.push(`（附件 ${name} 找不到，沒有傳送）`);
      continue;
    }
    if (!insideRoots(real, roots)) {
      notes.push(`（附件 ${name} 不在允許的資料夾，沒有傳送）`);
      continue;
    }
    const st = statSync(real);
    if (!st.isFile()) {
      notes.push(`（附件 ${name} 不是檔案，沒有傳送）`);
      continue;
    }
    if (st.size > MAX_ATTACHMENT_BYTES) {
      notes.push(`（附件 ${name} 超過 10 MB，沒有傳送）`);
      continue;
    }
    if (seen.has(real)) continue;
    if (files.length >= MAX_ATTACHMENTS) {
      notes.push(`（附件 ${name} 超過一則 ${MAX_ATTACHMENTS} 個的上限，沒有傳送）`);
      continue;
    }
    seen.add(real);
    files.push({ attachment: real, name });
  }

  const body = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text: [body, ...notes].filter(Boolean).join("\n"), files };
}
