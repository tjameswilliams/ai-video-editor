import { resolve } from "path";
import { existsSync } from "fs";
import { readFile, writeFile } from "fs/promises";
import { infographicsDir, rewriteCustomRegistry } from "../codegen/compile";
import { validateComponentSource } from "../codegen/validate";
import { smokeRenderCustomComponent } from "../codegen/smokeRender";
import { invalidateBundle } from "../remotionBundle";

export type CoreResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; errors?: string[] };

export function sourcePath(hash: string): string {
  return resolve(infographicsDir(), "custom", hash, "index.tsx");
}

export function metaPath(hash: string): string {
  return resolve(infographicsDir(), "custom", hash, "meta.json");
}

export function sourceExists(hash: string): boolean {
  return existsSync(sourcePath(hash));
}

export async function readSource(
  hash: string,
): Promise<CoreResult<{ source: string; brief: string; createdAt: string; length: number }>> {
  if (!sourceExists(hash)) {
    return { ok: false, error: `component custom.${hash} not found on disk` };
  }
  const source = await readFile(sourcePath(hash), "utf8");
  let brief = "";
  let createdAt = "";
  if (existsSync(metaPath(hash))) {
    try {
      const meta = JSON.parse(await readFile(metaPath(hash), "utf8"));
      brief = typeof meta.brief === "string" ? meta.brief : "";
      createdAt = typeof meta.createdAt === "string" ? meta.createdAt : "";
    } catch {
      /* leave brief/createdAt empty on parse failure */
    }
  }
  return { ok: true, value: { source, brief, createdAt, length: source.length } };
}

export async function applyPatch(
  hash: string,
  search: string,
  replace: string,
): Promise<CoreResult<string>> {
  if (!sourceExists(hash)) {
    return { ok: false, error: `component custom.${hash} not found on disk` };
  }
  const current = await readFile(sourcePath(hash), "utf8");
  if (!current.includes(search)) {
    return { ok: false, error: "search string not found in current source" };
  }
  const occurrences = current.split(search).length - 1;
  if (occurrences > 1) {
    return {
      ok: false,
      error: `search string matches ${occurrences} locations; make it more specific`,
    };
  }
  return { ok: true, value: current.replace(search, replace) };
}

export type WriteAndVerifyResult = {
  ok: true;
  length: number;
  smoke: { ok: true; frame?: number; bytes?: number } | { ok: false; error: string };
};

export async function writeAndVerify(
  hash: string,
  next: string,
): Promise<CoreResult<WriteAndVerifyResult>> {
  const v = await validateComponentSource(next);
  if (!v.ok) return { ok: false, error: "validation failed", errors: v.errors };

  await writeFile(sourcePath(hash), next, "utf8");
  await rewriteCustomRegistry();
  invalidateBundle();

  const smoke = await smokeRenderCustomComponent(`custom.${hash}`);
  return {
    ok: true,
    value: {
      ok: true,
      length: next.length,
      smoke: smoke.ok
        ? { ok: true, frame: smoke.frame, bytes: smoke.bytes }
        : { ok: false, error: smoke.error ?? "smoke render failed" },
    },
  };
}
