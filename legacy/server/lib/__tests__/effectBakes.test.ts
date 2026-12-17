import { describe, test, expect, afterAll } from "bun:test";
import { existsSync, readFileSync, unlinkSync } from "fs";
import { applyBakedSource, bakeExists, bakeStoredName, isValidBakeKey, resolveBakedSources, storeBake } from "../effectBakes";
import { getFilePath, getMediaInfo, runFFmpeg } from "../video";

describe("isValidBakeKey", () => {
  test("accepts lowercase hex of 16 to 64 chars", () => {
    expect(isValidBakeKey("0123456789abcdef")).toBe(true);
    expect(isValidBakeKey("a".repeat(64))).toBe(true);
  });
  test("rejects path-ish or short input", () => {
    expect(isValidBakeKey("../etc/passwd")).toBe(false);
    expect(isValidBakeKey("abc")).toBe(false);
    expect(isValidBakeKey("ABCDEF0123456789")).toBe(false);
    expect(isValidBakeKey(null)).toBe(false);
  });
});

describe("bakeStoredName", () => {
  test("is a flat uploads file name", () => {
    expect(bakeStoredName("0123456789abcdef")).toBe("bake_0123456789abcdef.mp4");
  });
});

describe("resolveBakedSources", () => {
  test("drops malformed names and bakes that do not exist on disk", () => {
    const map = resolveBakedSources({
      clipA: "../../export_x.mp4",
      clipB: "bake_0123456789abcdef.mp4", // well-formed but not on disk
      clipC: 42,
    });
    expect(map.size).toBe(0);
  });
  test("tolerates non-object input", () => {
    expect(resolveBakedSources(undefined).size).toBe(0);
    expect(resolveBakedSources("nope").size).toBe(0);
  });
});

describe("applyBakedSource", () => {
  test("rebases trim onto the baked file and keeps the rest of the spec", () => {
    const spec = {
      filePath: "/uploads/src.mp4",
      trimStart: 2.5,
      trimEnd: 7.5,
      duration: 60,
      offset: 10,
      speed: 2,
      chromaKeyEnabled: true,
      zooms: [{ startTime: 1 }],
    };
    const out = applyBakedSource(spec, "/uploads/bake_abc.mp4");
    expect(out.filePath).toBe("/uploads/bake_abc.mp4");
    expect(out.trimStart).toBe(0);
    expect(out.trimEnd).toBe(5);
    expect(out.duration).toBe(5);
    expect(out.offset).toBe(10);
    expect(out.speed).toBe(2);
    expect(out.chromaKeyEnabled).toBe(true);
    expect(out.zooms).toEqual([{ startTime: 1 }]);
    // Original untouched
    expect(spec.trimStart).toBe(2.5);
  });
});

describe("storeBake", () => {
  const key = "feedfacefeedface0000000000000001";
  afterAll(() => {
    const p = getFilePath(bakeStoredName(key));
    if (existsSync(p)) unlinkSync(p);
  });

  test("remuxes an Annex B stream at the client's frame rate", async () => {
    // 45 frames of raw H.264 whose SPS timing says nothing useful, like the
    // WebCodecs output: the remux must stamp them at the given rate.
    const rawPath = getFilePath(`bake_test_${key}.h264`);
    const gen = await runFFmpeg([
      "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=15", "-t", "3",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-f", "h264", "-y", rawPath,
    ]);
    expect(gen.success).toBe(true);
    const raw = readFileSync(rawPath);
    unlinkSync(rawPath);
    expect(raw.length).toBeGreaterThan(0);

    const res = await storeBake(key, raw, 15);
    expect(res.error).toBeUndefined();
    expect(bakeExists(key)).toBe(true);
    expect(resolveBakedSources({ clipA: res.storedName }).get("clipA")).toBe(res.storedName);

    const info = await getMediaInfo(getFilePath(res.storedName));
    expect(info.videoCodec).toBe("h264");
    expect(Math.abs(info.duration - 3)).toBeLessThan(0.15);
    expect(Math.abs((info.frameRate ?? 0) - 15)).toBeLessThan(0.01);
  }, 30_000);
});
