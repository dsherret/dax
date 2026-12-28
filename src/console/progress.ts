import { isPromiseLike } from "../common.ts";
import { styleText } from "./styleText.ts";
import {
  type ConsoleSize,
  type DeferredItem,
  maybeConsoleSize,
  renderTextItems,
  staticText,
  type TextItem,
} from "@david/console-static-text";
import { isOutputTty } from "./utils.ts";
import { logger, LoggerRefreshItemKind } from "./logger.ts";

/** Options for showing progress. */
export interface ProgressOptions {
  /** Prefix message/word that will be displayed in green. */
  prefix?: string;
  /** Message to show after the prefix in white. */
  message?: string;
  /**
   * Optional length if known.
   *
   * If this is undefined then the progress will be indeterminate.
   */
  length?: number;
  /** Do not clear the progress bar when finishing it. */
  noClear?: boolean;
}

/** A progress bar instance created via `$.progress(...)`. */
export class ProgressBar {
  #state: RenderState;
  #pb: DeferredItem;
  #withCount = 0;
  #onLog: (...data: any[]) => void;
  #noClear: boolean;

  /** @internal */
  constructor(onLog: (...data: any[]) => void, opts: ProgressOptions) {
    if (arguments.length !== 2) {
      throw new Error("Invalid usage. Create the progress bar via `$.progress`.");
    }
    this.#onLog = onLog;
    this.#state = {
      message: opts.message,
      prefix: opts.prefix,
      length: opts.length,
      currentPos: 0,
      tickCount: 0,
      hasCompleted: false,
      kind: "raw",
    };
    this.#pb = addProgressBar((size) => {
      this.#state.tickCount++;
      return renderProgressBar(this.#state, size);
    });
    this.#noClear = opts.noClear ?? false;

    this.#logIfNonInteractive();
  }

  /** Sets the prefix message/word, which will be displayed in green. */
  prefix(prefix: string | undefined): this {
    this.#state.prefix = prefix;
    if (prefix != null && prefix.length > 0) {
      this.#logIfNonInteractive();
    }
    return this;
  }

  /** Sets the message the progress bar will display after the prefix in white. */
  message(message: string | undefined): this {
    this.#state.message = message;

    if (message != null && message.length > 0) {
      this.#logIfNonInteractive();
    }
    return this;
  }

  /** Sets how to format the length values. */
  kind(kind: "raw" | "bytes"): this {
    this.#state.kind = kind;
    return this;
  }

  #logIfNonInteractive() {
    if (isOutputTty) {
      return;
    }
    const prefix = this.#state.prefix ?? "";
    const message = this.#state.message ?? "";
    const text = prefix.length > 0 && message.length > 0 ? `${prefix} ${message}` : prefix + message;
    if (text.length > 0) {
      this.#onLog(text);
    }
  }

  /** Sets the current position of the progress bar. */
  position(position: number): this {
    this.#state.currentPos = position;
    return this;
  }

  /** Increments the position of the progress bar. */
  increment(inc = 1): this {
    this.#state.currentPos += inc;
    return this;
  }

  /** Sets the total length of the progress bar. */
  length(size: number | undefined): this {
    this.#state.length = size;
    return this;
  }

  /** Whether the progress bar should output a summary when finished. */
  noClear(value = true): this {
    this.#noClear = value;
    return this;
  }

  /** Forces a render to the console. */
  forceRender(): void {
    return staticText.refresh();
  }

  /** Finish showing the progress bar. */
  finish(): void {
    if (removeProgressBar(this.#pb)) {
      this.#state.hasCompleted = true;
      if (this.#noClear && isOutputTty) {
        const size = maybeConsoleSize();
        const text = renderTextItems(renderProgressBar(this.#state, size), size);
        if (text != null && text.length > 0) {
          this.#onLog(text);
        }
      }
    }
  }

  /** Does the provided action and will call `.finish()` when this is the last `.with(...)` action that runs. */
  with<TResult>(action: () => PromiseLike<TResult>): Promise<TResult>;
  with<TResult>(action: () => TResult): TResult;
  with<TResult>(action: () => PromiseLike<TResult> | TResult): Promise<TResult> | TResult {
    this.#withCount++;
    let wasAsync = false;
    try {
      const result = action();
      if (isPromiseLike(result)) {
        wasAsync = true;
        return Promise.resolve(result).finally(() => {
          this.#decrementWith();
        });
      } else {
        return result;
      }
    } finally {
      if (!wasAsync) {
        this.#decrementWith();
      }
    }
  }

  #decrementWith() {
    this.#withCount--;
    if (this.#withCount === 0) {
      this.finish();
    }
  }
}

interface RenderState {
  message: string | undefined;
  prefix: string | undefined;
  length: number | undefined;
  currentPos: number;
  tickCount: number;
  hasCompleted: boolean;
  kind: "raw" | "bytes";
}

const tickStrings = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function renderProgressBar(state: RenderState, size: ConsoleSize | undefined): TextItem[] {
  const hasPrefix = state.prefix != null && state.prefix.length > 0;
  const hasMessage = state.message != null && state.message.length > 0;
  if (state.hasCompleted) {
    let text = "";
    if (hasPrefix) {
      text += styleText("green", state.prefix!);
    }
    if (hasMessage) {
      if (text.length > 0) {
        text += " ";
      }
      text += state.message!;
    }
    return text.length > 0 ? [text] : [];
  } else if (state.length == null || state.length <= 0 || !Number.isFinite(state.length)) {
    let text = styleText("green", tickStrings[Math.abs(state.tickCount) % tickStrings.length]);
    if (hasPrefix) {
      text += ` ${styleText("green", state.prefix!)}`;
    }
    if (hasMessage) {
      text += ` ${state.message!}`;
    }
    if (Number.isFinite(state.currentPos) && state.currentPos > 0) {
      const currentPosText = state.kind === "bytes" ? humanDownloadSize(state.currentPos) : state.currentPos.toString();
      text += ` (${currentPosText}/?)`;
    }
    return [text];
  } else {
    let firstLine = "";
    if (hasPrefix) {
      firstLine += styleText("green", state.prefix!);
    }
    if (hasMessage) {
      if (firstLine.length > 0) {
        firstLine += " ";
      }
      firstLine += state.message!;
    }
    const rawPercent = Number.isFinite(state.currentPos) ? state.currentPos / state.length : 0;
    const percent = Math.max(0, Math.min(rawPercent, 1));
    const currentPosText = state.kind === "bytes"
      ? humanDownloadSize(state.currentPos, state.length)
      : state.currentPos.toString();
    const lengthText = state.kind === "bytes" ? humanDownloadSize(state.length) : state.length.toString();
    const maxWidth = size == null ? 75 : Math.max(10, Math.min(75, size.columns - 5));
    const sameLineTextWidth = 6 + (lengthText.length * 2) + state.length.toString().length * 2;
    const totalBars = Math.max(1, maxWidth - sameLineTextWidth);
    const completedBars = Math.floor(totalBars * percent);
    let secondLine = "";

    secondLine += "[";
    if (completedBars != totalBars) {
      if (completedBars > 0) {
        secondLine += styleText("cyan", "#".repeat(completedBars - 1) + ">");
      }
      secondLine += styleText("blue", "-".repeat(totalBars - completedBars));
    } else {
      secondLine += styleText("cyan", "#".repeat(completedBars));
    }
    secondLine += `] (${currentPosText}/${lengthText})`;

    const result = [];
    if (firstLine.length > 0) {
      result.push(firstLine);
    }
    result.push(secondLine);
    return result;
  }
}

const progressBars: DeferredItem[] = [];

function addProgressBar(render: DeferredItem): DeferredItem {
  progressBars.push(render);
  refresh();
  return render;
}

function removeProgressBar(pb: DeferredItem) {
  const index = progressBars.indexOf(pb);
  if (index === -1) {
    return false;
  }
  progressBars.splice(index, 1);
  refresh();
  return true;
}

function refresh() {
  logger.setItems(
    LoggerRefreshItemKind.ProgressBars,
    progressBars,
  );
}

export function isShowingProgressBars() {
  return isOutputTty && progressBars.length > 0;
}

const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB", "ZiB", "YiB"];

export function humanDownloadSize(byteCount: number, totalBytes?: number) {
  const safeBytes = Number.isFinite(byteCount) && byteCount > 0 ? byteCount : 0;
  const rawBasis = totalBytes ?? safeBytes;
  const exponentBasis = Number.isFinite(rawBasis) && rawBasis > 0 ? rawBasis : 0;
  const exponent = exponentBasis > 0
    ? Math.min(units.length - 1, Math.max(0, Math.floor(Math.log(exponentBasis) / Math.log(1024))))
    : 0;
  const unit = units[exponent];
  const prettyBytes = exponent === 0
    ? Math.floor(safeBytes).toFixed(0)
    : (Math.floor(safeBytes / Math.pow(1024, exponent) * 100) / 100).toFixed(2);
  return `${prettyBytes} ${unit}`;
}
