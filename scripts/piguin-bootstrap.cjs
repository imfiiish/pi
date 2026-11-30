/**
 * Extracted alongside the app runtime; loaded from real disk by the SEA launcher.
 *
 * The SEA main script may only `import()` builtin modules, so the actual entry point is
 * imported from here instead — inside a regular on-disk CommonJS module dynamic import is
 * unrestricted.
 */
"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");

import(pathToFileURL(path.join(__dirname, "server.mjs")).href).catch((error) => {
	console.error("piguin: failed to start:", error);
	process.exit(1);
});
