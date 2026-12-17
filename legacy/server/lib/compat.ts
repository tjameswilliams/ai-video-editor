import { spawn } from "child_process";
import type { Readable } from "stream";

/**
 * Collect all data from a Node.js Readable stream into a Buffer.
 */
export function collectStream(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

/**
 * Silently drain a stream so the child process doesn't block on a full pipe buffer.
 */
function drainStream(stream: Readable): void {
  stream.on("data", () => {});
  stream.on("error", () => {});
}

/**
 * Node-compatible process spawn wrapper.
 */
export function spawnProcess(cmd: string, args: string[]) {
  const proc = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });

  // A failed spawn (most commonly ENOENT - binary not installed) emits
  // "error" and never produces stderr, so without this every caller reports
  // an empty-stderr "exit code 1" that's indistinguishable from a real
  // failure of the tool. Capture the spawn error and append a readable
  // explanation to whatever stderr the callers collect.
  let spawnError: NodeJS.ErrnoException | null = null;
  proc.on("error", (err) => {
    spawnError = err;
  });
  const withSpawnError = (buf: Buffer): Buffer => {
    if (!spawnError) return buf;
    const explanation =
      spawnError.code === "ENOENT"
        ? `${cmd}: command not found - it is not installed or not on PATH`
        : `${cmd}: failed to start - ${spawnError.message}`;
    return Buffer.concat([buf, Buffer.from(`\n${explanation}\n`)]);
  };

  return {
    stdout: proc.stdout!,
    stderr: proc.stderr!,
    collectStdout: (): Promise<Buffer> => {
      drainStream(proc.stderr!);
      return collectStream(proc.stdout!);
    },
    collectStderr: (): Promise<Buffer> => {
      drainStream(proc.stdout!);
      return collectStream(proc.stderr!).then(withSpawnError);
    },
    collectBoth: (): Promise<{ stdout: Buffer; stderr: Buffer }> => {
      const stdoutP = collectStream(proc.stdout!);
      const stderrP = collectStream(proc.stderr!);
      return Promise.all([stdoutP, stderrP]).then(([stdout, stderr]) => ({
        stdout,
        stderr: withSpawnError(stderr),
      }));
    },
    exited: new Promise<number>((resolve) => {
      proc.on("close", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    }),
  };
}
