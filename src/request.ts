import { Path } from "@david/path";
import { type Delay, delayToMs, type WriteFileOptions } from "@david/shell";
import { symbols } from "@david/shell/internal";
import process from "node:process";
import { filterEmptyRecordValues, formatMillis, getFileNameFromUrl, TimeoutError } from "./common.ts";
import type { ProgressBar } from "./console/mod.ts";

interface RequestBuilderState {
  noThrow: boolean | number[];
  url: string | URL | undefined;
  body: BodyInit | undefined;
  cache: RequestCache | undefined;
  headers: Record<string, string | undefined>;
  integrity: string | undefined;
  keepalive: boolean | undefined;
  method: string | undefined;
  mode: RequestMode | undefined;
  progressBarFactory: ((message: string) => ProgressBar) | undefined;
  redirect: RequestRedirect | undefined;
  referrer: string | undefined;
  referrerPolicy: ReferrerPolicy | undefined;
  progressOptions: { noClear: boolean } | undefined;
  onProgress: ((event: ProgressEvent) => void)[];
  timeout: number | undefined;
  signal: AbortSignal | undefined;
  beforeRequest: BeforeRequestCallback[] | undefined;
}

/** Callback invoked before a request is sent.
 *
 * Receives the current builder and may return a (possibly modified) builder
 * to use for the request. Returning the builder unchanged — or returning
 * nothing — is a no-op.
 *
 * The builder passed to the callback is wrapped in a Proxy that hides its
 * `.then`, so it isn't detected as a thenable by the JavaScript Promise
 * machinery. That makes it safe to `return builder.header(...)` from an
 * `async` function without the runtime recursively unwrapping the thenable
 * and triggering a fetch. Methods like `.header(...)` that return a new
 * builder return another such wrapped Proxy.
 *
 * The return type is loose because TypeScript infers the async return type
 * by following `PromiseLike` (the same logic the runtime uses), so e.g.
 * `async b => b.header(...)` is inferred as `Promise<RequestResponse>`.
 */
export type BeforeRequestCallback = (
  builder: RequestBuilder,
) =>
  | RequestBuilder
  | Promise<RequestBuilder>
  | Promise<RequestResponse>
  | void
  | Promise<void>;

/** Event passed to an `onProgress` callback as bytes are received. */
export interface ProgressEvent {
  /** Cumulative number of bytes received so far. */
  loaded: number;
  /** Total number of bytes expected from the `content-length` header,
   * or `undefined` if not provided by the server.
   */
  total: number | undefined;
}

/** @internal */
export const withProgressBarFactorySymbol: unique symbol = Symbol();

let pipeToResolvedPath!: (
  response: RequestResponse,
  filePath: Path,
  options: WriteFileOptions | undefined,
) => Promise<Path>;
let pipeToPathWithBaseDir!: (
  response: RequestResponse,
  filePathOrOptions: string | URL | Path | WriteFileOptions | undefined,
  maybeOptions: WriteFileOptions | undefined,
  baseDir: Path,
) => Promise<Path>;

/**
 * Builder API for downloading files.
 */
export class RequestBuilder implements PromiseLike<RequestResponse> {
  #state: Readonly<RequestBuilderState> | undefined = undefined;

