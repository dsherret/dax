import { assertEquals, assertRejects } from "@std/assert";
import { renderTextItems, stripAnsiCodes } from "@david/console-static-text";
import { humanDownloadSize, ProgressBar, renderProgressBar } from "./progress.ts";
import { setNotTtyForTesting } from "./utils.ts";

Deno.test("should render when no length", () => {
  assertEquals(
    getOutput({
      message: "Message",
      prefix: "Prefix",
    }),
    "⠋ Prefix Message",
  );
  assertEquals(
    getOutput({
      prefix: "Prefix",
      tickCount: 1,
    }),
    "⠙ Prefix",
  );
  assertEquals(
    getOutput({
      tickCount: 2,
      message: "Message",
    }),
    "⠹ Message",
  );
  const tickStrings = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  for (let i = 0; i < tickStrings.length + 1; i++) {
    assertEquals(
      getOutput({
        tickCount: i,
      }),
      tickStrings[i % tickStrings.length],
    );
  }
});

Deno.test("should render when has length", () => {
  assertEquals(
    getOutput({
      message: "Message",
      length: 100,
    }),
    [
      "Message",
      "[---------------------------------------------------------] (0/100)",
    ].join("\r\n"),
  );

  assertEquals(
    getOutput({
      prefix: "Prefix",
      currentPos: 50,
      length: 100,
    }),
    [
      "Prefix",
      "[###########################>-----------------------------] (50/100)",
    ].join("\r\n"),
  );

  assertEquals(
    getOutput({
      prefix: "Prefix",
      message: "Message",
      currentPos: 75,
      length: 100,
    }),
    [
      "Prefix Message",
      "[#########################################>---------------] (75/100)",
    ].join("\r\n"),
  );
  assertEquals(
    getOutput({
      currentPos: 100,
      length: 100,
    }),
    "[#########################################################] (100/100)",
  );

  assertEquals(
    getOutput({
      currentPos: 200, // above the length
      length: 100,
    }),
    "[#########################################################] (200/100)",
  );

  // completed
  assertEquals(
    getOutput({
      prefix: "Prefix",
      message: "Message",
      currentPos: 75,
      length: 100,
      hasCompleted: true,
    }),
    "Prefix Message",
  );

  // bytes
  assertEquals(
    getOutput({
      message: "Message",
      currentPos: Math.ceil((1024 * 1024) / 10),
      kind: "bytes",
      length: 1024 * 1024,
    }),
    [
      "Message",
      "[##>------------------------------------] (0.10 MiB/1.00 MiB)",
    ].join("\r\n"),
  );

  // unknown completed
  assertEquals(
    getOutput({
      prefix: "Syncing",
      message: "items",
      currentPos: 42,
    }),
    "⠋ Syncing items (42/?)",
  );

  // unknown bytes
  assertEquals(
    getOutput({
      message: "Downloading",
      currentPos: 12345,
      kind: "bytes",
    }),
    "⠋ Downloading (12.05 KiB/?)",
  );
  assertEquals(
    getOutput({
      message: "Downloading",
      currentPos: 123456789,
      kind: "bytes",
    }),
    "⠋ Downloading (117.73 MiB/?)",
  );
});

function getOutput(state: Partial<Parameters<typeof renderProgressBar>[0]>) {
  const items = renderProgressBar({
    currentPos: 0,
    length: undefined,
    message: undefined,
    prefix: undefined,
    tickCount: 0,
    hasCompleted: false,
    kind: "raw",
    ...state,
  }, { columns: 80, rows: 10 });
  return stripAnsiCodes(renderTextItems(items, { columns: 80, rows: 10 }) ?? "");
}

