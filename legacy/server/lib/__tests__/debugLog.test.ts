import { describe, test, expect, spyOn } from "bun:test";
import { DEBUG_EXPORT, debugExport } from "../debugLog";

describe("debugExport", () => {
  test("is disabled by default so normal runs don't spew filtergraphs/argv", () => {
    // The test env sets no AVE_DEBUG flag - this is the release default.
    expect(DEBUG_EXPORT).toBe(false);

    const spy = spyOn(console, "log").mockImplementation(() => {});
    try {
      debugExport("[export-debug] filterComplex:", "…lots of internal detail…");
      debugExport("[zoom-export] clip v0: applying 3 zoom region(s)");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
