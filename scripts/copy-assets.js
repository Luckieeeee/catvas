import { cpSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(projectRoot, "src/objects/text/assets");
const destination = resolve(projectRoot, "dist/src/objects/text/assets");

mkdirSync(destination, { recursive: true });
cpSync(source, destination, { recursive: true });