  #getClonedState(): RequestBuilderState {
    const state = this.#state;
    if (state == null) {
      return this.#getDefaultState();
    }
    return {
      // be explicit here in order to force evaluation
      // of each property on a case by case basis
      noThrow: typeof state.noThrow === "boolean" ? state.noThrow : [...state.noThrow],
      url: state.url,
      body: state.body,
      cache: state.cache,
      headers: { ...state.headers },
      integrity: state.integrity,
      keepalive: state.keepalive,
      method: state.method,
      mode: state.mode,
      redirect: state.redirect,
      referrer: state.referrer,
      referrerPolicy: state.referrerPolicy,
      progressBarFactory: state.progressBarFactory,
      progressOptions: state.progressOptions == null ? undefined : {
        ...state.progressOptions,
      },
      onProgress: [...state.onProgress],
      timeout: state.timeout,
      signal: state.signal,
      beforeRequest: state.beforeRequest == null ? undefined : [...state.beforeRequest],
    };
  }

  #getDefaultState(): RequestBuilderState {
    return {
      noThrow: false,
      url: undefined,
      body: undefined,
      cache: undefined,
      headers: {},
      integrity: undefined,
      keepalive: undefined,
      method: undefined,
      mode: undefined,
      redirect: undefined,
      referrer: undefined,
      referrerPolicy: undefined,
      progressBarFactory: undefined,
      progressOptions: undefined,
      onProgress: [],
      timeout: undefined,
      signal: undefined,
      beforeRequest: undefined,
    };
  }

  #newWithState(action: (state: RequestBuilderState) => void): RequestBuilder {
    const builder = new RequestBuilder();
    const state = this.#getClonedState();
    action(state);
    builder.#state = state;
    return builder;
  }

  [symbols.readable](): ReadableStream<Uint8Array> {
    const self = this;
    const cancelController = new AbortController();
    let streamReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let response: RequestResponse | undefined;
    let wasCancelled = false;
    return new ReadableStream({
      async start() {
        try {
          response = await self.#fetch(cancelController.signal);
        } catch (err) {
          if (wasCancelled) {
            return;
          }
          throw err;
        }
        if (wasCancelled) {
          await response.cancelBody();
          return;
        }
        if (response.response.body == null) {
          return;
        }
        streamReader = response.readable.getReader();
      },
      async pull(controller) {
        if (wasCancelled) {
          try {
            controller.close();
          } catch {
            // ignore
          }
          return;
        }
        if (streamReader == null) {
          if (response?.signal?.aborted) {
            controller.error(response.signal.reason);
          } else {
            controller.close();
          }
          return;
        }
        try {
          const { done, value } = await streamReader.read();
          if (wasCancelled) {
            try {
              controller.close();
            } catch {
              // ignore
            }
            return;
          }
          if (done || value == null) {
            try {
              streamReader.releaseLock();
            } catch {
              // ignore
            }
            streamReader = undefined;
            if (response?.signal?.aborted) {
              controller.error(response.signal.reason);
            } else {
              controller.close();
            }
          } else {
            controller.enqueue(value);
          }
        } catch (err) {
          // make sure the underlying response body is released so we don't leak it
          try {
            streamReader?.releaseLock();
          } catch {
            // ignore
          }
          streamReader = undefined;
          try {
            await response?.cancelBody();
          } catch {
            // ignore
          }
          throw err;
        }
      },
      async cancel(reason?: any) {
        wasCancelled = true;
        if (response == null) {
          cancelController.abort(reason);
        }
        const currentReader = streamReader;
        streamReader = undefined;
        try {
          if (currentReader != null) {
            await currentReader.cancel(reason);
          }
        } catch {
          // ignore
        }
        try {
          currentReader?.releaseLock();
        } catch {
          // ignore
        }
        try {
          await response?.cancelBody();
        } catch {
          // ignore
        }
      },
    });
  }

  then<TResult1 = RequestResponse, TResult2 = never>(
    onfulfilled?: ((value: RequestResponse) => TResult1 | PromiseLike<TResult1>) | null | undefined,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null | undefined,
  ): PromiseLike<TResult1 | TResult2> {
    return this.fetch().then(onfulfilled, onrejected);
  }

  /** Fetches and gets the response. */
  fetch(): Promise<RequestResponse> {
    return this.#fetch();
  }

  #fetch(cancelSignal?: AbortSignal): Promise<RequestResponse> {
    return this.#resolveStateForRequest()
      .then((state) => makeRequest(state, cancelSignal))
      .catch((err) => {
        if (err instanceof TimeoutError) {
          Error.captureStackTrace(err, TimeoutError);
        }
        return Promise.reject(err);
      });
  }

  async #resolveStateForRequest(): Promise<RequestBuilderState> {
    const callbacks = this.#state?.beforeRequest;
    if (callbacks == null || callbacks.length === 0) {
      return this.#getClonedState();
    }
    // strip the hooks before running them so the builder passed to each
    // callback can't accidentally recurse by appending to its own beforeRequest list
    let builder: RequestBuilder = this.#newWithState((state) => {
      state.beforeRequest = undefined;
    });
    for (const cb of callbacks) {
      // wrap in a non-thenable Proxy so `return builder.header(...)` from an
      // async callback isn't unwrapped (and re-fetched) by Promise machinery
      const proxy = wrapNonThenable(builder);
      const result = (await (cb(proxy) as any)) as unknown;
      builder = unwrapBuilder(result) ?? builder;
    }
    return builder.#getClonedState();
  }

  /** Specifies the URL to send the request to. */
  url(value: string | URL | undefined): RequestBuilder {
    return this.#newWithState((state) => {
      state.url = value;
    });
  }

  /** Sets multiple headers at the same time via an object literal. */
  header(items: Record<string, string | undefined>): RequestBuilder;
  /** Sets a header to send with the request. */
  header(name: string, value: string | undefined): RequestBuilder;
  header(nameOrItems: string | Record<string, string | undefined>, value?: string) {
    return this.#newWithState((state) => {
      if (typeof nameOrItems === "string") {
        setHeader(state, nameOrItems, value);
      } else {
        for (const [name, value] of Object.entries(nameOrItems)) {
          setHeader(state, name, value);
        }
      }
    });

    function setHeader(state: RequestBuilderState, name: string, value: string | undefined) {
      name = name.toUpperCase(); // case insensitive
      state.headers[name] = value;
    }
  }

  /**
   * Do not throw if a non-2xx status code is received.
   *
   * By default the request builder will throw when
   * receiving a non-2xx status code. Specify this
   * to have it not throw.
   */
  noThrow(value?: boolean): RequestBuilder;
  /**
   * Do not throw if a non-2xx status code is received
   * except for these excluded provided status codes.
   *
   * This overload may be especially useful when wanting to ignore
   * 404 status codes and have it return undefined instead. For example:
   *
   * ```ts
   * const data = await $.request(`https://crates.io/api/v1/crates/${crateName}`)
   *   .noThrow(404)
   *   .json<CratesIoMetadata | undefined>();
   * ```
   *
   * Note, use multiple arguments to ignore multiple status codes (ex. `.noThrow(400, 404)`) as
   * multiple calls to `.noThrow()` will overwrite the previous.
   */
  noThrow(exclusionStatusCode: number, ...additional: number[]): RequestBuilder;
  noThrow(value?: boolean | number, ...additional: number[]) {
    return this.#newWithState((state) => {
      if (typeof value === "boolean" || value == null) {
        state.noThrow = value ?? true;
      } else {
        state.noThrow = [value, ...additional];
      }
    });
  }

  body(value: BodyInit | undefined): RequestBuilder {
    return this.#newWithState((state) => {
      state.body = value;
    });
  }

  cache(value: RequestCache | undefined): RequestBuilder {
    return this.#newWithState((state) => {
      state.cache = value;
    });
  }

  integrity(value: string | undefined): RequestBuilder {
    return this.#newWithState((state) => {
      state.integrity = value;
    });
  }

  keepalive(value: boolean): RequestBuilder {
    return this.#newWithState((state) => {
      state.keepalive = value;
    });
  }

  method(value: string): RequestBuilder {
    return this.#newWithState((state) => {
      state.method = value;
    });
  }

  mode(value: RequestMode): RequestBuilder {
    return this.#newWithState((state) => {
      state.mode = value;
    });
  }

  /** @internal */
  [withProgressBarFactorySymbol](factory: (message: string) => ProgressBar): RequestBuilder {
    return this.#newWithState((state) => {
      state.progressBarFactory = factory;
    });
  }

  redirect(value: RequestRedirect): RequestBuilder {
    return this.#newWithState((state) => {
      state.redirect = value;
    });
  }

  referrer(value: string | undefined): RequestBuilder {
    return this.#newWithState((state) => {
      state.referrer = value;
    });
  }

  referrerPolicy(value: ReferrerPolicy | undefined): RequestBuilder {
    return this.#newWithState((state) => {
      state.referrerPolicy = value;
    });
  }

  /** Shows a progress bar while downloading with the provided options. */
  showProgress(opts: { noClear?: boolean }): RequestBuilder;
  /** Shows a progress bar while downloading. */
  showProgress(show?: boolean): RequestBuilder;
  showProgress(value?: { noClear?: boolean } | boolean) {
    return this.#newWithState((state) => {
      if (value === true || value == null) {
        state.progressOptions = { noClear: false };
      } else if (value === false) {
        state.progressOptions = undefined;
      } else {
        state.progressOptions = {
          noClear: value.noClear ?? false,
        };
      }
    });
  }

  /** Adds a callback that is invoked as bytes are received from the response body.
   *
   * The callback fires once per chunk read from the network with the cumulative
   * number of bytes received and the total expected size (from the `content-length`
   * header, or `undefined` if the server didn't provide one). Multiple callbacks
   * may be registered by calling this method repeatedly; each is invoked in the
   * order it was added.
   */
  onProgress(callback: (event: ProgressEvent) => void): RequestBuilder {
    return this.#newWithState((state) => {
      state.onProgress.push(callback);
    });
  }

  /** Timeout the request after the specified delay throwing a `TimeoutError`. */
  timeout(delay: Delay | undefined): RequestBuilder {
    return this.#newWithState((state) => {
      state.timeout = delay == null ? undefined : delayToMs(delay);
    });
  }

  /** Sets an abort signal for the request. When the signal is
   * aborted, the request will be cancelled.
   */
  signal(signal: AbortSignal): RequestBuilder {
    return this.#newWithState((state) => {
      state.signal = signal;
    });
  }

  /** Registers a callback that runs just before each request is sent.
   *
   * The callback receives the current builder and may return a (possibly
   * modified) builder to use for the request. Useful for asynchronously
   * resolving values such as auth tokens.
   *
   * ```ts
   * $.request(url).beforeRequest(async (builder) => {
   *   return builder.header("Authorization", `Bearer ${await getAccessToken()}`);
   * });
   * ```
   *
   * Multiple `.beforeRequest(...)` calls compose: each registered callback runs
   * in the order it was added, with the builder produced by the previous one.
   *
   * The builder passed to the callback is in a special "passthrough" mode so
   * its `.then(...)` resolves with the builder itself (instead of fetching) —
   * this is what makes `return builder.header(...)` from an `async` function
   * safe. If you construct a fresh `new RequestBuilder()` inside the callback,
   * return it as `{ requestBuilder: ... }` to avoid accidental fetching.
   */
  beforeRequest(callback: BeforeRequestCallback): RequestBuilder {
    return this.#newWithState((state) => {
      state.beforeRequest = state.beforeRequest == null ? [callback] : [...state.beforeRequest, callback];
    });
  }

  /** Fetches and gets the response as an array buffer. */
  async arrayBuffer(): Promise<ArrayBuffer> {
    const response = await this.fetch();
    return response.arrayBuffer();
  }

  /** Fetches and gets the response as a blob. */
  async blob(): Promise<Blob> {
    const response = await this.fetch();
    return response.blob();
  }

  /** Fetches and gets the response as form data. */
  async formData(): Promise<FormData> {
    const response = await this.fetch();
    return response.formData();
  }

  /** Fetches and gets the response as JSON additionally setting
   * a JSON accept header if not set. */
  async json<TResult = any>(): Promise<TResult> {
    let builder: RequestBuilder = this;
    const acceptHeaderName = "ACCEPT";
    if (
      builder.#state == null
      || !Object.hasOwn(builder.#state.headers, acceptHeaderName)
    ) {
      builder = builder.header(acceptHeaderName, "application/json");
    }
    const response = await builder.fetch();
    return response.json<TResult>();
  }

  /** Fetches and gets the response as text. */
  async text(): Promise<string> {
    const response = await this.fetch();
    return response.text();
  }

  /** Pipes the response body to the provided writable stream. */
  async pipeTo(dest: WritableStream<Uint8Array>, options?: StreamPipeOptions): Promise<void> {
    const response = await this.fetch();
    return await response.pipeTo(dest, options);
  }

  /**
   * Pipes the response body to a file.
   *
   * @remarks The path will be derived from the request's url
   * and downloaded to the current working directory.
   *
   * @returns The path reference of the downloaded file.
   */
  async pipeToPath(options?: WriteFileOptions): Promise<Path>;
  /**
   * Pipes the response body to a file.
   *
   * @remarks If no path is provided then it will be derived from the
   * request's url and downloaded to the current working directory.
   *
   * @returns The path reference of the downloaded file.
   */
  async pipeToPath(
    path?: string | URL | Path | undefined,
    options?: WriteFileOptions,
  ): Promise<Path>;
  async pipeToPath(
    filePathOrOptions?: string | URL | Path | WriteFileOptions,
    maybeOptions?: WriteFileOptions,
  ) {
    // Do not derive from the response url because that could cause the server
    // to be able to overwrite whatever file it wants locally, which would be
    // a security issue.
    // Additionally, resolve the path immediately in case the user changes their cwd
    // while the response is being fetched.
    const baseDir = new Path(process.cwd());
    if ((this.#state?.beforeRequest?.length ?? 0) > 0) {
      const { filePath, options } = parsePipeToPathArgs(filePathOrOptions, maybeOptions, baseDir);
      options?.signal?.throwIfAborted();
      const response = await this.fetch();
      return await pipeToPathWithBaseDir(response, filePath, options, baseDir);
    }
    const { filePath, options } = resolvePipeToPathParams(
      filePathOrOptions,
      maybeOptions,
      this.#state?.url,
      baseDir,
    );
    options?.signal?.throwIfAborted();
    const response = await this.fetch();
    return await pipeToResolvedPath(response, filePath, options);
  }

  /** Pipes the response body through the provided transform. */
  async pipeThrough<T>(transform: {
    writable: WritableStream<Uint8Array>;
    readable: ReadableStream<T>;
  }): Promise<ReadableStream<T>> {
    const response = await this.fetch();
    return response.pipeThrough(transform);
  }
}

interface RequestAbortController {
  controller: AbortController;
  /** Whether clearTimeout releases an active timer or signal listener. */
  hasCleanup?: boolean;
  /** Clears the timeout that may be set if there's a delay */
  clearTimeout(): void;
}

/** Response of making a request where the body can be read. */
export class RequestResponse {
  static {
    pipeToResolvedPath = (response, filePath, options) => response.#pipeToResolvedPath(filePath, options);
    pipeToPathWithBaseDir = (response, filePathOrOptions, maybeOptions, baseDir) =>
      response.#pipeToPathWithBaseDir(filePathOrOptions, maybeOptions, baseDir);
  }

  #response: Response;
  #downloadResponse: Response;
  #originalUrl: string;
  #abortController: RequestAbortController;
  #readable: ReadableStream<Uint8Array> | undefined;
  #cancelStream: ((reason?: unknown) => Promise<void>) | undefined;
  #finishProgress: (() => void) | undefined;

  /** @internal */
  constructor(opts: {
    response: Response;
    originalUrl: string;
    progressBar: ProgressBar | undefined;
    onProgress: ((event: ProgressEvent) => void)[];
    contentLength: number | undefined;
    abortController: RequestAbortController;
  }) {
    this.#originalUrl = opts.originalUrl;
    this.#response = opts.response;
    this.#abortController = opts.abortController;
    if (opts.response.body == null) {
      opts.progressBar?.finish();
      opts.abortController.clearTimeout();
      this.#downloadResponse = opts.response;
    } else if (opts.progressBar != null || opts.onProgress.length > 0) {
      const tracked = createTrackedBodyStream({
        upstreamBody: opts.response.body,
        abortController: opts.abortController,
        progressBar: opts.progressBar,
        onProgress: opts.onProgress,
        contentLength: opts.contentLength,
      });
      this.#cancelStream = tracked.cancel;
      this.#finishProgress = tracked.finish;
      this.#downloadResponse = new Response(tracked.stream, { headers: opts.response.headers });
    } else {
      this.#downloadResponse = opts.response;
    }
  }

  /** Raw response. */
  get response(): Response {
    return this.#response;
  }

  /** Response headers. */
  get headers(): Headers {
    return this.#response.headers;
  }

  /** If the response had a 2xx code. */
  get ok(): boolean {
    return this.#response.ok;
  }

  /** If the response is the result of a redirect. */
  get redirected(): boolean {
    return this.#response.redirected;
  }

  /** The underlying `AbortSignal` used to abort the request body
   * when a timeout is reached or when the `.abort()` method is called. */
  get signal(): AbortSignal {
    return this.#abortController.controller.signal;
  }

  /** Status code of the response. */
  get status(): number {
    return this.#response.status;
  }

  /** Status text of the response. */
  get statusText(): string {
    return this.#response.statusText;
  }

  /** URL of the response. */
  get url(): string {
    return this.#response.url;
  }

  /** Aborts  */
  abort(reason?: unknown) {
    this.#abortController.controller.abort(reason);
    this.#finishProgress?.();
    this.#abortController.clearTimeout();
  }

  /**
   * Throws if the response doesn't have a 2xx code.
   *
   * This might be useful if the request was built with `.noThrow()`, but
   * otherwise this is called automatically for any non-2xx response codes.
   *
   * Note: this does not consume the body. If you don't intend to read the
   * body, call `cancelBody()` first to release the underlying resources.
   */
  throwIfNotOk(): void {
    throwIfResponseNotOk(this.#response, this.#originalUrl);
  }

  /**
   * Cancels the response body, releasing the underlying resources.
   *
   * Useful in conjunction with `.noThrow()` and `throwIfNotOk()` when you
   * don't intend to read the body.
   */
  cancelBody(): Promise<void> {
    return this.#withReturnHandling(async () => {
      await this.#cancelBodyInternal();
    });
  }

  /**
   * Respose body as an array buffer.
   *
   * Note: Returns `undefined` when `.noThrow(404)` and status code is 404.
   */
  arrayBuffer(): Promise<ArrayBuffer> {
    return this.#withReturnHandling(async () => {
      if (this.#response.status === 404) {
        await this.#cancelBodyInternal();
        return undefined!;
      }
      return this.#downloadResponse.arrayBuffer();
    });
  }

  /**
   * Response body as a blog.
   *
   * Note: Returns `undefined` when `.noThrow(404)` and status code is 404.
   */
  blob(): Promise<Blob> {
    return this.#withReturnHandling(async () => {
      if (this.#response.status === 404) {
        await this.#cancelBodyInternal();
        return undefined!;
      }
      return await this.#downloadResponse.blob();
    });
  }

  /**
   * Response body as a form data.
   *
   * Note: Returns `undefined` when `.noThrow(404)` and status code is 404.
   */
  formData(): Promise<FormData> {
    return this.#withReturnHandling(async () => {
      if (this.#response.status === 404) {
        await this.#cancelBodyInternal();
        return undefined!;
      }
      return await this.#downloadResponse.formData();
    });
  }

  /**
   * Respose body as JSON.
   *
   * Note: Returns `undefined` when `.noThrow(404)` and status code is 404.
   */
  json<TResult = any>(): Promise<TResult> {
    return this.#withReturnHandling(async () => {
      if (this.#response.status === 404) {
        await this.#cancelBodyInternal();
        return undefined as any;
      }
      return (await this.#downloadResponse.json()) as TResult;
    });
  }

  /**
   * Respose body as text.
   *
   * Note: Returns `undefined` when `.noThrow(404)` and status code is 404.
   */
  text(): Promise<string> {
    return this.#withReturnHandling(async () => {
      if (this.#response.status === 404) {
        // most people don't need to bother with this and if they do, they will
        // need to opt-in with `noThrow()`. So just assert non-nullable
        // to make it easier to work with and highlight this behaviour in the jsdocs.
        await this.#cancelBodyInternal();
        return undefined!;
      }
      return await this.#downloadResponse.text();
    });
  }

  /** Pipes the response body to the provided writable stream. */
  pipeTo(dest: WritableStream<Uint8Array>, options?: StreamPipeOptions): Promise<void> {
    return this.#withReturnHandling(() => this.readable.pipeTo(dest, options));
  }

  /**
   * Pipes the response body to a file.
   *
   * @remarks The path will be derived from the request's url
   * and downloaded to the current working directory.
   *
   * @remarks  If the path is a directory, then the file name will be derived
   * from the request's url and the file will be downloaded to the provided directory
   *
   * @returns The path reference of the downloaded file
   */
  async pipeToPath(options?: WriteFileOptions): Promise<Path>;
  /**
   * Pipes the response body to a file.
   *
   * @remarks If no path is provided then it will be derived from the
   * request's url and downloaded to the current working directory.
   *
   * @remarks  If the path is a directory, then the file name will be derived
   * from the request's url and the file will be downloaded to the provided directory
   *
   * @returns The path reference of the downloaded file
   */
  async pipeToPath(
    path?: string | URL | Path | undefined,
    options?: WriteFileOptions,
  ): Promise<Path>;
  async pipeToPath(
    filePathOrOptions?: string | URL | Path | WriteFileOptions,
    maybeOptions?: WriteFileOptions,
  ) {
    return await this.#pipeToPathWithBaseDir(filePathOrOptions, maybeOptions);
  }

  async #pipeToPathWithBaseDir(
    filePathOrOptions?: string | URL | Path | WriteFileOptions,
    maybeOptions?: WriteFileOptions,
    baseDir?: Path,
  ): Promise<Path> {
    return await this.#withReturnHandling(async () => {
      // resolve the file path using the original url because it would be a security issue
      // to allow the server to select which file path to save the file to if using the
      // response url
      const { filePath, options } = resolvePipeToPathParams(
        filePathOrOptions,
        maybeOptions,
        this.#originalUrl,
        baseDir,
      );
      return await this.#writeBodyToPath(filePath, options);
    });
  }

  async #pipeToResolvedPath(
    filePath: Path,
    options: WriteFileOptions | undefined,
  ): Promise<Path> {
    return await this.#withReturnHandling(() => this.#writeBodyToPath(filePath, options));
  }

  async #writeBodyToPath(
    filePath: Path,
    options: WriteFileOptions | undefined,
  ): Promise<Path> {
    const { signal, ...openOptions } = options ?? {};
    signal?.throwIfAborted();
    const body = this.readable;
    const file = await filePath.open({
      write: true,
      create: true,
      truncate: !openOptions.append,
      ...openOptions,
    });
    try {
      await body.pipeTo(file.writable, {
        preventClose: true,
        signal,
      });
      // Need to do this for node.js for some reason
      // in order to fully flush to the file. Maybe
      // it's a bug in node_shims
      await file.writable.close();
    } finally {
      try {
        file.close();
      } catch {
        // do nothing
      }
    }

    return filePath;
  }

  /** Pipes the response body through the provided transform. */
  pipeThrough<T>(transform: {
    writable: WritableStream<Uint8Array>;
    readable: ReadableStream<T>;
  }): ReadableStream<T> {
    return this.readable.pipeThrough(transform);
  }

  get readable(): ReadableStream<Uint8Array> {
    if (this.#readable != null) {
      return this.#readable;
    }
    const body = this.#downloadResponse.body;
    if (body == null) {
      throw new Error("Response had no body.");
    }
    // when no progress wrapper is active, wrap the stream if a timeout or signal
    // cleanup is registered so consuming readable/pipeThrough releases it on end/cancel
    if (this.#downloadResponse === this.#response && this.#abortController.hasCleanup) {
      const tracked = createTrackedBodyStream({
        upstreamBody: body,
        abortController: this.#abortController,
        progressBar: undefined,
        onProgress: [],
        contentLength: undefined,
      });
      this.#readable = tracked.stream;
      this.#cancelStream = tracked.cancel;
      return this.#readable;
    }
    this.#readable = body;
    return body;
  }

  async #cancelBodyInternal(reason?: unknown): Promise<void> {
    if (this.#cancelStream != null) {
      await this.#cancelStream(reason);
    } else {
      await this.#response.body?.cancel(reason);
    }
  }

  async #withReturnHandling<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (err) {
      if (err instanceof TimeoutError) {
        // give the timeout error a better stack trace because
        // otherwise it will have the stack where it was aborted
        // which isn't very useful
        Error.captureStackTrace(err);
      }
      // ensure the underlying body is released so the fetch resource is
      // freed even if the read aborted mid-stream. cancel is a no-op on a
      // body that's already been consumed/cancelled, and rejects on an
      // errored or locked body — all safe to swallow here.
      try {
        await this.#cancelBodyInternal(err);
      } catch {
        // ignore
      }
      throw err;
    } finally {
      this.#finishProgress?.();
      this.#abortController.clearTimeout();
    }
  }
}

