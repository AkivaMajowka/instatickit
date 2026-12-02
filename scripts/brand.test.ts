import { describe, expect, test } from "bun:test";
import { $ } from "bun";
import { readFileSync } from "node:fs";

/** A product name we moved away from must not creep back in, say through an old branch. See scripts/rename-product.ts. */
describe("the product name", () => {
  test("no previous name appears outside docs/history", async () => {
    const root = (await $`git rev-parse --show-toplevel`.text()).trim();
    const brand = JSON.parse(readFileSync(`${root}/brand.json`, "utf8")) as { name: string; previousNames: string[] };
    const found: string[] = [];
    for (const name of brand.previousNames) {
      const hits = (await $`git -C ${root} grep -n -F ${name} -- . :!docs/history :!brand.json`.nothrow().text())
        .split("\n")
        .filter((line) => line && !line.includes("history/"));
      found.push(...hits);
    }
    expect(found).toEqual([]);
  });

  test("no previous name is split across a line break", async () => {
    const root = (await $`git rev-parse --show-toplevel`.text()).trim();
    const brand = JSON.parse(readFileSync(`${root}/brand.json`, "utf8")) as { previousNames: string[] };
    const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // "Old\n  Name", also inside a comment block ("Old\n * Name", "// Name", "# Name").
    const patterns = brand.previousNames
      .filter((name) => name.includes(" "))
      .map((name) => new RegExp(name.split(" ").map(escape).join("[ \\t]*\\n[ \\t]*(?:\\*|//|#)?[ \\t]*"), "g"));
    const files = (await $`git -C ${root} ls-files`.text())
      .split("\n")
      .filter((file) => file && file !== "brand.json" && !file.startsWith("docs/history/") && !/\.(png|jpe?g|gif|ico|webp|woff2?|lock|lockb)$/.test(file));
    const found: string[] = [];
    for (const file of files) {
      let text: string;
      try {
        text = readFileSync(`${root}/${file}`, "utf8");
      } catch {
        continue;
      }
      for (const pattern of patterns) {
        for (const match of text.matchAll(pattern)) {
          if (match[0].includes("\n")) found.push(`${file}: ${JSON.stringify(match[0])}`);
        }
      }
    }
    expect(found).toEqual([]);
  });
});
