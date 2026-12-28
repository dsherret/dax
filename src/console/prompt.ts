import { styleText } from "./styleText.ts";
import { createSelection, Keys, resultOrExit, type SelectionOptions, undefinedOnAbort } from "./utils.ts";
import type { TextItem } from "@david/console-static-text";

/** Options for showing an input where the user enters a value. */
export interface PromptOptions {
  /** Message to display to the user. */
  message: string;
  /**
   * Default value.
   */
  default?: string;
  /**
   * Whether typed characters should be hidden by
   * a mask, optionally allowing a choice of mask
   * character (`*` by default) and whether or not
   * to keep the final character visible as the user
   * types (`false` by default).
   * @default `false`
   */
  mask?: PromptInputMask | boolean;
  /**
   * Whether to not clear the prompt text on selection.
   * @default `false`
   */
  noClear?: boolean;
  /**
   * Signal that cancels the prompt. Useful for timeouts
   * (`AbortSignal.timeout(...)`) or aborting the prompt when a concurrent
   * task completes.
   *
   * - `maybePrompt`: resolves to `undefined` on abort (same as ctrl+c).
   *   Callers that need to tell abort and ctrl+c apart can check
   *   `signal.aborted`.
   * - `prompt`: the returned promise rejects with `signal.reason`.
   */
  signal?: AbortSignal;
}

/** Configuration of the prompt input mask */
export interface PromptInputMask {
  /** The character used to mask input (`*` by default) */
  char?: string;
  /** Whether or not to keep the last character "unmasked" (`false` by default) */
  lastVisible?: boolean;
}

const defaultMask: Required<PromptInputMask> = { char: "*", lastVisible: false };

export function prompt(optsOrMessage: PromptOptions | string, options?: Omit<PromptOptions, "message">) {
  return runPrompt(resolvePromptOptions(optsOrMessage, options)).then(resultOrExit);
}

export function maybePrompt(optsOrMessage: PromptOptions | string, options?: Omit<PromptOptions, "message">) {
  const opts = resolvePromptOptions(optsOrMessage, options);
  return undefinedOnAbort(opts.signal, runPrompt(opts));
}

export function innerPrompt(
  opts: PromptOptions,
): Pick<SelectionOptions<string | undefined>, "render" | "onKey" | "onCancel"> {
  let mask = opts.mask ?? false;
  if (mask && typeof mask === "boolean") {
    mask = defaultMask;
  }

  const drawState: DrawState = {
    title: opts.message,
    inputText: opts.default ?? "",
    mask,
    hasCompleted: false,
  };

  return {
    render: () => render(drawState),
    onKey: (key) => {
      if (typeof key === "string") {
        drawState.inputText += key;
      } else {
        switch (key) {
          case Keys.Space:
            drawState.inputText += " ";
            break;
          case Keys.Backspace:
            drawState.inputText = removeLastCodePoint(drawState.inputText);
            break;
          case Keys.Enter:
            drawState.hasCompleted = true;
            return drawState.inputText;
        }
      }
      return undefined;
    },
    onCancel: () => {
      drawState.hasCompleted = true;
    },
  };
}

function resolvePromptOptions(
  optsOrMessage: PromptOptions | string,
  options?: Omit<PromptOptions, "message">,
): PromptOptions {
  return typeof optsOrMessage === "string"
    ? {
      message: optsOrMessage,
      ...options,
    }
    : optsOrMessage;
}

function runPrompt(opts: PromptOptions) {
  return createSelection({
    message: opts.message,
    noClear: opts.noClear,
    signal: opts.signal,
    ...innerPrompt(opts),
  });
}

interface DrawState {
  title: string;
  inputText: string;
  mask: PromptInputMask | false;
  hasCompleted: boolean;
}

function render(state: DrawState): TextItem[] {
  let { inputText } = state;
  if (state.mask) {
    const char = state.mask.char ?? defaultMask.char;
    const lastVisible = state.mask.lastVisible ?? defaultMask.lastVisible;

    const shouldShowLast = lastVisible && !state.hasCompleted;
    const codePoints = Array.from(inputText);
    const safeLengthMinusOne = Math.max(0, codePoints.length - 1);

    const masked = char.repeat(shouldShowLast ? safeLengthMinusOne : codePoints.length);
    const unmasked = shouldShowLast && codePoints.length > 0 ? codePoints[codePoints.length - 1] : "";

    inputText = `${masked}${unmasked}`;
  }

  return [
    styleText(["bold", "blue"], state.title)
    + " "
    + inputText
    + (state.hasCompleted ? "" : "\u2588"), // (block character)
  ];
}

function removeLastCodePoint(text: string): string {
  if (text.length === 0) {
    return text;
  }
  const last = text.charCodeAt(text.length - 1);
  // strip both code units of a surrogate pair instead of leaving a lone high surrogate
  if (last >= 0xdc00 && last <= 0xdfff && text.length >= 2) {
    const prev = text.charCodeAt(text.length - 2);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return text.slice(0, -2);
    }
  }
  return text.slice(0, -1);
}
