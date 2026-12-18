/**
 * Update feed logic: version comparison across segment counts and prefixes,
 * and response shaping that stays quiet (no update, no error) on missing or
 * malformed feed data. The network fetch itself is not exercised here; the
 * route treats any fetch failure as "no update".
 */

import { test, expect } from "bun:test";
import { compareVersions, buildUpdateStatus } from "../lib/updateCheck";

test("compareVersions orders dotted versions numerically", () => {
  expect(compareVersions("0.1.2", "0.1.1")).toBeGreaterThan(0);
  expect(compareVersions("0.1.1", "0.1.2")).toBeLessThan(0);
  expect(compareVersions("0.1.1", "0.1.1")).toBe(0);
  expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
  expect(compareVersions("1.0.0", "0.99.99")).toBeGreaterThan(0);
});

test("compareVersions handles v prefixes and unequal segment counts", () => {
  expect(compareVersions("v0.2.0", "0.1.9")).toBeGreaterThan(0);
  expect(compareVersions("0.2", "0.2.0")).toBe(0);
  expect(compareVersions("0.2.1", "0.2")).toBeGreaterThan(0);
});

test("malformed feed versions never claim to be newer", () => {
  expect(compareVersions("garbage", "0.1.1")).toBeLessThan(0);
  expect(compareVersions("x.y.z", "0.0.0")).toBe(0);
});

test("buildUpdateStatus reports an available update with url and notes", () => {
  const s = buildUpdateStatus("0.1.1", { version: "0.1.2", url: "https://example.com/download", notes: "fixes" });
  expect(s.updateAvailable).toBe(true);
  expect(s.latest).toBe("0.1.2");
  expect(s.url).toBe("https://example.com/download");
  expect(s.notes).toBe("fixes");
});

test("buildUpdateStatus stays quiet when current is up to date or newer", () => {
  expect(buildUpdateStatus("0.1.2", { version: "0.1.2" }).updateAvailable).toBe(false);
  expect(buildUpdateStatus("0.2.0", { version: "0.1.9" }).updateAvailable).toBe(false);
});

test("buildUpdateStatus tolerates a missing or malformed feed", () => {
  const missing = buildUpdateStatus("0.1.1", null);
  expect(missing.updateAvailable).toBe(false);
  expect(missing.latest).toBeNull();
  expect(missing.url).toBeNull();

  const malformed = buildUpdateStatus("0.1.1", { version: 42, url: 7 } as never);
  expect(malformed.updateAvailable).toBe(false);
  expect(malformed.latest).toBeNull();
});

test("buildUpdateStatus falls back to the download page when the feed omits url", () => {
  const s = buildUpdateStatus("0.1.1", { version: "0.1.2" });
  expect(s.updateAvailable).toBe(true);
  expect(s.url).toBe("https://getaivideoeditor.com/download");
});

test("buildUpdateStatus marks 0.2 and later as the new app, not an update of this one", () => {
  expect(buildUpdateStatus("0.1.3", { version: "0.2.1" }).newApp).toBe(true);
  expect(buildUpdateStatus("0.1.2", { version: "0.1.3" }).newApp).toBe(false);
  expect(buildUpdateStatus("0.1.3", { version: "0.1.3" }).newApp).toBe(false);
  expect(buildUpdateStatus("0.1.3", null).newApp).toBe(false);
});
