import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, writeFileSync, rmSync, existsSync } from "fs";
import { resolve } from "path";
import customComponents from "../customComponents";
import { getUploadsDir } from "../../lib/config";

// Raw app.fetch so we can read a binary body. The shared routeHarness helper
// text()s the response, which would corrupt PNG bytes.
async function raw(path: string): Promise<Response> {
  return customComponents.fetch(new Request(`http://test${path}`));
}

const VALID_HASH = "0123456789abcdef";
const SMOKE_DIR = resolve(getUploadsDir(), ".remotion-cache", "_smoke");
const PREVIEW_PATH = resolve(SMOKE_DIR, `custom.${VALID_HASH}.png`);

// Minimal valid 1×1 PNG so the handler can statSync + stream it.
const PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000000d49444154789c6300010000000500010d0a2db4000000004945" +
    "4e44ae426082",
  "hex",
);

beforeAll(() => {
  mkdirSync(SMOKE_DIR, { recursive: true });
  writeFileSync(PREVIEW_PATH, PNG_BYTES);
});

afterAll(() => {
  if (existsSync(PREVIEW_PATH)) rmSync(PREVIEW_PATH);
});

describe("GET /custom-components/:hash/preview", () => {
  test("404s on a non-hex hash", async () => {
    const res = await raw("/custom-components/not-a-hash!/preview");
    expect(res.status).toBe(400);
  });

  test("404s on an absent hash", async () => {
    // Valid-looking hex that no smoke render has ever produced.
    const res = await raw("/custom-components/deadbeefdeadbeef/preview");
    expect(res.status).toBe(404);
  });

  test("serves the PNG with correct headers when present", async () => {
    const res = await raw(`/custom-components/${VALID_HASH}/preview`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-length")).toBe(String(PNG_BYTES.length));

    const body = Buffer.from(await res.arrayBuffer());
    expect(body.length).toBe(PNG_BYTES.length);
    // PNG magic number - confirms we didn't serve a JSON error by mistake.
    expect(body.slice(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  });

  test("rejects path-traversal attempts via the :hash segment", async () => {
    // Dots are not hex, so the validator must reject. Defence in depth -
    // resolve(smokeDir, "../foo") would escape the uploads tree.
    const res = await raw("/custom-components/..%2F..%2Fetc%2Fpasswd/preview");
    expect(res.status).toBe(400);
  });
});