export async function makeRequest(state: RequestBuilderState, extraSignal?: AbortSignal) {
  if (state.url == null) {
    throw new Error("You must specify a URL before fetching.");
  }
  const abortController = getAbortController();
  let response: Response;
  try {
    response = await fetch(state.url, {
      body: state.body,
      // @ts-ignore not supported in Node.js yet?
      cache: state.cache,
      headers: filterEmptyRecordValues(state.headers),
      integrity: state.integrity,
      keepalive: state.keepalive,
      method: state.method,
      mode: state.mode,
      redirect: state.redirect,
      referrer: state.referrer,
      referrerPolicy: state.referrerPolicy,
      signal: abortController.controller.signal,
    });
  } catch (err) {
    abortController.clearTimeout();
    throw err;
  }
  const shouldThrowOnError = !response.ok && (
    !state.noThrow
    || (state.noThrow instanceof Array && !state.noThrow.includes(response.status))
  );
  if (shouldThrowOnError) {
    // await the cancel so the body resource is fully consumed before throwing,
    // so that we don't leak resources
    try {
      await response.body?.cancel();
    } catch {
      // ignore
    }
    abortController.clearTimeout();
    throwIfResponseNotOk(response, state.url.toString());
  }
  const contentLength = getContentLength();
  return new RequestResponse({
    response,
    originalUrl: state.url.toString(),
    progressBar: response.body == null ? undefined : getProgressBar(contentLength),
    onProgress: state.onProgress,
    contentLength,
    abortController,
  });

  function getProgressBar(contentLength: number | undefined) {
    if (state.progressOptions == null || state.progressBarFactory == null) {
      return undefined;
    }
    return state.progressBarFactory(`Download ${state.url}`)
      .noClear(state.progressOptions.noClear)
      .kind("bytes")
      .length(contentLength);
  }

  function getContentLength() {
    const contentLength = response.headers.get("content-length");
    if (contentLength == null) {
      return undefined;
    }
    const length = parseInt(contentLength, 10);
    return isNaN(length) || length < 0 ? undefined : length;
  }

  function getAbortController(): RequestAbortController {
    const signals: AbortSignal[] = [];
    if (state.signal != null) {
      signals.push(state.signal);
    }
    if (extraSignal != null) {
      signals.push(extraSignal);
    }
    for (const signal of signals) {
      if (signal.aborted) {
        const controller = new AbortController();
        controller.abort(signal.reason);
        return {
          controller,
          hasCleanup: false,
          clearTimeout() {
            // do nothing
          },
        };
      }
    }

    const baseController = getTimeoutAbortController() ?? {
      controller: new AbortController(),
      hasCleanup: false,
      clearTimeout() {
        // do nothing
      },
    };

    if (signals.length === 0) {
      return baseController;
    }

    const originalClearTimeout = baseController.clearTimeout;
    const listeners: Array<[AbortSignal, () => void]> = [];
    const clearAll = () => {
      originalClearTimeout();
      for (const [signal, listener] of listeners) {
        signal.removeEventListener("abort", listener);
      }
      listeners.length = 0;
    };
    for (const signal of signals) {
      const onAbort = () => {
        clearAll();
        baseController.controller.abort(signal.reason);
      };
      listeners.push([signal, onAbort]);
      signal.addEventListener("abort", onAbort, { once: true });
    }

    return {
      controller: baseController.controller,
      hasCleanup: true,
      clearTimeout: clearAll,
    };
  }

  function getTimeoutAbortController(): RequestAbortController | undefined {
    if (state.timeout == null) {
      return undefined;
    }
    const timeout = state.timeout;
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(new TimeoutError(`Request timed out after ${formatMillis(timeout)}.`)),
      timeout,
    );
    return {
      controller,
      hasCleanup: true,
      clearTimeout() {
        clearTimeout(timeoutId);
      },
    };
  }
}

