// Small helpers the tools used to each carry a copy of.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const json = (value) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
export const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
/** Compares two strings by their code points, so an order never depends on the machine's locale. */
export const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
