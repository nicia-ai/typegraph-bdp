import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { computeSpecLock } from "../test/unit/spec-lock.ts";

const repoRoot = resolve(import.meta.dirname, "..");
const lockPath = resolve(repoRoot, "specs/spec-lock.json");
const lock = computeSpecLock(repoRoot);
writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
console.log(`Updated ${lockPath}`);
