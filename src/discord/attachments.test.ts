import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extractAttachments } from "./attachments.js";

const root = mkdtempSync(join(tmpdir(), "att-root-"));
const outside = mkdtempSync(join(tmpdir(), "att-out-"));
const img = join(root, "a.jpg");
writeFileSync(img, "x");
mkdirSync(join(root, "dir"));
writeFileSync(join(outside, "secret.txt"), "s");

describe("extractAttachments", () => {
  it("pulls marker lines into files and strips them", () => {
    const r = extractAttachments(`穿搭圖如下\n\n附件: ${img}`, [root]);
    expect(r.text).toBe("穿搭圖如下");
    expect(r.files).toEqual([{ attachment: img, name: "a.jpg" }]);
  });
  it("accepts full-width colon and backticks, dedupes", () => {
    const r = extractAttachments(`hi\n附件：\`${img}\`\n附件: ${img}`, [root]);
    expect(r.files).toHaveLength(1);
  });
  it("refuses files outside the roots and path traversal", () => {
    const r = extractAttachments(`x\n附件: ${root}/../${outside.split("/").pop()}/secret.txt`, [root]);
    expect(r.files).toHaveLength(0);
    expect(r.text).toContain("不在允許的資料夾");
  });
  it("notes missing files and directories", () => {
    const r = extractAttachments(`x\n附件: ${root}/nope.png\n附件: ${root}/dir`, [root]);
    expect(r.files).toHaveLength(0);
    expect(r.text).toContain("nope.png 找不到");
    expect(r.text).toContain("dir 不是檔案");
  });
  it("ignores markers inside code fences", () => {
    const r = extractAttachments("```\n附件: " + img + "\n```", [root]);
    expect(r.files).toHaveLength(0);
    expect(r.text).toContain("附件:");
  });
});
