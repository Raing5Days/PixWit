import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repository = new URL("../../", import.meta.url);
const issues = "https://github.com/Raing5Days/PixWit/issues";
const markdownFiles = execFileSync("git", ["ls-files", "-z", "--", "*.md"], {
  cwd: fileURLToPath(repository),
  encoding: "utf8",
}).split("\0").filter((path) => path && existsSync(new URL(path, repository)));

function read(path) {
  return readFileSync(new URL(path, repository), "utf8");
}

test("the retired project board is absent", () => {
  assert.equal(existsSync(new URL("KANBAN.md", repository)), false);
});

test("documentation and contributor instructions have no retired board references", () => {
  for (const path of markdownFiles) {
    assert.doesNotMatch(read(path), /KANBAN\.md/i, path);
  }
});

test("the READMEs link to Issues and retain every deferred work item", () => {
  for (const path of ["README.md", "README_EN.md"]) {
    const content = read(path);
    assert.ok(content.includes(`](${issues})`), `${path} needs the Issues entry point`);
    for (const number of [5, 19, 22, 37, 43]) {
      assert.ok(content.includes(`](${issues}/${number})`), `${path} needs issue #${number}`);
    }
  }
});

test("the retired VitePress documentation site is absent", () => {
  for (const retired of [
    "README_WEB.md",
    "package.json",
    "package-lock.json",
    "docs/.vitepress",
    "docs/index.md",
    "docs/download.md",
    "docs/guide",
    "docs/public",
  ]) {
    assert.equal(existsSync(new URL(retired, repository)), false, `${retired} should be removed`);
  }
  for (const path of markdownFiles) {
    assert.doesNotMatch(read(path), /README_WEB\.md/i, path);
  }
  for (const path of ["README.md", "README_EN.md", ".github/workflows/ci.yml"]) {
    assert.doesNotMatch(read(path), /vitepress/i, path);
  }
});
