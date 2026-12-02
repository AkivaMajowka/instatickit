#!/usr/bin/env bun
/**
 * Renames the product everywhere people see it, in one step:
 *
 *   bun scripts/rename-product.ts "New Name" [--slug new-name] [--dry-run]
 *
 * The current name and slug come from brand.json. Every tracked text file gets the new name,
 * except docs/history (the record of what happened, under the names of the time) and any
 * line that links into docs/history. brand.json is updated and keeps the old name in
 * `previousNames`, which a test checks never comes back.
 *
 * Internal identifiers are left alone on purpose: the `instatickit` package and image names,
 * the `instatickit-` Docker resources and the `INSTATICKIT_` settings. Renaming those would break every
 * existing install, and nobody sees them in the product.
 *
 * Safe by construction: it refuses to run with uncommitted changes (so `git checkout .`
 * undoes it completely) and refuses a name already used somewhere (which would make a
 * later rename ambiguous). Afterwards: `bun run typecheck && bun run test`, then review
 * the diff.
 */
import { $ } from "bun";
import { readFileSync, writeFileSync } from "node:fs";

type Brand = { name: string; slug: string; previousNames: string[] };

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const slugIndex = args.indexOf("--slug");
const newName = args.find((arg, index) => !arg.startsWith("--") && (slugIndex < 0 || index !== slugIndex + 1));
if (!newName) {
  console.error('Usage: bun scripts/rename-product.ts "New Name" [--slug new-name] [--dry-run]');
  process.exit(1);
}
const newSlug = slugIndex >= 0 ? args[slugIndex + 1]! : newName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const root = (await $`git rev-parse --show-toplevel`.text()).trim();
process.chdir(root);
const brand = JSON.parse(readFileSync("brand.json", "utf8")) as Brand;
if (brand.name === newName) {
  console.error(`The product is already called ${newName}.`);
  process.exit(1);
}
if (!/^[A-Za-z][A-Za-z0-9 ]{1,40}$/.test(newName) || !/^[a-z][a-z0-9-]{1,40}$/.test(newSlug)) {
  console.error("Use letters, digits and spaces for the name, and lowercase letters, digits and dashes for the slug.");
  process.exit(1);
}
if (!dryRun && (await $`git status --porcelain`.text()).trim()) {
  console.error("Commit or stash your changes first, so `git checkout .` can undo the rename.");
  process.exit(1);
}

const files = (await $`git ls-files`.text())
  .split("\n")
  .filter((file) => file && file !== "brand.json" && !file.startsWith("docs/history/") && !/\.(png|jpe?g|gif|ico|webp|woff2?|lock|lockb)$/.test(file) && file !== "bun.lock");

const clash = (await $`git grep -l -F ${newName}`.nothrow().text()).trim();
if (clash) {
  console.error(`"${newName}" already appears in:\n${clash}\nChoose a name that isn't used yet.`);
  process.exit(1);
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const namePattern = new RegExp(escape(brand.name), "g");
const slugPattern = new RegExp(`\\b${escape(brand.slug)}\\b`, "g");
let total = 0;
for (const file of files) {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  if (!text.includes(brand.name) && !text.includes(brand.slug)) continue;
  let count = 0;
  const next = text
    .split("\n")
    .map((line) => {
      // Links into docs/history keep their anchors, which use the old names.
      if (line.includes("history/")) return line;
      return line
        .replace(namePattern, () => (count++, newName))
        .replace(slugPattern, () => (count++, newSlug));
    })
    .join("\n");
  if (count === 0) continue;
  total += count;
  console.log(`${String(count).padStart(4)}  ${file}`);
  if (!dryRun) writeFileSync(file, next);
}

if (!dryRun) {
  const previousNames = [...new Set([...brand.previousNames, brand.name])];
  writeFileSync("brand.json", `${JSON.stringify({ name: newName, slug: newSlug, previousNames }, null, 2)}\n`);
}
console.log(`\n${dryRun ? "Would change" : "Changed"} ${total} places: ${brand.name} → ${newName} (${brand.slug} → ${newSlug}).`);
if (!dryRun) console.log("Next: bun run typecheck && bun run test, then review the diff. To undo: git checkout .");
