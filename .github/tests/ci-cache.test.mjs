import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const repository = new URL("../../", import.meta.url);
const workflow = readFileSync(new URL(".github/workflows/ci.yml", repository), "utf8").replace(/\r\n/g, "\n");

function stepNamed(name) {
  const start = workflow.indexOf(`      - name: ${name}\n`);
  assert.notEqual(start, -1, `Missing workflow step ${name}`);
  const end = workflow.indexOf("\n      - name:", start + 1);
  return workflow.slice(start, end === -1 ? undefined : end);
}

function cacheSettingLines(name) {
  const cache = stepNamed("Cache Rust builds");
  const setting = cache.match(new RegExp(`^          ${name}: (.+)$`, "m"));
  assert.ok(setting, `Missing Rust cache setting ${name}`);
  if (setting[1].trim() !== "|") return [setting[1].trim()];
  const remaining = cache.slice(setting.index + setting[0].length);
  const block = remaining.match(/^\r?\n((?: {12}[^\r\n]+\r?\n?)+)/);
  assert.ok(block, `Empty Rust cache setting ${name}`);
  return block[1].trim().split(/\r?\n/).map((line) => line.trim());
}

test("default-branch pushes populate a cache that later pull requests can restore", () => {
  const triggers = workflow.slice(workflow.indexOf("\non:\n"), workflow.indexOf("\npermissions:"));
  assert.match(triggers, /\n  push:\n    branches:\n      - perf\/optimization\n/);
  assert.match(triggers, /\n  pull_request:\n    branches:\n      - perf\/optimization\n/);
  assert.match(triggers, /\n  workflow_dispatch:/);
});

test("rust-cache metadata uses only Cargo workspaces present in a fresh checkout", () => {
  const workspaces = cacheSettingLines("workspaces");
  assert.deepEqual(workspaces, ["app/ext/pixwit-native"]);
  for (const workspace of workspaces) {
    assert.ok(existsSync(new URL(`${workspace}/Cargo.toml`, repository)));
  }
});

test("NSH builds and generated lockfiles survive alongside the native crate cache", () => {
  const directories = cacheSettingLines("cache-directories");
  assert.ok(directories.includes("app/target"), "NSH 0.10.0 builds its runner in app/target");
  assert.ok(directories.includes("app/.nsh/rust"), "Keep the test workspace and resolved Cargo.lock");
  assert.ok(directories.includes("app/.nsh/rust-describe"), "Keep the check workspace and resolved Cargo.lock");
  assert.deepEqual(cacheSettingLines("cache-all-crates"), ["true"]);
  const cache = stepNamed("Cache Rust builds");
  assert.match(cache, /uses: Swatinem\/rust-cache@v2/);
  assert.doesNotMatch(cache, /^\s+cache-targets: false$/m);
});

test("changing the NSH version invalidates generated build caches", () => {
  const install = workflow.match(/- name: Install NSH (\d+\.\d+\.\d+)/);
  assert.ok(install);
  const prefix = cacheSettingLines("prefix-key")[0];
  assert.ok(prefix.includes(`nsh-${install[1]}`));
  assert.notEqual(prefix, "v0-rust", "Do not restore the old incomplete cache as a full match");
});

test("cache changes retain all headless checks and run the cache regression tests", () => {
  assert.match(stepNamed("Check CI cache configuration"), /run: node --test \.github\/tests\/ci-cache\.test\.mjs/);
  assert.match(stepNamed("Check NSH types and contracts"), /run: nsh check/);
  const tests = stepNamed("Run NSH and native tests");
  assert.ok(tests.indexOf("New-Item -ItemType Directory") < tests.indexOf("nsh test --junit"));
  assert.match(tests, /nsh test --junit \.\.\/test-results\/nsh\.xml/);
  assert.match(stepNamed("Run native crate tests directly"), /cargo \+1\.100\.1 test --locked/);
});
