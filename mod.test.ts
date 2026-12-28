import { assert, assertEquals, assertRejects } from "@std/assert";
import process from "node:process";
import $, { build$, CommandBuilder, Path, PathRef, type RequestProgressEvent } from "./mod.ts";
import { styleText } from "./src/console/styleText.ts";
import { setNotTtyForTesting } from "./src/console/utils.ts";

// Deno will not be a tty because it captures the pipes, but Node
// will be, so manually say that we're not a tty for testing so
// the tests behave somewhat similarly in Node.js
setNotTtyForTesting();

Deno.test("command builder should build", async () => {
  const commandBuilder = new CommandBuilder()
    .env("TEST", "123");
  {
    const local$ = $.build$({ commandBuilder });
    // after creating a $, the environment should be set in stone, so changing
    // this environment variable should have no effect here. Additionally,
    // command builders are immutable and return a new builder each time
    commandBuilder.env("TEST", "456");
    const output = await local$`deno eval --no-config 'console.log(Deno.env.get("TEST"));'`.stdout("piped");
    assertEquals(output.code, 0);
    assertEquals(output.stdout, "123\n");
  }

  {
    // this one additionally won't be affected because command builders are immutable
    const local$ = $.build$({ commandBuilder });
    const output = await local$`deno eval --no-config 'console.log(Deno.env.get("TEST"));'`.stdout("piped");
    assertEquals(output.code, 0);
    assertEquals(output.stdout, "123\n");
  }
});

Deno.test("build with extras", () => {
  const local$ = build$({
    extras: {
      add(a: number, b: number) {
        return a + b;
      },
    },
  });
  assertEquals(local$.add(1, 2), 3);

  const local$2 = local$.build$({
    extras: {
      subtract(a: number, b: number) {
        return a - b;
      },
    },
  });
  assertEquals(local$2.add(1, 2), 3);
  assertEquals(local$2.subtract(1, 2), -1);

  const local$3 = local$2.build$({
    extras: {
      add(a: string, b: string) {
        return a + b;
      },
      recursive(a: number, times = 0): number {
        if (a === 0) {
          return times;
        } else {
          return local$3.recursive(a - 1, times + 1);
        }
      },
    },
  });

  const result = local$3.add("test", "other");
  assertEquals(result, "testother");
  // @ts-expect-error should error for non-string
  const _assertStringFail: number = result;
  const _assertStringPass: string = result;
  const _noExecute = () => {
    // @ts-expect-error should overwrite previous declaration
    local$3.add(2, 2);

    build$({
      extras: {
        // @ts-expect-error only supports functions at the moment
        prop: 5,
      },
    });
  };

  assertEquals(local$3.recursive(3), 3);
});

Deno.test("build with extras overriding the defaults", () => {
  const local$ = build$({
    extras: {
      escapeArg(a: number, b: number) {
        return a + b;
      },
    },
  });
  // @ts-expect-error should overwrite previous declaration
  local$.escapeArg("test");
  $.escapeArg("test");

  assertEquals(local$.escapeArg(1, 2), 3);
});

