import { assertEquals, assertRejects } from "@std/assert";
import { renderTextItems, stripAnsiCodes, type TextItem } from "@david/console-static-text";
import { Readable } from "node:stream";
import { alert } from "./alert.ts";
import { confirm, maybeConfirm } from "./confirm.ts";
import { maybeMultiSelect, multiSelect } from "./multiSelect.ts";
import { maybePrompt, prompt } from "./prompt.ts";
import { maybeSelect, select } from "./select.ts";
import { readTty, type TtyReadable, ttyStdin } from "./ttyFallback.ts";
import { Keys, readKeys, undefinedOnAbort, withMockTtyForTesting } from "./utils.ts";

function createReader() {
  return {
    buffer: {
      buf: new Uint8Array(64),
      cursor: 0,
      watermark: 0,
    },
    /**
     * fill `p` with data from the buffer
     * @param p
     * @returns the number of bytes read
     */
    read(p: Uint8Array): Promise<number | null> {
      const len = Math.min(p.length, this.buffer.watermark - this.buffer.cursor);
      if (len === 0) {
        return Promise.resolve(null);
      }
      for (let i = 0; i < len; i++) {
        p[i] = this.buffer.buf[(this.buffer.cursor + i) % this.buffer.buf.length];
      }
      this.buffer.cursor += len;
      return Promise.resolve(len);
    },
    write(seq: Uint8Array): void {
      if (this.buffer.watermark + seq.length > this.buffer.buf.length) {
        throw new Error("Buffer overflow");
      }
      for (let i = 0; i < seq.length; i++) {
        this.buffer.buf[(this.buffer.watermark + i) % this.buffer.buf.length] = seq[i];
      }
      this.buffer.watermark += seq.length;
    },
  };
}

Deno.test("should handle controls", async () => {
  const reader = createReader();
  const gen = readKeys(reader, undefined);

  reader.write(new Uint8Array([13]));
  assertEquals((await gen.next()).value, Keys.Enter);

  reader.write(new Uint8Array([32]));
  assertEquals((await gen.next()).value, Keys.Space);

  reader.write(new Uint8Array([27, 91, 65]));
  assertEquals((await gen.next()).value, Keys.Up);

  reader.write(new Uint8Array([27, 91, 66]));
  assertEquals((await gen.next()).value, Keys.Down);

  reader.write(new Uint8Array([27, 91, 67]));
  assertEquals((await gen.next()).value, Keys.Right);

  reader.write(new Uint8Array([27, 91, 68]));
  assertEquals((await gen.next()).value, Keys.Left);

  // ctrl+n -> Down
  reader.write(new Uint8Array([14]));
  assertEquals((await gen.next()).value, Keys.Down);

  // ctrl+p -> Up
  reader.write(new Uint8Array([16]));
  assertEquals((await gen.next()).value, Keys.Up);

  reader.write(new Uint8Array([3]));
  assertEquals((await gen.next()).done, true);
});

Deno.test("should handle BS backspace, LF/CRLF, SS3 arrows, batched keys, and ignore raw controls", async () => {
  const reader = createReader();
  const gen = readKeys(reader, undefined);

  // Windows / ctrl+h backspace (0x08) and DEL (0x7f)
  reader.write(new Uint8Array([8]));
  assertEquals((await gen.next()).value, Keys.Backspace);
  reader.write(new Uint8Array([127]));
  assertEquals((await gen.next()).value, Keys.Backspace);

  // LF and CRLF each yield one Enter
  reader.write(new Uint8Array([10]));
  assertEquals((await gen.next()).value, Keys.Enter);
  reader.write(new Uint8Array([13, 10]));
  assertEquals((await gen.next()).value, Keys.Enter);

  // SS3 application cursor keys
  reader.write(new Uint8Array([27, 79, 65, 27, 79, 66]));
  assertEquals((await gen.next()).value, Keys.Up);
  assertEquals((await gen.next()).value, Keys.Down);

  // batched CSI arrow keys in a single read
  reader.write(new Uint8Array([27, 91, 66, 27, 91, 66]));
  assertEquals((await gen.next()).value, Keys.Down);
  assertEquals((await gen.next()).value, Keys.Down);

  // text mixed with control chars and unrecognized CSI (Delete: ESC [ 3 ~)
  reader.write(new Uint8Array([97, 9, 27, 91, 51, 126, 98, 13]));
  assertEquals((await gen.next()).value, "a");
  assertEquals((await gen.next()).value, "b");
  assertEquals((await gen.next()).value, Keys.Enter);

  // batched space with enter and arrows (for multiSelect)
  reader.write(new Uint8Array([27, 91, 66, 32, 13]));
  assertEquals((await gen.next()).value, Keys.Down);
  assertEquals((await gen.next()).value, Keys.Space);
  assertEquals((await gen.next()).value, Keys.Enter);

  // multiple consecutive enters (CR+CR, LF+LF, CRLF+CRLF)
  reader.write(new Uint8Array([13, 13]));
  assertEquals((await gen.next()).value, Keys.Enter);
  assertEquals((await gen.next()).value, Keys.Enter);
  reader.write(new Uint8Array([10, 10]));
  assertEquals((await gen.next()).value, Keys.Enter);
  assertEquals((await gen.next()).value, Keys.Enter);
  reader.write(new Uint8Array([13, 10, 13, 10]));
  assertEquals((await gen.next()).value, Keys.Enter);
  assertEquals((await gen.next()).value, Keys.Enter);
});

