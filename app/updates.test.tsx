import { expect, open, test } from "nsh/test";
import type { AppUpdate } from "nsh/updater";

function pendingCheck() {
  let finish = (_value: AppUpdate | null) => {};
  let fail = (_error: Error) => {};
  let calls = 0;
  return {
    check() {
      calls++;
      return new Promise<AppUpdate | null>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
    },
    calls: () => calls,
    finish: (value: AppUpdate | null = null) => finish(value),
    fail: () => fail(new Error("Update service unavailable")),
  };
}

const baseNativeStubs = {
  "PixWitCore.focusUpdateWindow": () => false,
};

test("update check blocks repeated presses across settings remounts and shows inline up-to-date status", async () => {
  const check = pendingCheck();
  let prompts = 0;
  const app = await open("./tests/SettingsUpdateHarness.tsx", {
    platform: "windows",
    modules: {
      "nsh/updater": {
        checkForUpdate: check.check,
        promptForUpdate: () => {
          prompts++;
        },
        shellInfo: { version: "2.1.8", build: 3, nshVersion: "0.11.0", packages: false },
      },
      "pixwit-native": baseNativeStubs,
    },
  });
  await app.press("settings-open");
  expect(app.texts()).toContain("v2.1.8");
  const first = app.press("settings-check-update");
  await app.waitUntil(() => check.calls() === 1);
  expect(app.enabled("settings-check-update")).toBe(false);
  expect(app.texts()).toContain("正在检查…");
  await expect(app.press("settings-check-update")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });

  const close = app.press("settings-close");
  await app.waitUntil(() => !app.shows("settings-check-update"));
  const reopen = app.press("settings-open");
  await app.waitUntil(() => app.shows("settings-check-update"));
  expect(app.enabled("settings-check-update")).toBe(false);
  expect(check.calls()).toBe(1);

  check.finish(null);
  await Promise.all([first, close, reopen]);
  await app.waitUntil(() => app.enabled("settings-check-update"));
  expect(app.texts()).toContain("检查更新");
  expect(app.texts()).toContain("当前已是最新版本（v2.1.8）");
  expect(prompts).toBe(0);

  const retry = app.press("settings-check-update");
  await app.waitUntil(() => check.calls() === 2);
  check.finish(null);
  await retry;
  await app.waitUntil(() => app.enabled("settings-check-update"));
});

test("update check opens native progress prompt when a newer version is available", async () => {
  const check = pendingCheck();
  let prompts = 0;
  const app = await open("./tests/SettingsUpdateHarness.tsx", {
    platform: "windows",
    modules: {
      "nsh/updater": {
        checkForUpdate: check.check,
        promptForUpdate: async () => {
          prompts++;
        },
      },
      "pixwit-native": baseNativeStubs,
    },
  });
  await app.press("settings-open");
  const run = app.press("settings-check-update");
  await app.waitUntil(() => check.calls() === 1);
  check.finish({ version: "2.1.9", url: "", canInstall: true, shell: false });
  await run;
  await app.waitUntil(() => app.enabled("settings-check-update"));
  expect(prompts).toBe(1);
  expect(app.texts()).toContain("发现新版本 v2.1.9，已打开更新窗口");
});

test("update check clears stale status banner if promptForUpdate rejects", async () => {
  const check = pendingCheck();
  const app = await open("./tests/SettingsUpdateHarness.tsx", {
    platform: "windows",
    modules: {
      "nsh/updater": {
        checkForUpdate: check.check,
        promptForUpdate: async () => {
          throw new Error("Failed to open native updater");
        },
      },
      "pixwit-native": baseNativeStubs,
    },
  });
  await app.press("settings-open");
  const run = app.press("settings-check-update");
  await app.waitUntil(() => check.calls() === 1);
  check.finish({ version: "2.1.9", url: "", canInstall: true, shell: false });
  await run;
  await app.waitFor("无法检查更新，请稍后重试");
  expect(app.texts()).not.toContain("发现新版本 v2.1.9，已打开更新窗口");
  await app.waitUntil(() => app.enabled("settings-check-update"));
});

test("update check releases its state after an unexpected rejection", async () => {
  const check = pendingCheck();
  const app = await open("./tests/SettingsUpdateHarness.tsx", {
    platform: "windows",
    modules: {
      "nsh/updater": {
        checkForUpdate: check.check,
        promptForUpdate: () => {},
      },
      "pixwit-native": baseNativeStubs,
    },
  });
  await app.press("settings-open");
  const first = app.press("settings-check-update");
  await app.waitUntil(() => check.calls() === 1);
  check.fail();
  await first;
  await app.waitFor("无法检查更新，请稍后重试");
  await app.waitUntil(() => app.enabled("settings-check-update"));

  const retry = app.press("settings-check-update");
  await app.waitUntil(() => check.calls() === 2);
  expect(app.texts()).not.toContain("无法检查更新，请稍后重试");
  check.finish(null);
  await retry;
  await app.waitUntil(() => app.enabled("settings-check-update"));
});

test("update check focuses an existing native updater without another request", async () => {
  let checks = 0;
  let prompts = 0;
  const app = await open("./tests/SettingsUpdateHarness.tsx", {
    platform: "windows",
    modules: {
      "nsh/updater": {
        checkForUpdate: () => {
          checks++;
          return Promise.resolve(null);
        },
        promptForUpdate: () => {
          prompts++;
        },
      },
      "pixwit-native": {
        "PixWitCore.focusUpdateWindow": () => true,
      },
    },
  });
  await app.press("settings-open");
  await app.press("settings-check-update");
  expect(checks).toBe(0);
  expect(prompts).toBe(0);
  await app.waitUntil(() => app.enabled("settings-check-update"));
});

test("update status reactively re-renders in English when locale switches after check", async () => {
  const check = pendingCheck();
  const app = await open("./tests/SettingsUpdateHarness.tsx", {
    platform: "windows",
    modules: {
      "nsh/updater": {
        checkForUpdate: check.check,
        promptForUpdate: () => {},
        shellInfo: { version: "2.1.8", build: 3, nshVersion: "0.11.0", packages: false },
      },
      "pixwit-native": baseNativeStubs,
    },
  });
  await app.press("settings-open");
  const run = app.press("settings-check-update");
  await app.waitUntil(() => check.calls() === 1);
  check.finish(null);
  await run;
  await app.waitUntil(() => app.enabled("settings-check-update"));
  expect(app.texts()).toContain("当前已是最新版本（v2.1.8）");

  await app.press("locale-en");
  await app.waitFor("You're up to date (v2.1.8)");
});
