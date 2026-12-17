/**
 * Static validator for LLM-authored Remotion components.
 *
 * The generated code runs inside a headless Chromium instance managed by
 * @remotion/renderer. The network layer (Chromium's renderer process) does
 * not have access to the host filesystem, so our primary concerns are:
 *
 *   1. Imports: restrict to a known-safe allowlist so we don't pull in a
 *      package that does something unexpected at bundle time.
 *   2. Dynamic code: block `eval`, `new Function(...)`, and dynamic
 *      `import(...)` so the surface area can't grow past what we saw here.
 *   3. Network/persistence: block `fetch`, `XMLHttpRequest`, `WebSocket`,
 *      `navigator.sendBeacon`, cookies, localStorage, IndexedDB. Even inside
 *      the Chromium sandbox these are egress channels we don't want.
 *   4. Node-shaped escapes: block `process`, `require` - esbuild might still
 *      compile them even though they won't resolve at runtime, and the
 *      presence signals prompt injection.
 *   5. Shape: require a default export that's a function/arrow (a React FC),
 *      cap source size.
 *
 * This is a belt-and-suspenders layer. Wall-clock render timeouts in
 * renderMedia() remain the last line of defense against infinite loops /
 * runaway GPU usage; this file prevents categories of misbehavior the
 * runtime can't see.
 */

import * as ts from "typescript";
import { transform } from "esbuild";

const MAX_SOURCE_BYTES = 64 * 1024;

/** Exact package names (or prefixes ending in `/`) that imports may use. */
const ALLOWED_IMPORT_PREFIXES: string[] = [
  "react",
  "react/",
  "react-dom",
  "react-dom/",
  "remotion",
  "remotion/",
  "@remotion/",
];

const BLOCKED_IDENTIFIERS = new Set<string>([
  // Dynamic code
  "eval",
  "Function",
  // Network
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  // Node-shaped
  "require",
  "process",
  "Buffer",
  "global",
  "globalThis",
  // Workers
  "Worker",
  "SharedWorker",
  "ServiceWorkerContainer",
]);

/** Member-access pairs like `document.cookie`, `window.localStorage`, etc. */
const BLOCKED_MEMBER_ACCESS: Array<[string, string]> = [
  ["document", "cookie"],
  ["document", "write"],
  ["document", "writeln"],
  ["window", "fetch"],
  ["window", "XMLHttpRequest"],
  ["window", "WebSocket"],
  ["window", "localStorage"],
  ["window", "sessionStorage"],
  ["window", "indexedDB"],
  ["window", "open"],
  ["window", "postMessage"],
  ["window", "location"],
  ["navigator", "sendBeacon"],
  ["navigator", "serviceWorker"],
  ["navigator", "clipboard"],
  ["navigator", "geolocation"],
  ["self", "fetch"],
  ["self", "importScripts"],
];

/** Bare member names that are dangerous regardless of object (e.g. `.cookie`). */
const BLOCKED_MEMBER_NAMES = new Set<string>([
  "innerHTML",
  "outerHTML",
]);

export interface ValidationResult {
  ok: boolean;
  /** Empty when ok. Each entry is one reason the source was rejected. */
  errors: string[];
}

/**
 * Validate LLM-authored TSX source. Returns `{ ok: true }` when the source
 * is safe to compile + render, otherwise a list of human-readable errors
 * suitable for feeding back to the LLM for a retry.
 */
