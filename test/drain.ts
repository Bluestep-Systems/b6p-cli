import type { PassThrough } from "node:stream";

/**
 * Everything written to `stream` and not read yet, as text. One `read()` is not enough: Node 24 joins all the waiting
 * writes into one answer, Node 26 gives them back one at a time.
 * @param stream The stand-in for a terminal the code under test wrote to
 */
export function drain(stream: PassThrough): string {
  let out = "";
  for (let chunk: unknown = stream.read(); chunk !== null; chunk = stream.read()) {
    out += String(chunk);
  }
  return out;
}