Deno.test("readKeys handles escape sequences, CRLF, and 4-byte UTF-8 split across 8-byte boundaries", async () => {
  // 6 CSI arrows = 18 bytes: splits after [27,91] at byte 8 and after [27] at byte 16
  {
    const reader = createReader();
    const gen = readKeys(reader, undefined);
    reader.write(
      new Uint8Array([
        27,
        91,
        66,
        27,
        91,
        66,
        27,
        91,
        66,
        27,
        91,
        65,
        27,
        91,
        67,
        27,
        91,
        68,
      ]),
    );
    assertEquals((await gen.next()).value, Keys.Down);
    assertEquals((await gen.next()).value, Keys.Down);
    assertEquals((await gen.next()).value, Keys.Down);
    assertEquals((await gen.next()).value, Keys.Up);
    assertEquals((await gen.next()).value, Keys.Right);
    assertEquals((await gen.next()).value, Keys.Left);
  }

  // CRLF split across byte 7 and byte 8 yields a single Enter
  {
    const reader = createReader();
    const gen = readKeys(reader, undefined);
    reader.write(new TextEncoder().encode("1234567\r\na"));
    assertEquals((await gen.next()).value, "1234567");
    assertEquals((await gen.next()).value, Keys.Enter);
    assertEquals((await gen.next()).value, "a");
  }

  // unrecognized CSI / SS3 sequences and malformed sequences do not swallow Ctrl+C or subsequent arrows
  {
    const reader = createReader();
    const gen = readKeys(reader, undefined);
    // "hello" + Delete (ESC [ 3 ~) crosses byte 8, followed by F1 (ESC O P) and malformed CSI/SS3 before Up
    reader.write(new Uint8Array([104, 101, 108, 108, 111, 27, 91, 51, 126, 27, 79, 80, 27, 91, 27, 91, 65]));
    assertEquals((await gen.next()).value, "hello");
    assertEquals((await gen.next()).value, Keys.Up);

    // malformed CSI followed by Ctrl+C exits immediately
    reader.write(new Uint8Array([27, 91, 3]));
    assertEquals((await gen.next()).done, true);
  }

  {
    const reader = createReader();
    const gen = readKeys(reader, undefined);
    // malformed SS3 followed by Ctrl+C exits immediately
    reader.write(new Uint8Array([27, 79, 3]));
    assertEquals((await gen.next()).done, true);
  }

  // standalone ESC in a short read does not hijack subsequent literal "[A"
  {
    const chunks = [new Uint8Array([27]), new TextEncoder().encode("[A")];
    const chunkReader = {
      read(p: Uint8Array): Promise<number | null> {
        const next = chunks.shift();
        if (next == null) return Promise.resolve(null);
        p.set(next);
        return Promise.resolve(next.length);
      },
    };
    const gen = readKeys(chunkReader, undefined);
    assertEquals((await gen.next()).value, "[A");
  }

  // 4-byte UTF-8 characters split across 8-byte buffer boundary
  {
    const reader = createReader();
    const gen = readKeys(reader, undefined);
    reader.write(new TextEncoder().encode("a🦕🦕🦕"));
    let result = "";
    for await (const value of gen) {
      result += value;
    }
    assertEquals(result, "a🦕🦕🦕");
  }
});

Deno.test("should handle text", async () => {
  const reader = createReader();
  const gen = readKeys(reader, undefined);

  reader.write(new TextEncoder().encode("hello"));
  assertEquals((await gen.next()).value, "hello");

  reader.write(new TextEncoder().encode("world"));
  assertEquals((await gen.next()).value, "world");
});

