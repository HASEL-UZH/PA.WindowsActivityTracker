import { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Result } from "get-windows";

/**
 * Path of the helper built by scripts/build-macos-helper.mjs. Electron does not redirect spawn()
 * into app.asar.unpacked, so the packaged path is rewritten here.
 */
export const HELPER_PATH = path
  .join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "active-window")
  .replace(/app\.asar([\\/])/, "app.asar.unpacked$1");

/**
 * Minimum time between helper restarts caused by a missing permission. macOS can cache permission
 * state inside a running process, so a permission granted while the helper runs may only take effect
 * in a new process. Restarting at most this often keeps that working without spawning a process per
 * query, which is what leaks WindowServer ports.
 */
export const PERMISSION_RESTART_INTERVAL_MS = 30_000;

type Options = {
  accessibilityPermission: boolean;
  screenRecordingPermission: boolean;
  timeout: number;
};

type PendingRequest = {
  resolve: (line: string) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

/**
 * Talks to one long-lived helper process instead of spawning a new process for every query.
 *
 * On recent macOS versions WindowServer leaks a mach port for every short-lived process that lists
 * windows. get-windows spawns one process per activeWindow() call, so polling it every second
 * eventually exhausts WindowServer's ports, the kernel kills WindowServer and the user is logged out.
 */
export class MacOSActiveWindowHelper {
  private child: ChildProcessWithoutNullStreams | undefined;
  private buffer = "";
  private pending: PendingRequest | undefined;
  private spawnFailed = false;
  private lastPermissionRestart = 0;

  /**
   * @param options Same permission and timeout options as get-windows' activeWindow().
   * @param binaryPath Helper executable; overridable for tests.
   */
  constructor(
    private readonly options: Options,
    private readonly binaryPath: string = HELPER_PATH
  ) {}

  static isAvailable(): boolean {
    return process.platform === "darwin" && existsSync(HELPER_PATH);
  }

  /** False once the helper could not be started (for example, a missing or wrong-architecture binary). */
  get isUsable(): boolean {
    return !this.spawnFailed;
  }

  /** Process id of the running helper, if any. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** Resolves with the same shape as get-windows' activeWindow(), or rejects like it does. */
  async activeWindow(): Promise<Result | undefined> {
    if (this.pending) {
      throw new Error("An active window query is already running");
    }

    const child = this.ensureStarted();
    const line = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = undefined;
        // A hung helper is replaced on the next query, like get-windows' timeout killed the process.
        this.kill();
        reject(new Error(`Active window helper timed out after ${this.options.timeout}ms`));
      }, this.options.timeout);
      this.pending = { resolve, reject, timer };
      child.stdin.write("\n");
    });

    const result = JSON.parse(line);
    if (result && typeof result.error === "string") {
      const now = Date.now();
      if (now - this.lastPermissionRestart >= PERMISSION_RESTART_INTERVAL_MS) {
        this.lastPermissionRestart = now;
        this.kill();
      }
      throw new Error(result.error);
    }
    return result ?? undefined;
  }

  stop(): void {
    this.settle(new Error("Active window helper stopped"));
    this.kill();
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.child) {
      return this.child;
    }

    const args: string[] = [];
    if (!this.options.accessibilityPermission) args.push("--no-accessibility-permission");
    if (!this.options.screenRecordingPermission) args.push("--no-screen-recording-permission");

    const child = spawn(this.binaryPath, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    this.buffer = "";

    child.stdout.setEncoding("utf8");
    // Events from a helper that was already replaced (killed after a timeout or permission error)
    // must not settle the request sent to its successor.
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.buffer += chunk;
      let newline: number;
      while ((newline = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        this.settle(undefined, line);
      }
    });
    child.stderr.on("data", (chunk) => console.error(`active-window helper: ${chunk}`));
    // Writing to a helper that just exited emits EPIPE here; the exit handler reports it.
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => {
      if (this.child !== child) return;
      this.child = undefined;
      if (!child.pid) this.spawnFailed = true;
      this.settle(error);
    });
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.settle(new Error(`Active window helper exited (code ${code}, signal ${signal})`));
    });

    return child;
  }

  private settle(error?: Error, line?: string): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(line ?? "null");
  }

  private kill(): void {
    const child = this.child;
    this.child = undefined;
    if (child) {
      child.stdin.end();
      child.kill();
    }
  }
}
