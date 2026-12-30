import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync} from "node:fs";
import {join, posix} from "node:path";
import {tmpdir} from "node:os";
import test from "node:test";

test("clean component checkout, drift detection, idempotence and no symlink writes", t => {
  const dir = mkdtempSync(join(tmpdir(), "fairy-ui-"));
  t.after(() => rmSync(dir, {recursive: true}));
  mkdirSync(join(dir, "tools"));
  copyFileSync(new URL("shared.mjs", import.meta.url), join(dir, "tools/shared.mjs"));
  cpSync(new URL("../packages", import.meta.url), join(dir, "packages"), {recursive: true});
  for (const app of ["chat", "web-frontend"]) {
    for (const pkg of ["ui", "contracts"]) {
      const part = `${app}/packages/${pkg}`;
      mkdirSync(join(dir, part), {recursive: true});
      copyFileSync(new URL(`../${part}/package.json`, import.meta.url), join(dir, part, "package.json"));
    }
  }
  const run = (mode, status, ...args) => {
    const child = spawnSync(process.execPath, ["tools/shared.mjs", mode, ...args], {cwd: dir});
    assert.equal(child.status, status, child.stderr.toString());
    return child.stdout.toString();
  };
  const output = join(dir, "chat/packages/ui/colors.css");
  const source = join(dir, "packages/ui/colors.css");
  for (const app of ["chat", "web-frontend"]) {
    const expected = new Set(["tools/shared.mjs"]);
    for (const pkg of ["ui", "contracts"]) {
      const manifest = JSON.parse(readFileSync(join(dir, app, "packages", pkg, "package.json"), "utf8"));
      for (const file of Object.values(manifest.exports)) expected.add(posix.join("packages", pkg, file));
    }
    assert.deepEqual(JSON.parse(run("inputs", 0, app)).sort(), [...expected].sort(), app);
  }
  assert.throws(() => statSync(output), {code: "ENOENT"});
  run("check", 1);
  run("sync", 0, "chat");
  run("check", 0, "chat");
  run("check", 1);
  run("sync", 0); run("check", 0);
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