export async function validateComponentSource(source: string): Promise<ValidationResult> {
  const errors: string[] = [];

  if (!source || typeof source !== "string") {
    return { ok: false, errors: ["source is empty"] };
  }
  if (Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES) {
    return { ok: false, errors: [`source exceeds ${MAX_SOURCE_BYTES} bytes`] };
  }

  // Syntax check via esbuild. ts.createSourceFile is lenient - it swallows
  // syntax errors and returns a SourceFile with partial/broken trees, which
  // is fine for TS's own recovery-oriented compiler but lets typo'd JSX
  // like `{ opacity: containerOverflow: 'hidden' }` pass our AST walk and
  // land on disk, breaking the next Vite build. esbuild refuses unparseable
  // input, so run it first and surface its message to the author loop.
  //
  // We use the async `transform` (not transformSync) and race against a
  // wall-clock timeout. esbuild spawns its native binary as a child
  // process; in packaged Electron the binary path can fail to resolve and
  // the call hangs indefinitely waiting for stdout. Treat such a hang as
  // "skip syntax check, proceed to AST walk" - the LLM-authored source
  // still gets the rest of our checks and the smoke render is the final
  // line of defense.
  const ESBUILD_TIMEOUT_MS = 10_000;
  try {
    await Promise.race([
      transform(source, { loader: "tsx", format: "esm" }),
      new Promise<never>((_, rej) =>
        setTimeout(
          () => rej(new Error(`esbuild transform timeout after ${ESBUILD_TIMEOUT_MS}ms`)),
          ESBUILD_TIMEOUT_MS,
        ),
      ),
    ]);
  } catch (err) {
    const messages = (err as { errors?: Array<{ text: string; location?: { line: number; column: number } }> }).errors;
    if (Array.isArray(messages) && messages.length) {
      return {
        ok: false,
        errors: messages.map((m) =>
          m.location
            ? `syntax error at line ${m.location.line}:${m.location.column}: ${m.text}`
            : `syntax error: ${m.text}`,
        ),
      };
    }
    const msg = (err as Error).message;
    if (msg.startsWith("esbuild transform timeout")) {
      // Don't fail the validation - esbuild is unreachable, not the
      // source code. Log loudly so the symptom is visible.
      console.warn(
        `[codegen-validate] ${msg}; falling back to TS AST walk only`,
      );
    } else {
      return { ok: false, errors: [`syntax error: ${msg}`] };
    }
  }

  let sourceFile: ts.SourceFile;
  try {
    sourceFile = ts.createSourceFile(
      "index.tsx",
      source,
      ts.ScriptTarget.Latest,
      /* setParentNodes */ true,
      ts.ScriptKind.TSX,
    );
  } catch (err) {
    return { ok: false, errors: [`parse error: ${(err as Error).message}`] };
  }

  let hasDefaultExport = false;

  const visit = (node: ts.Node): void => {
    // --- imports ------------------------------------------------------
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        if (!isImportAllowed(spec)) {
          errors.push(
            `import "${spec}" is not on the allowlist. Allowed: react, remotion, @remotion/*`,
          );
        }
      } else {
        errors.push("dynamic/computed import specifier is not allowed");
      }
    }

    // export = foo; (CommonJS-style) - block as suspicious.
    if (ts.isExportAssignment(node) && node.isExportEquals) {
      errors.push("`export =` is not allowed; use `export default`");
    }

    // --- dynamic import() ---------------------------------------------
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      errors.push("dynamic import() is not allowed");
    }

    // --- new Function(...) --------------------------------------------
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Function"
    ) {
      errors.push("`new Function(...)` is not allowed");
    }

    // --- eval(...), require(...) as calls -----------------------------
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      if (name === "eval") errors.push("`eval(...)` is not allowed");
      if (name === "require") errors.push("`require(...)` is not allowed");
    }

    // --- identifier references ----------------------------------------
    // We want to flag read-access of blocked globals (process, fetch, …)
    // without false-positives on property names of object literals or
    // property access expressions where the identifier is the property.
    if (ts.isIdentifier(node) && BLOCKED_IDENTIFIERS.has(node.text)) {
      if (isBareGlobalRead(node)) {
        errors.push(
          `reference to global "${node.text}" is not allowed`,
        );
      }
    }

    // --- member access: document.cookie, window.fetch, etc. ----------
    if (ts.isPropertyAccessExpression(node)) {
      const objText =
        ts.isIdentifier(node.expression) ? node.expression.text : null;
      const propText = node.name.text;
      if (objText) {
        for (const [o, p] of BLOCKED_MEMBER_ACCESS) {
          if (objText === o && propText === p) {
            errors.push(`${o}.${p} is not allowed`);
          }
        }
      }
      if (BLOCKED_MEMBER_NAMES.has(propText)) {
        errors.push(`property "${propText}" is not allowed`);
      }
    }

    // --- top-level await ---------------------------------------------
    if (
      ts.isAwaitExpression(node) &&
      isAtTopLevel(node, sourceFile)
    ) {
      errors.push("top-level await is not allowed");
    }

    // --- duplicate object-literal keys -------------------------------
    // LLMs occasionally lose their place in a large style object and
    // emit `position: 'absolute'` twice. esbuild flat-out refuses to
    // compile a duplicate key in strict mode, so the Vite production
    // build fails even though the file passed the smoke render. Catch
    // it here so the source never lands on disk.
    if (ts.isObjectLiteralExpression(node)) {
      const seen = new Map<string, number>();
      for (const prop of node.properties) {
        const name = objectLiteralPropertyName(prop);
        if (!name) continue;
        seen.set(name, (seen.get(name) ?? 0) + 1);
      }
      for (const [name, count] of seen) {
        if (count > 1) {
          errors.push(`duplicate key "${name}" in object literal (appears ${count}×)`);
        }
      }
    }

    // --- default export detection -------------------------------------
    if (
      ts.isExportAssignment(node) &&
      !node.isExportEquals
    ) {
      hasDefaultExport = true;
    }
    if (
      ts.isFunctionDeclaration(node) &&
      hasModifier(node, ts.SyntaxKind.ExportKeyword) &&
      hasModifier(node, ts.SyntaxKind.DefaultKeyword)
    ) {
      hasDefaultExport = true;
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  if (!hasDefaultExport) {
    errors.push(
      "missing `export default` - the component must be the default export",
    );
  }

  return { ok: errors.length === 0, errors };
}

