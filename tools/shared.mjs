import {lstatSync, readFileSync, renameSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const [action, selected, ...extra] = process.argv.slice(2);
const consumers = ["chat", "web-frontend"];
if (!["sync", "check", "inputs"].includes(action) || extra.length ||
    (selected !== undefined && !consumers.includes(selected))) {
  throw Error("Usage: node tools/shared.mjs sync|check|inputs [chat|web-frontend]");
}

const inputs = new Set(["tools/shared.mjs"]);

// Only exported package files enter a component build context. No recursive copies.
for (const app of selected ? [selected] : consumers) {
  for (const pkg of ["ui", "contracts"]) {
    const dir = join(root, app, "packages", pkg);
    for (const parent of [join(root, app), join(root, app, "packages"), dir]) {
      if (!lstatSync(parent).isDirectory()) throw Error(`Unsafe output directory: ${parent}`);
    }
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    for (const file of Object.values(manifest.exports)) {
      if (!/^[.][/][a-zA-Z0-9_-]+[.](ts|svelte|css)$/.test(file)) throw Error(`Unexpected export: ${file}`);
      const source = join(root, "packages", pkg, file);
      const target = join(dir, file);
      if (!lstatSync(source).isFile()) throw Error(`Not a shared source file: ${source}`);
      if (action === "inputs") {
        inputs.add(`packages/${pkg}/${file.slice(2)}`);
        continue;
      }
      const contents = readFileSync(source);
      const existing = lstatSync(target, {throwIfNoEntry: false});
      if (existing && !existing.isFile()) throw Error(`Not a regular file: ${target}`);
      if (existing && readFileSync(target).equals(contents)) continue;
      if (action === "check") throw Error(`Missing or stale ${target}; run node tools/shared.mjs sync`);
      const temporary = `${target}.${process.pid}.tmp`;
      writeFileSync(temporary, contents, {flag: "wx", mode: 0o644});
      renameSync(temporary, target);
    }
  }
}
if (action === "inputs") console.log(JSON.stringify([...inputs]));