function throwIfResponseNotOk(response: Response, originalUrl: string): void {
  if (!response.ok) {
    const statusText = response.statusText.trim();
    const reason = statusText.length > 0 ? statusText : `status code ${response.status}`;
    throw new Error(`Error making request to ${originalUrl}: ${reason}`);
  }
}

function createTrackedBodyStream(opts: {
  upstreamBody: ReadableStream<Uint8Array>;
  abortController: RequestAbortController;
  progressBar: ProgressBar | undefined;
  onProgress: ((event: ProgressEvent) => void)[];
  contentLength: number | undefined;
}): {
  stream: ReadableStream<Uint8Array>;
  cancel: (reason?: unknown) => Promise<void>;
  finish: () => void;
} {
  const { upstreamBody, abortController, progressBar, onProgress, contentLength } = opts;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let loaded = 0;
  let finished = false;
  let cancelled = false;
  let cancelPromise: Promise<void> | undefined;

  const finish = () => {
    if (!finished) {
      finished = true;
      progressBar?.finish();
      abortController.clearTimeout();
    }
  };

  const cancelUpstream = (reason?: unknown): Promise<void> => {
    if (cancelPromise != null) {
      return cancelPromise;
    }
    cancelled = true;
    cancelPromise = (async () => {
      const currentReader = reader;
      reader = undefined;
      if (currentReader != null) {
        try {
          await currentReader.cancel(reason);
        } catch {
          // ignore
        }
        try {
          currentReader.releaseLock();
        } catch {
          // ignore
        }
      } else {
        try {
          await upstreamBody.cancel(reason);
        } catch {
          // ignore
        }
      }
      finish();
    })();
    return cancelPromise;
  };

  const closeSafely = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    try {
      controller.close();
    } catch {
      // ignore if already closed, errored, or cancelled
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled) {
        closeSafely(controller);
        return;
      }
      let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        if (reader == null) {
          reader = upstreamBody.getReader();
        }
        activeReader = reader;
        const { done, value } = await activeReader.read();
        if (cancelled) {
          closeSafely(controller);
          return;
        }
        if (done || value == null) {
          if (reader === activeReader) {
            reader = undefined;
          }
          try {
            activeReader.releaseLock();
          } catch {
            // ignore
          }
          const signal = abortController.controller.signal;
          finish();
          if (signal.aborted) {
            controller.error(signal.reason);
          } else {
            controller.close();
          }
          return;
        }
        loaded += value.byteLength;
        progressBar?.increment(value.byteLength);
        if (onProgress.length > 0) {
          const event: ProgressEvent = { loaded, total: contentLength };
          for (const callback of onProgress) {
            callback(event);
          }
        }
        if (cancelled) {
          closeSafely(controller);
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        // release the lock before cancelling upstream so the underlying fetch resource isn't leaked
        if (activeReader != null) {
          if (reader === activeReader) {
            reader = undefined;
          }
          try {
            activeReader.releaseLock();
          } catch {
            // ignore
          }
        }
        try {
          await upstreamBody.cancel(err);
        } catch {
          // ignore
        }
        finish();
        throw err;
      }
    },
    cancel(reason) {
      return cancelUpstream(reason);
    },
  }, { highWaterMark: 0 });

  const cancel = async (reason?: unknown) => {
    // cancel the wrapper stream itself when unlocked so subsequent reads see a closed stream
    if (!stream.locked) {
      try {
        await stream.cancel(reason);
        return;
      } catch {
        // fall through to cancelUpstream
      }
    }
    await cancelUpstream(reason);
  };

  return { stream, cancel, finish };
}