function isImportAllowed(specifier: string): boolean {
  for (const prefix of ALLOWED_IMPORT_PREFIXES) {
    if (prefix.endsWith("/")) {
      if (specifier.startsWith(prefix)) return true;
    } else {
      if (specifier === prefix) return true;
    }
  }
  return false;
}

/**
 * Returns true if the identifier is being *read* as a standalone reference,
 * not used as a property name, object-literal key, or import name.
 */
function isBareGlobalRead(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return true;

  // `foo.X` where X is the identifier - that's a property name, not a global.
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  // `obj[X]` - bracket access still reads the global X, so count it.
  // Handled by default.

  // `{ X: ... }` - property name in an object literal.
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) return false;

  // `import { X } from "..."` / `export { X }` - import/export names.
  if (ts.isImportSpecifier(parent)) return false;
  if (ts.isExportSpecifier(parent)) return false;
  if (ts.isImportClause(parent)) return false;
  if (ts.isNamespaceImport(parent)) return false;

  // Function/variable/parameter names being defined.
  if (ts.isVariableDeclaration(parent) && parent.name === node) return false;
  if (ts.isParameter(parent) && parent.name === node) return false;
  if (ts.isFunctionDeclaration(parent) && parent.name === node) return false;
  if (ts.isFunctionExpression(parent) && parent.name === node) return false;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return false;
  if (ts.isClassDeclaration(parent) && parent.name === node) return false;

  // Type references don't execute.
  if (ts.isTypeReferenceNode(parent)) return false;

  // Labels (loop labels, break labels) aren't value reads.
  if (ts.isLabeledStatement(parent) && parent.label === node) return false;
  if (ts.isBreakOrContinueStatement(parent) && parent.label === node) return false;

  return true;
}

function isAtTopLevel(node: ts.Node, sourceFile: ts.SourceFile): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur && cur !== sourceFile) {
    if (
      ts.isFunctionDeclaration(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isMethodDeclaration(cur) ||
      ts.isConstructorDeclaration(cur) ||
      ts.isGetAccessorDeclaration(cur) ||
      ts.isSetAccessorDeclaration(cur)
    ) {
      return false;
    }
    cur = cur.parent;
  }
  return true;
}

function hasModifier(
  node: ts.HasModifiers,
  kind: ts.SyntaxKind,
): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return !!mods?.some((m) => m.kind === kind);
}

/**
 * Return the statically-known name of an object-literal property, or null
 * when it's a spread, computed name, or otherwise not decidable at parse
 * time. We only use this for duplicate-key detection - missing a dynamic
 * computed name is fine, a false positive on it would be worse.
 */
function objectLiteralPropertyName(prop: ts.ObjectLiteralElementLike): string | null {
  if (ts.isSpreadAssignment(prop)) return null;
  const name = (prop as { name?: ts.PropertyName }).name;
  if (!name) return null;
  if (ts.isIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name)) return name.text;
  if (ts.isNumericLiteral(name)) return name.text;
  // ComputedPropertyName, PrivateIdentifier - skip.
  return null;
}
