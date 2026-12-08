import { describe, expect, it } from "vitest";
import { toDiscordDisplay } from "./discordMarkdown.js";

const comparison = [
  "一、比例還是金額？",
  "",
  "| 寫法 | 優點 | 缺點 |",
  "|---|---|---|",
  "| 寫金額（3.7 萬 / 2 萬） | 看起來很清楚 | 利率一調整、提前還款或換貸，數字就對不上；乙方少繳一個月，就可能被說成違約 |",
  "| 寫比例（約 65%：35%） | 不受房貸金額變動影響，比較有彈性 | 要配合實際繳款紀錄 |",
].join("\n");

describe("toDiscordDisplay", () => {
  it("turns a comparison table into one block per row", () => {
    expect(toDiscordDisplay(comparison)).toBe(
      [
        "一、比例還是金額？",
        "",
        "**寫金額（3.7 萬 / 2 萬）**",
        "**優點**：看起來很清楚",
        "**缺點**：利率一調整、提前還款或換貸，數字就對不上；乙方少繳一個月，就可能被說成違約",
        "",
        "**寫比例（約 65%：35%）**",
        "**優點**：不受房貸金額變動影響，比較有彈性",
        "**缺點**：要配合實際繳款紀錄",
      ].join("\n"),
    );
  });

  it("leaves Discord markdown and fenced code alone", () => {
    const text = ["# 標題", "", "**重點** 與 `程式碼`", "", "```", "| 不是 | 表格 |", "|---|---|", "```"].join("\n");
    expect(toDiscordDisplay(text)).toBe(text);
  });

  it("keeps a pipe in ordinary prose", () => {
    expect(toDiscordDisplay("選擇 A | B，不用表格。")).toBe("選擇 A | B，不用表格。");
  });

  it("accepts alignment markers and escaped pipes", () => {
    const text = ["項目 | 說明", "|:---|:---|", "租金 | 3 萬 \\| 含管理費"].join("\n");
    expect(toDiscordDisplay(text)).toBe(["**租金**", "**說明**：3 萬 | 含管理費"].join("\n"));
  });
});