// maps a non-thenable Proxy back to the real RequestBuilder it wraps
const proxyToBuilder = new WeakMap<RequestBuilder, RequestBuilder>();

/** Wraps a `RequestBuilder` in a Proxy that hides `.then`, so it isn't detected
 * as a thenable by Promise machinery. Methods that return another
 * `RequestBuilder` (e.g. `.header(...)`) return a similarly wrapped Proxy, so
 * chaining inside a `beforeRequest` callback stays "non-thenable" all the way
 * through. Methods called on the proxy run with `this === target`, so private
 * fields keep working. */
function wrapNonThenable(builder: RequestBuilder): RequestBuilder {
  const proxy = new Proxy(builder, {
    get(target, prop, _receiver) {
      // hide `.then` so Promise.resolve / await don't see a thenable here
      if (prop === "then") return undefined;
      const value = Reflect.get(target, prop, target);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          if (result instanceof RequestBuilder) {
            return wrapNonThenable(result);
          }
          return result;
        };
      }
      return value;
    },
  }) as RequestBuilder;
  proxyToBuilder.set(proxy, builder);
  return proxy;
}

function unwrapBuilder(result: unknown): RequestBuilder | undefined {
  if (!(result instanceof RequestBuilder)) return undefined;
  return proxyToBuilder.get(result) ?? result;
}

