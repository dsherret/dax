import { assertEquals } from "@std/assert";
import { renderTextItems, stripAnsiCodes } from "@david/console-static-text";
import { innerSelect } from "./select.ts";
import { createTester } from "./testUtils.ts";
import { Keys, SelectionItem } from "./utils.ts";

Deno.test("should render", () => {
  const tester = createTester(innerSelect({
    message: "Some question?",
    options: [
      "Option 1",
      "Option 2",
    ],
  }));

  assertEquals(
    tester.getText(),
    [
      "Some question?",
      "> Option 1",
      "  Option 2",
    ].join("\r\n"),
  );

  assertEquals(tester.onKey(Keys.Down), undefined);
  assertEquals(
    tester.getText(),
    [
      "Some question?",
      "  Option 1",
      "> Option 2",
    ].join("\r\n"),
  );

  assertEquals(tester.onKey(Keys.Down), undefined);
  assertEquals(
    tester.getText(),
    [
      "Some question?",
      "> Option 1",
      "  Option 2",
    ].join("\r\n"),
  );
  assertEquals(tester.onKey(Keys.Up), undefined);
  assertEquals(
    tester.getText(),
    [
      "Some question?",
      "  Option 1",
      "> Option 2",
    ].join("\r\n"),
  );
  assertEquals(tester.onKey(Keys.Enter), new SelectionItem(1, "Option 2"));
  assertEquals(
    tester.getText(),
    [
      "Some question?",
      " - Option 2",
    ].join("\r\n"),
  );
});

Deno.test("should normalize negative and non-integer initialIndex", () => {
  for (
    const [initialIndex, expectedIndex, expectedValue] of [
      [-1, 2, "c"],
      [-4, 2, "c"],
      [5, 2, "c"],
      [1.9, 1, "b"],
      [-0, 0, "a"],
      [Number.NaN, 0, "a"],
      [Number.POSITIVE_INFINITY, 0, "a"],
      [Number.NEGATIVE_INFINITY, 0, "a"],
    ] as const
  ) {
    const tester = createTester(innerSelect({
      message: "Pick?",
      options: ["a", "b", "c"],
      initialIndex,
    }));
    const selected = tester.onKey(Keys.Enter);
    assertEquals(selected, new SelectionItem(expectedIndex, expectedValue));
    assertEquals(Object.is(selected?.index, expectedIndex), true);
  }
});

Deno.test("should apply hangingIndent when wrapping long options", () => {
  const renderer = innerSelect({
    message: "Pick?",
    options: ["A very long option text"],
  });
  const text = stripAnsiCodes(renderTextItems(renderer.render(), { columns: 15, rows: 10 }) ?? "");
  assertEquals(
    text,
    [
      "Pick?",
      "> A very long o",
      "  ption text",
    ].join("\r\n"),
  );
  renderer.onKey(Keys.Enter);
  const completedText = stripAnsiCodes(renderTextItems(renderer.render(), { columns: 15, rows: 10 }) ?? "");
  assertEquals(
    completedText,
    [
      "Pick?",
      " - A very long",
      "   option text",
    ].join("\r\n"),
  );
});
