/// <reference types="node" />
import { expect, test } from "@jest/globals";
import { activeWindow } from "get-windows";
import { MacOSActiveWindowHelper } from "../MacOSActiveWindowHelper";

// The helper is only built on macOS (scripts/build-macos-helper.mjs).
const withHelper = MacOSActiveWindowHelper.isAvailable() ? test : test.skip;

// URL lookup (accessibilityPermission) is disabled so these tests do not send AppleScript to the
// browser concurrently with the get-windows tests, which makes those time out.
const options = { accessibilityPermission: false, screenRecordingPermission: true, timeout: 5000 };

withHelper("returns the same result shape as get-windows", async () => {
  const helper = new MacOSActiveWindowHelper(options);
  try {
    const [expected, actual] = [await activeWindow(options), await helper.activeWindow()];
    expect(actual === undefined).toBe(expected === undefined);
    if (expected && actual) {
      expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
      expect(actual.owner.name).toBe(expected.owner.name);
    }
  } finally {
    helper.stop();
  }
}, 15000);

withHelper("answers repeated queries from one long-lived process", async () => {
  const helper = new MacOSActiveWindowHelper(options);
  try {
    await helper.activeWindow();
    const pid = helper.pid;
    expect(pid).toBeDefined();
    for (let i = 0; i < 20; i++) {
      await helper.activeWindow();
    }
    expect(helper.pid).toBe(pid);
  } finally {
    helper.stop();
  }
});

withHelper("rejects on timeout and kills the hung helper", async () => {
  const helper = new MacOSActiveWindowHelper({ ...options, timeout: 1 });
  try {
    await expect(helper.activeWindow()).rejects.toThrow(/timed out/);
    expect(helper.pid).toBeUndefined();
  } finally {
    helper.stop();
  }
});

withHelper("stop() ends the helper process", async () => {
  const helper = new MacOSActiveWindowHelper(options);
  await helper.activeWindow();
  const pid = helper.pid!;
  helper.stop();
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(() => process.kill(pid, 0)).toThrow();
});

// The tests below use small shell scripts as fake helpers, so they run without the Swift build or
// any macOS permission.
const onUnix = process.platform === "win32" ? test.skip : test;

async function fakeHelper(body: string): Promise<string> {
  const { mkdtemp, writeFile, chmod } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(tmpdir(), "fake-active-window-"));
  const file = path.join(dir, "active-window");
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
  return file;
}

onUnix("restarts the helper after it dies", async () => {
  // Answers one request, then exits, like a crash.
  const helper = new MacOSActiveWindowHelper(options, await fakeHelper("read line; echo null"));
  try {
    await expect(helper.activeWindow()).resolves.toBeUndefined();
    const firstPid = helper.pid;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(helper.pid).toBeUndefined();
    await expect(helper.activeWindow()).resolves.toBeUndefined();
    expect(helper.pid).not.toBe(firstPid);
  } finally {
    helper.stop();
  }
});

onUnix("restarts at most once per interval when a permission is missing", async () => {
  const helper = new MacOSActiveWindowHelper(
    options,
    await fakeHelper(`while read line; do echo '{"error":"missing permission"}'; done`)
  );
  try {
    await expect(helper.activeWindow()).rejects.toThrow("missing permission");
    // The first permission error replaces the helper, so a new grant can take effect.
    expect(helper.pid).toBeUndefined();
    await expect(helper.activeWindow()).rejects.toThrow("missing permission");
    const pid = helper.pid;
    expect(pid).toBeDefined();
    // Within the interval, later errors keep the same process instead of spawning one per query.
    for (let i = 0; i < 5; i++) {
      await expect(helper.activeWindow()).rejects.toThrow("missing permission");
    }
    expect(helper.pid).toBe(pid);
  } finally {
    helper.stop();
  }
});