function resolvePipeToPathParams(
  pathOrOptions: string | URL | Path | WriteFileOptions | undefined,
  maybeOptions: WriteFileOptions | undefined,
  originalUrl: string | URL | undefined,
  baseDir?: Path,
) {
  let { filePath, options } = parsePipeToPathArgs(pathOrOptions, maybeOptions, baseDir);
  if (filePath === undefined) {
    const fileName = getFileNameFromUrlOrThrow(originalUrl);
    filePath = baseDir != null ? baseDir.resolve(fileName) : new Path(fileName).resolve();
  } else if (filePath.isDirSync()) {
    filePath = filePath.join(getFileNameFromUrlOrThrow(originalUrl)).resolve();
  }

  return {
    filePath,
    options,
  };

  function getFileNameFromUrlOrThrow(url: string | URL | undefined) {
    const fileName = url == null ? undefined : getFileNameFromUrl(url);
    if (fileName == null) {
      throw new Error(
        "Could not derive the path from the request URL. "
          + "Please explicitly provide a path.",
      );
    }
    return fileName;
  }
}

function parsePipeToPathArgs(
  pathOrOptions: string | URL | Path | WriteFileOptions | undefined,
  maybeOptions: WriteFileOptions | undefined,
  baseDir?: Path,
): { filePath: Path | undefined; options: WriteFileOptions | undefined } {
  let filePath: Path | undefined;
  let options: WriteFileOptions | undefined;
  if (typeof pathOrOptions === "string" || pathOrOptions instanceof URL) {
    filePath = resolveAgainstBaseDir(new Path(pathOrOptions), baseDir);
    options = maybeOptions;
  } else if (pathOrOptions instanceof Path) {
    filePath = resolveAgainstBaseDir(pathOrOptions, baseDir);
    options = maybeOptions;
  } else if (typeof pathOrOptions === "object") {
    options = pathOrOptions;
  } else if (pathOrOptions === undefined) {
    options = maybeOptions;
  }
  return { filePath, options };
}

function resolveAgainstBaseDir(path: Path, baseDir?: Path): Path {
  return baseDir != null ? baseDir.resolve(path.toString()) : path.resolve();
}
