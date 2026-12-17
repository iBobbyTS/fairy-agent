import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import test from "node:test";

test("clean component checkout, drift detection, idempotence and no symlink writes", t => {
  const dir = mkdtempSync(join(tmpdir(), "fairy-ui-"));
  t.after(() => rmSync(dir, {recursive: true}));
  for (const part of ["tools", "packages/ui", "memory/packages/ui"]) mkdirSync(join(dir, part), {recursive: true});
  for (const file of ["tools/shared.mjs", "memory/packages/ui/package.json", "packages/ui/colors.css"]) {
    copyFileSync(new URL("../" + file, import.meta.url), join(dir, file));
  }
  const run = (mode, status) => {
    const child = spawnSync(process.execPath, ["tools/shared.mjs", mode, "memory"], {cwd: dir});
    assert.equal(child.status, status, child.stderr.toString());
  };
  const output = join(dir, "memory/packages/ui/colors.css");
  const source = join(dir, "packages/ui/colors.css");
  run("check", 1); run("sync", 0); run("check", 0);
  const inode = statSync(output).ino;
  run("sync", 0);
  assert.equal(statSync(output).ino, inode);
  writeFileSync(source, "updated");
  run("check", 1); run("sync", 0);
  assert.equal(readFileSync(output, "utf8"), "updated");
  rmSync(output); symlinkSync(source, output);
  run("sync", 1);
  assert.equal(readFileSync(source, "utf8"), "updated");
});
