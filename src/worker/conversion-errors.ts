import { Web2mdError, type ErrorCode } from "../errors.js";

/** Errors of the conversion isolation (worker_threads). */
const code = (c: ErrorCode) => c;

const mb = (bytes: number) => (bytes / (1024 * 1024)).toLocaleString("en-US", { maximumFractionDigits: 1 });

export const conversionErrors = {
  htmlTooLarge: (bytes: number, limit: number, envName: string) =>
    new Web2mdError(
      code("CONVERSION_LIMIT"),
      `The page HTML is ${mb(bytes)} MB, above the conversion limit of ${mb(limit)} MB. ` +
        `It was not converted, to protect the server (the limit can be adjusted in ${envName}).`,
    ),
  tooManyNodes: (limit: number) =>
    new Web2mdError(
      code("CONVERSION_LIMIT"),
      `The page has too many HTML elements (limit of ${limit.toLocaleString("en-US")} nodes). It was not converted, to protect the server.`,
    ),
  tooDeep: (limit: number) =>
    new Web2mdError(
      code("CONVERSION_LIMIT"),
      `The page HTML has excessive nesting (depth limit ${limit}). It was not converted, to protect the server.`,
    ),
  stackOverflow: () =>
    new Web2mdError(
      code("CONVERSION_LIMIT"),
      "The page HTML is nested too deeply to convert. It was not converted, to protect the server.",
    ),
  memory: () =>
    new Web2mdError(
      code("CONVERSION_LIMIT"),
      "The conversion exceeded the memory limit and was interrupted (page too large or too malformed).",
    ),
  timeout: (ms: number) =>
    new Web2mdError(
      code("CONVERSION_TIMEOUT"),
      `The conversion exceeded ${Math.round(ms / 1000)} s and was interrupted (page too large or too malformed).`,
    ),
  busy: () =>
    new Web2mdError(
      code("CONVERSION_LIMIT"),
      "Server busy: there are too many conversions in the queue. Try again in a moment.",
    ),
  requestsBusy: () =>
    new Web2mdError(
      code("CONVERSION_LIMIT"),
      "Server busy: there are too many requests in progress. Try again in a moment.",
    ),
  aborted: () => new Web2mdError(code("CONVERSION_ABORTED"), "Conversion cancelled (deadline exceeded)."),
};