Deno.test("basic logging test to ensure no errors", async () => {
  assertEquals($.logDepth, 0);
  $.logGroup();
  assertEquals($.logDepth, 1);
  $.logGroupEnd();
  assertEquals($.logDepth, 0);
  $.logGroupEnd(); // should not error
  assertEquals($.logDepth, 0);
  $.logGroup("Label1");
  let setCount = 0;
  assertEquals($.logDepth, 1);
  $.logGroup("Label2", () => {
    assertEquals($.logDepth, 2);
    setCount++;
  });
  assertEquals(setCount, 1);
  await $.logGroup("Label3", async () => {
    assertEquals($.logDepth, 2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    setCount++;
    $.log("Test");
    await $.logGroup(async () => {
      assertEquals($.logDepth, 3);
      await new Promise((resolve) => setTimeout(resolve, 0));
      setCount++;
      $.log("Test");
    });
    assertEquals($.logDepth, 2);
  });
  assertEquals($.logDepth, 1);
  $.log("Test");
  assertEquals(setCount, 3);
  $.logGroupEnd();
  assertEquals($.logDepth, 0);

  await $.logGroup("Label3", async () => {
    assertEquals($.logDepth, 1);
    $.logGroupEnd();
    assertEquals($.logDepth, 0);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assertEquals($.logDepth, 0);

  $.logGroup("Label3", () => {
    assertEquals($.logDepth, 1);
    $.logGroupEnd();
    assertEquals($.logDepth, 0);
  });
  assertEquals($.logDepth, 0);

  $.logDepth = 5;
  assertEquals($.logDepth, 5);
  $.log("Test");
  $.logGroupEnd();
  assertEquals($.logDepth, 4);
  $.logDepth = 0;
});

Deno.test("setting logging", () => {
  const test$ = $.build$();
  const infoLogs: any[] = [];
  const warnLogs: any[] = [];
  const errorLogs: any[] = [];
  test$.setInfoLogger((...args) => {
    infoLogs.push(args);
  });
  test$.setWarnLogger((...args) => {
    warnLogs.push(args);
  });
  test$.setErrorLogger((...args) => {
    errorLogs.push(args);
  });

  test$.log("Info");
  test$.logWarn("Warn");
  test$.logError("Error");

  assertEquals(infoLogs, [["Info"]]);
  assertEquals(warnLogs, [[styleText(["bold", "yellow"], "Warn")]]);
  assertEquals(errorLogs, [[styleText(["bold", "red"], "Error")]]);
});

Deno.test("printCommand", async () => {
  const $ = build$({});
  const errorLogs: any[] = [];
  $.setErrorLogger((...args) => {
    errorLogs.push(args);
  });

  $.setPrintCommand(true);
  await $`echo 1`;
  await $`echo 2`.printCommand(false);
  await $`echo 3`;
  $.setPrintCommand(false);
  await $`echo 4`;
  await $`echo 5`.printCommand(true);
  const command = $`echo 6`.printCommand(true);
  command.setPrintCommandLogger(() => {}); // no-op
  await command;
  await $`echo 7`.printCommand(true);

  assertEquals(errorLogs, [
    [styleText("white", ">"), styleText("blue", "echo 1")],
    [styleText("white", ">"), styleText("blue", "echo 3")],
    [styleText("white", ">"), styleText("blue", "echo 5")],
    [styleText("white", ">"), styleText("blue", "echo 7")],
  ]);
});

Deno.test("progress", () => {
  const logs: string[] = [];
  $.setInfoLogger((...data) => logs.push(data.join(" ")));
  const pb = $.progress("Downloading Test");
  pb.forceRender(); // should not throw;
  assertEquals(logs, [
    "Downloading Test",
  ]);
  pb.message("Other");
  assertEquals(logs, [
    "Downloading Test",
    "Downloading Other",
  ]);
  pb.prefix("Saving");
  assertEquals(logs, [
    "Downloading Test",
    "Downloading Other",
    "Saving Other",
  ]);
});

Deno.test("$.commandExists", async () => {
  assertEquals(await $.commandExists("some-fake-command"), false);
  assertEquals(await $.commandExists("deno"), true);

  const $new = build$({
    commandBuilder: new CommandBuilder().registerCommand("some-fake-command", () => {
      return Promise.resolve({ code: 0 });
    }),
  });
  assertEquals(await $new.commandExists("some-fake-command"), true);
});

Deno.test("$.commandExistsSync", () => {
  assertEquals($.commandExistsSync("some-fake-command"), false);
  assertEquals($.commandExistsSync("deno"), true);

  const $new = build$({
    commandBuilder: new CommandBuilder().registerCommand("some-fake-command", () => {
      return Promise.resolve({ code: 0 });
    }),
  });
  assertEquals($new.commandExistsSync("some-fake-command"), true);
});

Deno.test("$.stripAnsi", () => {
  assertEquals($.stripAnsi("\u001B[4mHello World\u001B[0m"), "Hello World");
  assertEquals($.stripAnsi("no ansi escapes here"), "no ansi escapes here");
});

Deno.test("$.dedent", () => {
  const actual = $.dedent`
        This line will appear without any indentation.
          * This list will appear with 2 spaces more than previous line.
          * As will this line.

        Empty lines (like the one above) will not affect the common indentation.
  `;

  const expected = `
This line will appear without any indentation.
  * This list will appear with 2 spaces more than previous line.
  * As will this line.

Empty lines (like the one above) will not affect the common indentation.`.trim();

  assertEquals(actual, expected);
});

Deno.test("ensure deprecated PathRef export still works", () => {
  const path = new PathRef("hello");
  assert(path instanceof Path);
  assert(path instanceof PathRef);
});

Deno.test("RequestProgressEvent type is exported from mod.ts", () => {
  const events: RequestProgressEvent[] = [{ loaded: 0, total: undefined }, { loaded: 10, total: 20 }];
  const handler: (event: RequestProgressEvent) => void = (event) => {
    events.push(event);
  };
  const builder = $.request("https://example.com").onProgress(handler);
  assert(builder != null);
  assertEquals(events.length, 2);
});

Deno.test("setErrorLogger isolates parent/builder and preserves TreeBox inheritance", async () => {
  const parent$ = build$();
  const parentLogs: unknown[][] = [];
  const childLogs: unknown[][] = [];
  const child$ = parent$.build$();
  const forkedChild$ = parent$.build$({ commandBuilder: (b) => b.cwd(".") });

  parent$.setErrorLogger((...args) => parentLogs.push(args));
  child$.setErrorLogger((...args) => childLogs.push(args));

  // child.setErrorLogger does not sever commandBuilder inheritance from parent
  parent$.setPrintCommand(true);
  await parent$`echo from-parent`.quiet();
  await child$`echo from-child`.quiet();
  await forkedChild$`echo from-forked`.printCommand(true).quiet();
  assertEquals(parentLogs, [
    [styleText("white", ">"), styleText("blue", "echo from-parent")],
    [styleText("white", ">"), styleText("blue", "echo from-forked")],
  ]);
  assertEquals(childLogs, [
    [styleText("white", ">"), styleText("blue", "echo from-child")],
  ]);

  // unforked child created before parent.setErrorLogger inherits updates
  const inheritingChild$ = parent$.build$();
  const updatedLogs: unknown[][] = [];
  parent$.setErrorLogger((...args) => updatedLogs.push(args));
  await inheritingChild$`echo inherited`.quiet();
  assertEquals(updatedLogs, [
    [styleText("white", ">"), styleText("blue", "echo inherited")],
  ]);

  // caller-supplied CommandBuilder is also isolated from setErrorLogger
  const externalLogs: unknown[] = [];
  const baseCb = new CommandBuilder().printCommand(true);
  baseCb.setPrintCommandLogger((cmd) => externalLogs.push(cmd));
  const custom$ = build$({ commandBuilder: baseCb });
  const customLogs: unknown[][] = [];
  custom$.setErrorLogger((...args) => customLogs.push(args));

  await baseCb.command("echo from-base").quiet();
  assertEquals(externalLogs, ["echo from-base"]);
  assertEquals(customLogs, []);
});

Deno.test("logGroup awaits PromiseLike thenables before decrementing logDepth", async () => {
  const local$ = build$();
  let resolveThenable!: (val: string) => void;
  const inner = new Promise<string>((resolve) => {
    resolveThenable = resolve;
  });
  const thenable: PromiseLike<string> = {
    then(onfulfilled, onrejected) {
      return inner.then(onfulfilled, onrejected);
    },
  };

  assertEquals(local$.logDepth, 0);
  const p = local$.logGroup(() => thenable);
  // depth remains incremented while thenable is pending
  assertEquals(local$.logDepth, 1);
  resolveThenable("done");
  assertEquals(await p, "done");
  assertEquals(local$.logDepth, 0);

  // rejected thenable and synchronously throwing then() still decrement logDepth
  const rejectingThenable: PromiseLike<never> = {
    then(_onfulfilled, onrejected) {
      return Promise.reject(new Error("thenable reject")).then(undefined, onrejected);
    },
  };
  await assertRejects(() => local$.logGroup(() => rejectingThenable), Error, "thenable reject");
  assertEquals(local$.logDepth, 0);

  const syncThrowThenable: PromiseLike<never> = {
    then() {
      throw new Error("sync then throw");
    },
  };
  await assertRejects(() => local$.logGroup(() => syncThrowThenable), Error, "sync then throw");
  assertEquals(local$.logDepth, 0);

  // CommandBuilder is also a PromiseLike
  const cmdResult = await local$.logGroup(() => local$`echo ok`.quiet());
  assertEquals(cmdResult.code, 0);
  assertEquals(local$.logDepth, 0);
});

Deno.test("withRetries respects quiet and preserves last error cause", async () => {
  const local$ = build$();
  const logs: unknown[][] = [];
  local$.setInfoLogger((...args) => logs.push(args));
  local$.setWarnLogger((...args) => logs.push(args));
  local$.setErrorLogger((...args) => logs.push(args));

  const rootCause = new Error("attempt 2 boom");
  let attempt = 0;
  const err = await assertRejects(
    () =>
      local$.withRetries({
        count: 2,
        delay: 0,
        quiet: true,
        action() {
          attempt++;
          return Promise.reject(attempt === 1 ? new Error("attempt 1") : rootCause);
        },
      }),
    Error,
    "Failed after 2 attempts.",
  );
  assertEquals(logs, []);
  assertEquals(err.cause, rootCause);

  const zeroErr = await assertRejects(
    () =>
      local$.withRetries({
        count: 0,
        delay: 0,
        quiet: true,
        action: () => Promise.resolve("ok"),
      }),
    Error,
    "Failed after 0 attempts.",
  );
  assertEquals("cause" in zeroErr, false);

  const falsyErr = await assertRejects(
    () =>
      local$.withRetries({
        count: 1,
        delay: 0,
        quiet: true,
        action: () => Promise.reject(0),
      }),
    Error,
    "Failed after 1 attempts.",
  );
  assertEquals("cause" in falsyErr, true);
  assertEquals(falsyErr.cause, 0);
});

Deno.test("$.which and $.whichSync forward custom environment", async () => {
  const fileInfo = { isFile: true, isSymlink: false, mode: 0o755 };
  const fakeEnv = {
    env(key: string) {
      return key === "PATH" ? "/fake-bin" : undefined;
    },
    stat(path: string) {
      if (path === "/fake-bin/my-custom-tool") {
        return Promise.resolve(fileInfo);
      }
      return Promise.reject(new Error("not found"));
    },
    statSync(path: string) {
      if (path === "/fake-bin/my-custom-tool") {
        return fileInfo;
      }
      throw new Error("not found");
    },
    lstat(path: string) {
      return this.stat(path);
    },
    lstatSync(path: string) {
      return this.statSync(path);
    },
    readLink() {
      return Promise.reject(new Error("not a symlink"));
    },
    readLinkSync() {
      throw new Error("not a symlink");
    },
    isWindows: false,
  };
  assertEquals(await $.which("my-custom-tool", fakeEnv), "/fake-bin/my-custom-tool");
  assertEquals($.whichSync("my-custom-tool", fakeEnv), "/fake-bin/my-custom-tool");
});

Deno.test("$.log handles symbols and respects NO_COLOR for inspected objects", () => {
  const local$ = build$();
  const logs: string[] = [];
  local$.setInfoLogger((text: string) => logs.push(text));

  const prevNoColor = process.env.NO_COLOR;
  const prevForceColor = process.env.FORCE_COLOR;
  try {
    delete process.env.FORCE_COLOR;
    process.env.NO_COLOR = "1";
    local$.log(Symbol("sym"), { a: 1 });
    assertEquals(logs.length, 1);
    assert(logs[0].includes("Symbol(sym)"));
    assertEquals($.stripAnsi(logs[0]), logs[0]);
  } finally {
    if (prevNoColor == null) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prevNoColor;
    if (prevForceColor == null) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForceColor;
  }
});

Deno.test("$.all counts only CommandBuilders for tailDisplay sizing", async () => {
  const local$ = build$();
  let capturedMaxLines: ((ctx: { size: { rows: number } | undefined }) => number) | undefined;
  const origTailDisplay = CommandBuilder.prototype.tailDisplay;
  CommandBuilder.prototype.tailDisplay = function (opts?: any) {
    if (opts && typeof opts === "object" && typeof opts.maxLines === "function") {
      capturedMaxLines = opts.maxLines;
    }
    return origTailDisplay.call(this, opts);
  };
  try {
    const [cmdResult, p1, p2, p3] = await local$.all([
      local$`echo hi`.quiet(),
      Promise.resolve(1),
      Promise.resolve(2),
      Promise.resolve(3),
    ]);
    assertEquals(cmdResult.code, 0);
    assertEquals([p1, p2, p3], [1, 2, 3]);
    assert(capturedMaxLines != null);
    // with 1 CommandBuilder and 40 rows, 90% / 1 = 36 (not 40 * 0.9 / 4 = 9)
    assertEquals(capturedMaxLines({ size: { rows: 40 } }), 36);
  } finally {
    CommandBuilder.prototype.tailDisplay = origTailDisplay;
  }
});
