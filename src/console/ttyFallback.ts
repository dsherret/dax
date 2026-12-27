import * as fs from "node:fs";
import * as tty from "node:tty";
import process from "node:process";

/** A stdin-shaped handle backed by `/dev/tty` (Unix) or `\\.\CONIN$`
 * (Windows), so prompts can read keystrokes from the controlling
 * terminal even when the process's stdin is a pipe.
 *
 * Mirrors fzf / vim / `git commit`'s behavior of bypassing stdin and
 * reading the user's actual terminal directly. */
export interface TtyStdin {
  read(p: Uint8Array, options?: { signal?: AbortSignal }): Promise<number | null>;
  setRaw(mode: boolean): void;
}

/** Whether a controlling terminal is reachable via `/dev/tty` / `CONIN$`. */
export function hasFallbackTty(): boolean {
  return tryOpen() != null;
}

/** Lazily-opened stdin bound to the controlling terminal. Throws on
 * use if no controlling terminal is available — guard with
 * {@link hasFallbackTty} first. */
export const ttyStdin: TtyStdin = {
  read(p: Uint8Array, options?: { signal?: AbortSignal }): Promise<number | null> {
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }
    const handle = tryOpen();
    if (handle == null) return Promise.reject(new Error("No controlling terminal available."));
    return readTty(handle.stream, p, signal);
  },
  setRaw(mode: boolean): void {
    const handle = tryOpen();
    if (handle == null) return;
    handle.stream.setRawMode(mode);
  },
};

/** @internal */
export type TtyReadable = Pick<
  tty.ReadStream,
  "read" | "unshift" | "on" | "off" | "pause" | "ref" | "unref" | "readableEnded" | "destroyed"
>;

// reads directly from the tty.ReadStream in paused mode by listening for a
// single `readable` event and detaching afterwards. Same pattern @david/shell
// uses for stdin: leaves the stream in a clean, handoff-able state, and is
// cleanly abortable — aborting just removes the listener, with no read syscall
// left outstanding to steal a byte from the next reader.
/** @internal */
export function readTty(stream: TtyReadable, p: Uint8Array, signal?: AbortSignal): Promise<number | null> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  if (stream.readableEnded || stream.destroyed) {
    return Promise.resolve(null);
  }
  return new Promise<number | null>((resolve, reject) => {
    let settled = false;
    const onReadable = () => {
      if (settled) return;
      const chunk = stream.read() as Uint8Array | null;
      if (settled || chunk === null) return; // nothing buffered yet; wait for the next event
      settled = true;
      cleanup();
      const len = Math.min(chunk.length, p.length);
      p.set(chunk.subarray(0, len));
      // put any bytes we didn't consume back into the stream rather than a
      // private buffer, so the next reader still sees them.
      if (chunk.length > len) stream.unshift(chunk.subarray(len));
      resolve(len);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal!.reason);
    };
    const cleanup = () => {
      stream.off("readable", onReadable);
      stream.off("end", onEnd);
      stream.off("close", onEnd);
      stream.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
      stream.pause();
      stream.unref();
    };

    stream.ref();
    stream.on("readable", onReadable);
    stream.on("end", onEnd);
    stream.on("close", onEnd);
    stream.on("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    // data may already be buffered, so attempt a read right away.
    onReadable();
  });
}

interface OpenedTty {
  fd: number;
  stream: tty.ReadStream;
}

// undefined = not yet attempted; null = attempted and failed
let cached: OpenedTty | null | undefined;

function tryOpen(): OpenedTty | null {
  if (cached !== undefined) return cached;
  let fd: number | undefined;
  let stream: tty.ReadStream | undefined;
  try {
    const path = process.platform === "win32" ? "\\\\.\\CONIN$" : "/dev/tty";
    // r+ rather than r — setRawMode needs the fd to support tcsetattr,
    // and on some platforms that's only granted when opened for writing too.
    fd = fs.openSync(path, "r+");
    stream = new tty.ReadStream(fd);
    // keep the cached tty handle from pinning the event loop between prompts
    stream.pause();
    stream.unref();
    cached = { fd, stream };
  } catch {
    if (stream != null) {
      try {
        stream.destroy();
      } catch {
        // ignore
      }
    } else if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    cached = null;
  }
  return cached;
}
