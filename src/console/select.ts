import { styleText } from "./styleText.ts";
import {
  createSelection,
  Keys,
  resultOrExit,
  SelectionItem,
  type SelectionOptions,
  undefinedOnAbort,
} from "./utils.ts";
import type { TextItem } from "@david/console-static-text";

/** Options for showing a selection that only has one result. */
export interface SelectOptions {
  /** Prompt text to show the user. */
  message: string;
  /** Initial selected option index. Defaults to 0. */
  initialIndex?: number;
  /** Options to show the user. */
  options: string[];
  /**
   * Whether to not clear the selection text on selection.
   * @default `false`
   */
  noClear?: boolean;
  /**
   * Signal that cancels the prompt.
   *
   * - `maybeSelect`: resolves to `undefined` on abort (same as ctrl+c).
   * - `select`: the returned promise rejects with `signal.reason`.
   */
  signal?: AbortSignal;
}

export function select(opts: SelectOptions) {
  return runSelect(opts).then(resultOrExit);
}

export function maybeSelect(opts: SelectOptions) {
  return undefinedOnAbort(opts.signal, runSelect(opts));
}

export function innerSelect(
  opts: SelectOptions,
): Pick<SelectionOptions<SelectionItem | undefined>, "render" | "onKey"> {
  const rawIndex = opts.initialIndex ?? 0;
  const normalizedIndex = Number.isFinite(rawIndex) ? Math.trunc(rawIndex) : 0;
  const activeIndex = ((normalizedIndex % opts.options.length) + opts.options.length) % opts.options.length;
  const drawState: DrawState = {
    title: opts.message,
    activeIndex,
    items: opts.options,
    hasCompleted: false,
  };

  return {
    render: () => render(drawState),
    onKey: (key) => {
      switch (key) {
        case Keys.Up:
          if (drawState.activeIndex === 0) {
            drawState.activeIndex = drawState.items.length - 1;
          } else {
            drawState.activeIndex--;
          }
          break;
        case Keys.Down:
          drawState.activeIndex = (drawState.activeIndex + 1) % drawState.items.length;
          break;
        case Keys.Enter:
          drawState.hasCompleted = true;
          return new SelectionItem(drawState.activeIndex, drawState.items[drawState.activeIndex]);
      }
    },
  };
}

interface DrawState {
  title: string;
  activeIndex: number;
  items: string[];
  hasCompleted: boolean;
}

function runSelect(opts: SelectOptions) {
  if (opts.options.length < 1) {
    throw new Error(`You must provide at least one option. (Prompt: '${opts.message}')`);
  }

  return createSelection({
    message: opts.message,
    noClear: opts.noClear,
    signal: opts.signal,
    ...innerSelect(opts),
  });
}

function render(state: DrawState): TextItem[] {
  const items: TextItem[] = [];
  items.push(styleText(["bold", "blue"], state.title));
  if (state.hasCompleted) {
    items.push({
      text: ` - ${state.items[state.activeIndex]}`,
      hangingIndent: 3,
    });
  } else {
    for (const [i, text] of state.items.entries()) {
      const prefix = i === state.activeIndex ? "> " : "  ";
      items.push({
        text: `${prefix}${text}`,
        hangingIndent: 2,
      });
    }
  }
  return items;
}