Deno.test("undefinedOnAbort: passes through resolution untouched", async () => {
  const ac = new AbortController();
  assertEquals(await undefinedOnAbort(ac.signal, Promise.resolve("value")), "value");
});

Deno.test("undefinedOnAbort: with no signal, rejections propagate", async () => {
  const err = new Error("boom");
  await assertRejects(() => undefinedOnAbort(undefined, Promise.reject(err)), Error, "boom");
});

Deno.test("undefinedOnAbort: converts the signal's abort reason into undefined", async () => {
  const ac = new AbortController();
  const reason = new DOMException("cancelled", "AbortError");
  ac.abort(reason);
  assertEquals(await undefinedOnAbort(ac.signal, Promise.reject(reason)), undefined);
});

Deno.test("undefinedOnAbort: unrelated rejections still propagate when signal aborted", async () => {
  const ac = new AbortController();
  ac.abort(new DOMException("cancelled", "AbortError"));
  const other = new Error("unrelated");
  await assertRejects(() => undefinedOnAbort(ac.signal, Promise.reject(other)), Error, "unrelated");
});

Deno.test("undefinedOnAbort: rejection while signal not yet aborted propagates", async () => {
  const ac = new AbortController();
  const err = new Error("boom");
  await assertRejects(() => undefinedOnAbort(ac.signal, Promise.reject(err)), Error, "boom");
});

Deno.test("readKeys forwards the abort signal and surfaces its reason", async () => {
  let receivedSignal: AbortSignal | undefined;
  const reader = {
    read(_p: Uint8Array, options?: { signal?: AbortSignal }): Promise<number | null> {
      receivedSignal = options?.signal;
      return new Promise((_, reject) => {
        options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
      });
    },
  };
  const ac = new AbortController();
  const gen = readKeys(reader, ac.signal);
  const next = gen.next();
  // give the generator a tick to call reader.read
  await Promise.resolve();
  const reason = new DOMException("cancelled", "AbortError");
  ac.abort(reason);
  await assertRejects(() => next, DOMException, "cancelled");
  assertEquals(receivedSignal, ac.signal);
});

Deno.test("should handle multibyte characters", async () => {
  const reader = createReader();
  const gen = readKeys(reader, undefined);

  // Write multibyte characters (e.g., emoji, non-Latin characters)
  // | Character | Unicode | Bytes             |
  // | --------- | ------- | ----------------- |
  // | ✅        | U+2705  | [ 226, 156, 133 ] |
  // | ✨        | U+2728  | [ 226, 156, 168 ] |
  // | ❗        | U+2757  | [ 226, 157, 151 ] |
  // | ❓        | U+2753  | [ 226, 157, 147 ] |
  // This sequence is enough to test for 8 byte size of buffer.
  reader.write(new TextEncoder().encode("✅✨❗❓"));

  let result = "";
  for await (const value of gen) {
    result += value;
  }

  assertEquals(result, "✅✨❗❓");
});

