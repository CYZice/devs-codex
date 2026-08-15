import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  assertAllowedPath,
  assertAllowedPathOrExactRoot,
  expandHomePath,
  resolveAllowedPath,
} from "./roots.js";

const home = homedir();

assert.equal(expandHomePath("~"), home);
assert.equal(expandHomePath("~/personal/devspace"), resolve(home, "personal", "devspace"));
assert.equal(expandHomePath("~user/project"), "~user/project");
assert.equal(expandHomePath("$HOME/project"), "$HOME/project");

assert.equal(
  assertAllowedPath("~/personal/devspace", [join(home, "personal")]),
  resolve(home, "personal", "devspace"),
);

assert.equal(
  assertAllowedPath("~/personal/devspace", ["~/personal"]),
  resolve(home, "personal", "devspace"),
);

assert.equal(
  resolveAllowedPath("~/file.txt", "/workspace", ["/workspace"]),
  resolve("/workspace", "~/file.txt"),
);

const exactProject = resolve(home, "codex-project");
assert.equal(
  assertAllowedPathOrExactRoot(exactProject, [], [exactProject]),
  exactProject,
);
assert.throws(
  () => assertAllowedPathOrExactRoot(resolve(exactProject, "nested"), [], [exactProject]),
  /not an exact trusted project root/,
);
assert.throws(
  () => assertAllowedPathOrExactRoot(resolve(exactProject, ".."), [], [exactProject]),
  /not an exact trusted project root/,
);

if (process.platform === "win32") {
  assert.throws(
    () => assertAllowedPath("C:\\Users\\Administrator", ["G:\\Projects\\Dev\\Github\\devspace"]),
    /Path is outside allowed roots/,
  );
}
