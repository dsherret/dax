import { styleText } from "./styleText.ts";
import type { TextItem } from "@david/console-static-text";
import {
  createSelection,
  Keys,
  resultOrExit,
  SelectionItem,
  type SelectionOptions,
  undefinedOnAbort,
} from "./utils.ts";

/** Single options within a multi-select option. */
export interface MultiSelectOption {
  /** Text to display for this option. */
  text: string;
  /** Whether it is selected by default. */
  selected?: boolean;
}

/** Options for showing a selection that has multiple possible values. */
export interface MultiSelectOptions {
  /** Prompt text to show the user. */
  message: string;
  /** Options to show the user. */
  options: (string | MultiSelectOption)[];
  /**
   * Whether to not clear the prompt text on selection.
   * @default `false`
   */
  noClear?: boolean;
  /**
   * Signal that cancels the prompt.
   *
   * - `maybeMultiSelect`: resolves to `undefined` on abort (same as ctrl+c).
   * - `multiSelect`: the returned promise rejects with `signal.reason`.
   */
  signal?: AbortSignal;
}

export function multiSelect(opts: MultiSelectOptions) {
  return runMultiSelect(opts).then(resultOrExit);
}

export function maybeMultiSelect(opts: MultiSelectOptions) {
  return undefinedOnAbort(opts.signal, runMultiSelect(opts));
}

export function innerMultiSelect(
  opts: MultiSelectOptions,
): Pick<SelectionOptions<SelectionItem[] | undefined>, "render" | "onKey"> {
  const drawState: DrawState = {
    title: opts.message,
    activeIndex: 0,
    items: opts.options.map((option) => {
      if (typeof option === "string") {
        option = {
          text: option,
        };
      }
      return {
        selected: option.selected ?? false,
        text: option.text,
      };
    }),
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
        case Keys.Space: {
          const item = drawState.items[drawState.activeIndex];
          item.selected = !item.selected;
          break;
        }
        case Keys.Enter:
          drawState.hasCompleted = true;
          return drawState
            .items
            .map((item, index) => [item, index] as const)
            .filter(([item]) => item.selected)
            .map(([item, index]) => new SelectionItem(index, item.text));
      }
      return undefined;
    },
  };
}

interface DrawState {
  title: string;
  activeIndex: number;
  items: ItemDrawState[];
  hasCompleted: boolean;
}

interface ItemDrawState {
  selected: boolean;
  text: string;
}

function runMultiSelect(opts: MultiSelectOptions) {
  if (opts.options.length === 0) {
    throw new Error(`You must provide at least one option. (Prompt: '${opts.message}')`);
  }

  return createSelection({
    message: opts.message,
    noClear: opts.noClear,
    signal: opts.signal,
    ...innerMultiSelect(opts),
  });
}

function render(state: DrawState): TextItem[] {
  const items: TextItem[] = [];
  items.push(styleText(["bold", "blue"], state.title));
  if (state.hasCompleted) {
    if (state.items.some((i) => i.selected)) {
      for (const item of state.items) {
        if (item.selected) {
          items.push({
            text: ` - ${item.text}`,
            hangingIndent: 3,
          });
        }
      }
    } else {
      items.push(styleText("italic", " <None>"));
    }
  } else {
    for (const [i, item] of state.items.entries()) {
      const prefix = i === state.activeIndex ? "> " : "  ";
      items.push({
        text: `${prefix}[${item.selected ? "x" : " "}] ${item.text}`,
        hangingIndent: 6,
      });
    }
  }
  return items;
}
