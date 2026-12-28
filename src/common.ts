import { type Delay, delayToMs } from "@david/shell";

/** A timeout error. */
export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
  }

  override get name(): string {
    return "TimeoutError";
  }
}

/** An iterator that returns a new delay each time. */
export interface DelayIterator {
  next(): number;
}

export function delayToIterator(delay: Delay | DelayIterator): DelayIterator {
  if (typeof delay !== "number" && typeof delay !== "string") {
    return delay;
  }
  const ms = delayToMs(delay);
  return {
    next() {
      return ms;
    },
  };
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value != null
    && (typeof value === "object" || typeof value === "function")
    && typeof (value as PromiseLike<unknown>).then === "function";
}

export function formatMillis(ms: number): string {
  if (ms < 1000) {
    const formatted = formatValue(ms);
    return `${formatted} ${pluralize("millisecond", formatted)}`;
  } else if (ms < 60 * 1000) {
    const formatted = formatValue(ms / 1000);
    return `${formatted} ${pluralize("second", formatted)}`;
  } else {
    const formatted = formatValue(ms / 60 / 1000);
    return `${formatted} ${pluralize("minute", formatted)}`;
  }

  function formatValue(value: number) {
    const text = value.toFixed(2);
    if (text.endsWith(".00")) {
      return value.toFixed(0);
    } else if (text.endsWith("0")) {
      return value.toFixed(1);
    } else {
      return text;
    }
  }

  function pluralize(text: string, formattedValue: string) {
    const suffix = formattedValue === "1" ? "" : "s";
    return text + suffix;
  }
}

export function filterEmptyRecordValues<TValue>(record: Record<string, TValue | undefined>): Record<string, TValue> {
  const result: Record<string, TValue> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value != null) {
      result[key] = value;
    }
  }
  return result;
}

export function getFileNameFromUrl(url: string | URL): string | undefined {
  const parsedUrl = url instanceof URL ? url : new URL(url);
  const fileName = parsedUrl.pathname.split("/").at(-1);
  return fileName?.length === 0 ? undefined : fileName;
}
