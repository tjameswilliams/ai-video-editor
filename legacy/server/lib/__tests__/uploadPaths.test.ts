import { describe, test, expect } from "bun:test";
import { resolve } from "path";
import {
  safeExtension,
  resolveWithin,
  isValidChatMessageRole,
} from "../uploadPaths";

describe("safeExtension", () => {
  test("keeps a normal lowercase extension", () => {
    expect(safeExtension("photo.png")).toBe("png");
  });

  test("lowercases the extension", () => {
    expect(safeExtension("CLIP.MP4")).toBe("mp4");
  });

  test("takes the last dotted segment", () => {
    expect(safeExtension("archive.tar.gz")).toBe("gz");
  });

  test("collapses a traversal-laden extension to bin", () => {
    // The classic write-traversal payload: `<safe>.<ext-with-separators>`.
    expect(safeExtension("x.png/../../evil")).toBe("bin");
  });

  test("collapses extensions containing path separators or non-alphanumerics to bin", () => {
    expect(safeExtension("a.pn/g")).toBe("bin");
    expect(safeExtension("a.e vil")).toBe("bin");
    expect(safeExtension("a.토큰")).toBe("bin");
  });

  test("collapses an over-long extension to bin", () => {
    expect(safeExtension("a.superlongextension")).toBe("bin");
  });

  test("falls back to bin on empty / missing names", () => {
    expect(safeExtension("")).toBe("bin");
    expect(safeExtension(null)).toBe("bin");
    expect(safeExtension(undefined)).toBe("bin");
    // No dot → the whole name is the "extension"; too long, so it collapses.
    expect(safeExtension("noextension")).toBe("bin");
  });
});

describe("resolveWithin", () => {
  const base = "/data/uploads";

  test("resolves a plain filename under the base", () => {
    expect(resolveWithin(base, "file.png")).toBe(resolve(base, "file.png"));
  });

  test("resolves nested segments under the base", () => {
    expect(resolveWithin(base, "clip1", "0.jpg")).toBe(resolve(base, "clip1", "0.jpg"));
  });

  test("returns the base itself", () => {
    expect(resolveWithin(base, ".")).toBe(resolve(base));
  });

  test("rejects ../ traversal escaping the base", () => {
    expect(resolveWithin(base, "../secret.txt")).toBeNull();
    expect(resolveWithin(base, "../../etc/passwd")).toBeNull();
    expect(resolveWithin(base, "clip1", "../../../etc/passwd")).toBeNull();
  });

  test("rejects an absolute path segment", () => {
    expect(resolveWithin(base, "/etc/passwd")).toBeNull();
  });

  test("does not treat a sibling dir with a shared prefix as contained", () => {
    // /data/uploads-evil must not pass containment for base /data/uploads.
    expect(resolveWithin(base, "../uploads-evil/x")).toBeNull();
  });
});

describe("isValidChatMessageRole", () => {
  test("accepts user and assistant", () => {
    expect(isValidChatMessageRole("user")).toBe(true);
    expect(isValidChatMessageRole("assistant")).toBe(true);
  });

  test("rejects other roles and non-strings", () => {
    expect(isValidChatMessageRole("system")).toBe(false);
    expect(isValidChatMessageRole("tool")).toBe(false);
    expect(isValidChatMessageRole("admin")).toBe(false);
    expect(isValidChatMessageRole("")).toBe(false);
    expect(isValidChatMessageRole(undefined)).toBe(false);
    expect(isValidChatMessageRole(42)).toBe(false);
  });
});