function createAbortableMockInput() {
  const rawCalls: boolean[] = [];
  const pendingReads: Array<{
    p: Uint8Array;
    resolve: (n: number | null) => void;
    reject: (err: unknown) => void;
  }> = [];
  const readWaiters: Array<() => void> = [];
  return {
    rawCalls,
    pendingReads,
    setRaw(mode: boolean) {
      rawCalls.push(mode);
    },
    waitForRead(): Promise<void> {
      if (pendingReads.length > 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => readWaiters.push(resolve));
    },
    read(p: Uint8Array, options?: { signal?: AbortSignal }): Promise<number | null> {
      const signal = options?.signal;
      if (signal?.aborted) {
        return Promise.reject(signal.reason);
      }
      return new Promise<number | null>((resolve, reject) => {
        const entry = {
          p,
          resolve(n: number | null) {
            signal?.removeEventListener("abort", onAbort);
            resolve(n);
          },
          reject(err: unknown) {
            signal?.removeEventListener("abort", onAbort);
            reject(err);
          },
        };
        const onAbort = () => {
          const idx = pendingReads.indexOf(entry);
          if (idx >= 0) pendingReads.splice(idx, 1);
          reject(signal!.reason);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        pendingReads.push(entry);
        const waiter = readWaiters.shift();
        waiter?.();
      });
    },
    async pushBytes(bytes: Uint8Array) {
      await this.waitForRead();
      const next = pendingReads.shift()!;
      const len = Math.min(bytes.length, next.p.length);
      next.p.set(bytes.subarray(0, len));
      next.resolve(len);
    },
  };
}

Deno.test("non-maybe prompts reject with signal.reason on abort instead of exiting", async () => {
  const input = createAbortableMockInput();
  await withMockTtyForTesting({ input, size: { columns: 80, rows: 24 } }, async () => {
    // pre-aborted signals
    const preAborted = new AbortController();
    const preReason = new DOMException("timed out", "TimeoutError");
    preAborted.abort(preReason);

    await assertRejects(() => alert("Alert", { signal: preAborted.signal }), DOMException, "timed out");
    await assertRejects(() => confirm("Confirm?", { signal: preAborted.signal }), DOMException, "timed out");
    await assertRejects(() => prompt("Prompt?", { signal: preAborted.signal }), DOMException, "timed out");
    await assertRejects(
      () => select({ message: "Select?", options: ["a", "b"], signal: preAborted.signal }),
      DOMException,
      "timed out",
    );
    await assertRejects(
      () => multiSelect({ message: "Multi?", options: ["a", "b"], signal: preAborted.signal }),
      DOMException,
      "timed out",
    );

    // pre-aborted signals on maybe* variants resolve to undefined
    assertEquals(await maybeConfirm("Confirm?", { signal: preAborted.signal }), undefined);
    assertEquals(await maybePrompt("Prompt?", { signal: preAborted.signal }), undefined);
    assertEquals(await maybeSelect({ message: "Select?", options: ["a", "b"], signal: preAborted.signal }), undefined);
    assertEquals(
      await maybeMultiSelect({ message: "Multi?", options: ["a", "b"], signal: preAborted.signal }),
      undefined,
    );

    // mid-prompt abort on non-maybe variants rejects with signal.reason
    for (
      const run of [
        (signal: AbortSignal) => alert("Alert", { signal }),
        (signal: AbortSignal) => confirm("Confirm?", { signal }),
        (signal: AbortSignal) => prompt("Prompt?", { signal }),
        (signal: AbortSignal) => select({ message: "Select?", options: ["a", "b"], signal }),
        (signal: AbortSignal) => multiSelect({ message: "Multi?", options: ["a", "b"], signal }),
      ]
    ) {
      const ac = new AbortController();
      const reason = new Error("aborted mid-prompt");
      const p = run(ac.signal);
      await input.waitForRead();
      ac.abort(reason);
      const caught = await assertRejects(() => p, Error, "aborted mid-prompt");
      assertEquals(caught, reason);
    }

    // maybe* variants resolve to undefined on abort
    for (
      const run of [
        (signal: AbortSignal) => maybeConfirm("Confirm?", { signal }),
        (signal: AbortSignal) => maybePrompt("Prompt?", { signal }),
        (signal: AbortSignal) => maybeSelect({ message: "Select?", options: ["a", "b"], signal }),
        (signal: AbortSignal) => maybeMultiSelect({ message: "Multi?", options: ["a", "b"], signal }),
      ]
    ) {
      const ac = new AbortController();
      const p = run(ac.signal);
      await input.waitForRead();
      ac.abort(new Error("cancelled"));
      assertEquals(await p, undefined);
    }
  });
});

Deno.test("queued prompt aborts immediately without flashing UI or letting later prompt cut in", async () => {
  const input = createAbortableMockInput();
  const loggedOnce: TextItem[][] = [];
  await withMockTtyForTesting(
    {
      input,
      size: { columns: 80, rows: 24 },
      onLogOnce(items) {
        loggedOnce.push(items);
      },
    },
    async () => {
      const ac2 = new AbortController();
      const p1 = prompt("First");
      const p2 = prompt("Second", { signal: ac2.signal, noClear: true });
      const p3 = prompt("Third");

      // wait for p1 to enter readKeys
      await input.waitForRead();
      assertEquals(input.pendingReads.length, 1);
      assertEquals(input.rawCalls, [true]);

      // abort p2 while p1 is active: p2 rejects immediately without touching raw mode or noClear
      ac2.abort(new Error("p2 cancelled"));
      await assertRejects(() => p2, Error, "p2 cancelled");
      assertEquals(loggedOnce.length, 0);
      assertEquals(input.pendingReads.length, 1);
      assertEquals(input.rawCalls, [true]);

      // finish p1: p3 should now start cleanly
      await input.pushBytes(new Uint8Array([13]));
      assertEquals(await p1, "");

      // wait for p3 to enter readKeys
      await input.waitForRead();
      assertEquals(input.pendingReads.length, 1);
      await input.pushBytes(new TextEncoder().encode("ok"));
      await input.pushBytes(new Uint8Array([13]));
      assertEquals(await p3, "ok");
      assertEquals(input.rawCalls, [true, false, true, false]);
    },
  );
});

Deno.test("prompt with mask lastVisible and noClear masks final char on abort", async () => {
  const input = createAbortableMockInput();
  const loggedOnce: string[] = [];
  await withMockTtyForTesting(
    {
      input,
      size: { columns: 80, rows: 24 },
      onLogOnce(items, size) {
        loggedOnce.push(stripAnsiCodes(renderTextItems(items, size) ?? ""));
      },
    },
    async () => {
      const ac = new AbortController();
      const p = maybePrompt("Password?", {
        mask: { lastVisible: true },
        noClear: true,
        signal: ac.signal,
      });
      await input.pushBytes(new TextEncoder().encode("secret"));
      await input.waitForRead();
      ac.abort(new Error("timeout"));
      assertEquals(await p, undefined);
      assertEquals(loggedOnce, ["Password? ******"]);
    },
  );
});

Deno.test("readTty unrefs/pauses on cleanup, preserves unshifted bytes, and handles ended/aborted streams", async () => {
  // ttyStdin.read returns a rejected promise (not a sync throw) when pre-aborted
  {
    const ac = new AbortController();
    const reason = new Error("pre-aborted");
    ac.abort(reason);
    const p = ttyStdin.read(new Uint8Array(4), { signal: ac.signal });
    const caught = await assertRejects(() => p, Error, "pre-aborted");
    assertEquals(caught, reason);
  }

  function makeMockTtyStream() {
    const r = new Readable({ read() {} });
    const events: string[] = [];
    const origPause = r.pause.bind(r);
    const mock = Object.assign(r, {
      pause() {
        events.push("pause");
        return origPause();
      },
      ref() {
        events.push("ref");
        return mock;
      },
      unref() {
        events.push("unref");
        return mock;
      },
    }) as unknown as TtyReadable & Readable & { events: string[] };
    mock.events = events;
    return mock;
  }

  // reads chunk, unshifts remainder, and calls ref -> pause -> unref
  {
    const stream = makeMockTtyStream();
    stream.push(new Uint8Array([1, 2, 3, 4, 5]));
    const buf1 = new Uint8Array(2);
    assertEquals(await readTty(stream, buf1), 2);
    assertEquals(buf1, new Uint8Array([1, 2]));
    assertEquals(stream.events, ["ref", "pause", "unref"]);

    const buf2 = new Uint8Array(8);
    assertEquals(await readTty(stream, buf2), 3);
    assertEquals(buf2.subarray(0, 3), new Uint8Array([3, 4, 5]));
    assertEquals(stream.events, ["ref", "pause", "unref", "ref", "pause", "unref"]);
  }

  // abort detaches and unrefs
  {
    const stream = makeMockTtyStream();
    const ac = new AbortController();
    const p = readTty(stream, new Uint8Array(4), ac.signal);
    ac.abort(new Error("stop"));
    await assertRejects(() => p, Error, "stop");
    assertEquals(stream.events, ["ref", "pause", "unref"]);
  }

  // already ended stream resolves null immediately without touching ref/unref
  {
    const stream = makeMockTtyStream();
    stream.push(null);
    // drain EOF so readableEnded becomes true
    assertEquals(await readTty(stream, new Uint8Array(4)), null);
    assertEquals(stream.readableEnded, true);
    const eventsAfterEof = [...stream.events];
    assertEquals(await readTty(stream, new Uint8Array(4)), null);
    assertEquals(stream.events, eventsAfterEof);
  }

  // destroyed stream resolves null immediately and mid-read close resolves null
  {
    const stream = makeMockTtyStream();
    const p = readTty(stream, new Uint8Array(4));
    stream.destroy();
    assertEquals(await p, null);
    assertEquals(stream.events, ["ref", "pause", "unref"]);
    assertEquals(await readTty(stream, new Uint8Array(4)), null);
    assertEquals(stream.events, ["ref", "pause", "unref"]);
  }

  // error event rejects and runs pause/unref cleanup
  {
    const stream = makeMockTtyStream();
    const p = readTty(stream, new Uint8Array(4));
    stream.emit("error", new Error("tty read failed"));
    await assertRejects(() => p, Error, "tty read failed");
    assertEquals(stream.events, ["ref", "pause", "unref"]);
  }
});