Deno.test("should format bytes", () => {
  assertEquals(
    humanDownloadSize(1023, 1023),
    "1023 B",
  );
  assertEquals(
    humanDownloadSize(1023, 1024),
    "0.99 KiB",
  );
  assertEquals(
    humanDownloadSize(10486, Math.pow(1024, 2)),
    "0.01 MiB",
  );

  assertEquals(
    humanDownloadSize(10737418, Math.pow(1024, 3)),
    "0.00 GiB",
  );
  assertEquals(
    humanDownloadSize(10737419, Math.pow(1024, 3)),
    "0.01 GiB",
  );
  assertEquals(humanDownloadSize(0), "0 B");
  assertEquals(humanDownloadSize(0, 0), "0 B");
  assertEquals(humanDownloadSize(-5), "0 B");
  assertEquals(humanDownloadSize(10, -1), "10 B");
  assertEquals(humanDownloadSize(0.5), "0 B");
  assertEquals(humanDownloadSize(0, 1024 * 1024), "0.00 MiB");
  assertEquals(humanDownloadSize(Math.pow(1024, 9)), "1024.00 YiB");
  assertEquals(humanDownloadSize(1024, Number.POSITIVE_INFINITY), "1024 B");
  assertEquals(humanDownloadSize(Number.NaN), "0 B");
  assertEquals(humanDownloadSize(Number.POSITIVE_INFINITY), "0 B");
});

Deno.test("should handle non-positive/non-finite length, non-finite currentPos, and empty strings", () => {
  assertEquals(getOutput({ message: "Working", length: 0 }), "⠋ Working");
  assertEquals(getOutput({ message: "Working", length: -5 }), "⠋ Working");
  assertEquals(getOutput({ message: "Working", length: Number.NaN }), "⠋ Working");
  assertEquals(getOutput({ message: "Working", length: Number.POSITIVE_INFINITY }), "⠋ Working");
  assertEquals(getOutput({ message: "Working", currentPos: Number.POSITIVE_INFINITY }), "⠋ Working");
  assertEquals(getOutput({ prefix: "", message: "Working" }), "⠋ Working");
  assertEquals(getOutput({ prefix: "Downloading", message: "" }), "⠋ Downloading");
  assertEquals(
    renderProgressBar({
      prefix: "",
      message: "",
      length: undefined,
      currentPos: 0,
      tickCount: 0,
      hasCompleted: true,
      kind: "raw",
    }, { columns: 80, rows: 10 }),
    [],
  );
  assertEquals(
    getOutput({ message: "Working", length: 100, currentPos: -50 }),
    [
      "Working",
      "[---------------------------------------------------------] (-50/100)",
    ].join("\r\n"),
  );
});

Deno.test("non-tty progress bar avoids trailing spaces and duplicate noClear logs", () => {
  setNotTtyForTesting();
  const logs: unknown[][] = [];
  const pb1 = new ProgressBar((...args) => logs.push(args), {
    prefix: "Downloading",
    noClear: true,
  });
  pb1.finish();
  const pb2 = new ProgressBar((...args) => logs.push(args), {
    message: "items",
  });
  pb2.finish();
  const pb3 = new ProgressBar((...args) => logs.push(args), {
    prefix: "Syncing",
    message: "files",
  });
  pb3.finish();
  const pb4 = new ProgressBar((...args) => logs.push(args), {
    prefix: "",
    message: "",
    noClear: true,
  });
  pb4.finish();
  assertEquals(logs, [["Downloading"], ["items"], ["Syncing files"]]);
});

Deno.test("ProgressBar.with awaits PromiseLike thenables before calling finish", async () => {
  setNotTtyForTesting();
  const pb = new ProgressBar(() => {}, { prefix: "Work" });
  let finishCalls = 0;
  const origFinish = pb.finish.bind(pb);
  pb.finish = () => {
    finishCalls++;
    origFinish();
  };

  let resolveThenable!: (val: number) => void;
  const inner = new Promise<number>((resolve) => {
    resolveThenable = resolve;
  });
  const thenable: PromiseLike<number> = {
    then(onfulfilled, onrejected) {
      return inner.then(onfulfilled, onrejected);
    },
  };

  const p = pb.with(() => thenable);
  assertEquals(finishCalls, 0);
  resolveThenable(42);
  assertEquals(await p, 42);
  assertEquals(finishCalls, 1);

  // rejected thenable and synchronously throwing then() still finish the progress bar
  const pbReject = new ProgressBar(() => {}, { prefix: "Work" });
  let rejectFinishCalls = 0;
  const origRejectFinish = pbReject.finish.bind(pbReject);
  pbReject.finish = () => {
    rejectFinishCalls++;
    origRejectFinish();
  };
  await assertRejects(
    () =>
      pbReject.with(() => ({
        then() {
          throw new Error("boom");
        },
      })),
    Error,
    "boom",
  );
  assertEquals(rejectFinishCalls, 1);
});
