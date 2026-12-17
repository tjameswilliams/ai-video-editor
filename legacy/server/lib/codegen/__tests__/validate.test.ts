import { describe, test, expect } from "bun:test";
import { validateComponentSource } from "../validate";

const MINIMAL_OK = `
import React from "react";
import { useCurrentFrame } from "remotion";

export default function Sparkle() {
  const frame = useCurrentFrame();
  return <div style={{ opacity: frame / 60 }}>hi</div>;
}
`;

describe("validateComponentSource", () => {
  test("accepts a minimal well-formed component", async () => {
    const r = await validateComponentSource(MINIMAL_OK);
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
  });

  test("rejects missing default export", async () => {
    const r = await validateComponentSource(`
      import React from "react";
      export function Foo() { return <div/>; }
    `);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes("export default"))).toBe(true);
  });

  test("rejects disallowed imports", async () => {
    const r = await validateComponentSource(`
      import fs from "fs";
      export default function C() { return <div/>; }
    `);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes("import \"fs\""))).toBe(true);
  });

  test("allows @remotion/* subpackages", async () => {
    const r = await validateComponentSource(`
      import { Audio } from "@remotion/media-utils";
      export default function C() { return <div/>; }
    `);
    expect(r.ok).toBe(true);
  });

  test("rejects eval", async () => {
    const r = await validateComponentSource(`
      import React from "react";
      export default function C() {
        const x = eval("1+1");
        return <div>{x}</div>;
      }
    `);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes("eval"))).toBe(true);
  });

  test("rejects new Function", async () => {
    const r = await validateComponentSource(`
      import React from "react";
      export default function C() {
        const f = new Function("return 1");
        return <div>{f()}</div>;
      }
    `);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes("new Function"))).toBe(true);
  });

  test("rejects dynamic import()", async () => {
    const r = await validateComponentSource(`
      import React from "react";
      export default function C() {
        import("./other");
        return <div/>;
      }
    `);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes("dynamic import"))).toBe(true);
  });

  test("rejects bare fetch / process references", async () => {
    const r = await validateComponentSource(`
      import React from "react";
      export default function C() {
        fetch("/x");
        return <div>{process.env.X}</div>;
      }
    `);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes("fetch"))).toBe(true);
    expect(r.errors.some((e) => e.includes("process"))).toBe(true);
  });

  test("rejects document.cookie, navigator.sendBeacon, window.localStorage", async () => {
    const r = await validateComponentSource(`
      import React from "react";
      export default function C() {
        const c = document.cookie;
        navigator.sendBeacon("/x", "");
        window.localStorage.setItem("k", "v");
        return <div>{c}</div>;
      }
    `);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes("document.cookie"))).toBe(true);
    expect(r.errors.some((e) => e.includes("navigator.sendBeacon"))).toBe(true);
    expect(r.errors.some((e) => e.includes("window.localStorage"))).toBe(true);
  });

  test("rejects innerHTML as a JSX prop target", async () => {
    const r = await validateComponentSource(`
      import React from "react";
      export default function C() {
        const ref = { innerHTML: "<script/>" };
        return <div>{ref.innerHTML}</div>;
      }
    `);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes("innerHTML"))).toBe(true);
  });

  test("rejects top-level await", async () => {
    const r = await validateComponentSource(`
      import React from "react";
      const x = await Promise.resolve(1);
      export default function C() { return <div>{x}</div>; }
    `);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes("top-level await"))).toBe(true);
  });

  test("allows await inside an async helper", async () => {
    const r = await validateComponentSource(`
      import React from "react";
      async function helper() { return await Promise.resolve(1); }
      export default function C() { helper(); return <div/>; }
    `);
    expect(r.ok).toBe(true);
  });

  test("does not false-positive on object-literal keys named like globals", async () => {
    const r = await validateComponentSource(`
      import React from "react";
      export default function C() {
        const styles = { process: "none", fetch: "x" };
        return <div style={{ color: styles.process }}>{styles.fetch}</div>;
      }
    `);
    expect(r.ok).toBe(true);
  });

  test("rejects over-size source", async () => {
    const big = "x".repeat(70 * 1024);
    const src = `export default function C() { /* ${big} */ return null; }`;
    const r = await validateComponentSource(src);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes("exceeds"))).toBe(true);
  });

  test("empty source is rejected", async () => {
    const r = await validateComponentSource("");
    expect(r.ok).toBe(false);
  });

  test("rejects duplicate keys in an object literal", async () => {
    // Real failure mode: LLM loses its place in a large style object and
    // writes `position: 'absolute'` twice. esbuild then refuses the file,
    // which broke the Vite production build.
    const r = await validateComponentSource(`
      import React from "react";
      export default function C() {
        return <div style={{
          position: 'absolute',
          top: 0,
          left: 0,
          position: 'absolute',
        }}/>;
      }
    `);
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.includes('duplicate key "position"'))).toBe(true);
  });

  test("allows duplicate-looking keys in separate object literals", async () => {
    const r = await validateComponentSource(`
      import React from "react";
      export default function C() {
        const a = { position: 'absolute' };
        const b = { position: 'relative' };
        return <div style={a}>{JSON.stringify(b)}</div>;
      }
    `);
    expect(r.ok).toBe(true);
  });

  test("allows same string name used as a computed key twice", async () => {
    // Can't statically resolve computed keys so we don't flag them.
    const r = await validateComponentSource(`
      import React from "react";
      const key = "x";
      export default function C() {
        return <div style={{ [key]: 1, [key]: 2 }}/>;
      }
    `);
    expect(r.ok).toBe(true);
  });
});
