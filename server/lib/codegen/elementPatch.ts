/**
 * Surgical TSX edit: rewrite a JSX element's `style={{ ... }}` literal at a
 * source location supplied by the client (originally injected as a `data-rsl`
 * attribute by the source-location Babel plugin in
 * `infographics/buildPlugins/sourceLocationPlugin.ts`).
 *
 * The location convention matches Babel's `node.loc`:
 *   - line: 1-indexed
 *   - column: 0-indexed
 *
 * We do **not** round-trip through a printer - that would reformat unrelated
 * code. Instead we locate the existing object-literal text and splice a new
 * one in place. Existing non-literal initializers (e.g. `style={dynamic}`) are
 * rejected so the user is forced into the code pane for those - that's
 * intentional, since visual edits would silently overwrite the binding.
 */

import * as ts from "typescript";

type Loc = [
  startLine: number,
  startColumn: number,
  endLine: number,
  endColumn: number,
];

export function applyElementStylePatch(
  source: string,
  loc: Loc,
  styleUpdates: Record<string, string | number | boolean>,
): string {
  const sf = ts.createSourceFile(
    "index.tsx",
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    ts.ScriptKind.TSX,
  );

  const target = findJsxElementAt(sf, loc);
  if (!target) {
    throw new Error(
      `no JSX element at line ${loc[0]}:${loc[1]} (range up to ${loc[2]}:${loc[3]})`,
    );
  }

  const opening = ts.isJsxOpeningElement(target) ? target : target;
  const styleAttr = findStyleAttribute(opening);

  if (styleAttr === "non-literal") {
    throw new Error(
      "style attribute is bound to a non-literal expression - edit in code instead",
    );
  }

  if (styleAttr) {
    return rewriteExistingStyleObject(source, sf, styleAttr, styleUpdates);
  }
  return insertNewStyleAttribute(source, opening, styleUpdates);
}

/**
 * Walk the AST for a JsxOpeningElement / JsxSelfClosingElement whose tag-name
 * start position matches the (line, column) supplied by the client. We tolerate
 * 1-character drift in the column to handle minor differences between Babel's
 * `data-rsl` and the TypeScript compiler's own offsets.
 */
function findJsxElementAt(
  sf: ts.SourceFile,
  loc: Loc,
): ts.JsxOpeningElement | ts.JsxSelfClosingElement | null {
  const targetLine = loc[0] - 1; // ts is 0-indexed
  const targetCol = loc[1];

  let best: ts.JsxOpeningElement | ts.JsxSelfClosingElement | null = null;
  let bestScore = Number.POSITIVE_INFINITY;

  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const start = node.getStart(sf);
      const lc = sf.getLineAndCharacterOfPosition(start);
      const score =
        Math.abs(lc.line - targetLine) * 1000 +
        Math.abs(lc.character - targetCol);
      if (score < bestScore && score <= 5) {
        best = node;
        bestScore = score;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return best;
}

function findStyleAttribute(
  opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
): ts.JsxAttribute | "non-literal" | null {
  for (const attr of opening.attributes.properties) {
    if (!ts.isJsxAttribute(attr)) continue;
    if (!ts.isIdentifier(attr.name)) continue;
    if (attr.name.text !== "style") continue;
    const init = attr.initializer;
    if (!init) return "non-literal";
    if (
      ts.isJsxExpression(init) &&
      init.expression &&
      ts.isObjectLiteralExpression(init.expression)
    ) {
      return attr;
    }
    return "non-literal";
  }
  return null;
}

function rewriteExistingStyleObject(
  source: string,
  sf: ts.SourceFile,
  styleAttr: ts.JsxAttribute,
  styleUpdates: Record<string, string | number | boolean>,
): string {
  const init = styleAttr.initializer;
  if (
    !init ||
    !ts.isJsxExpression(init) ||
    !init.expression ||
    !ts.isObjectLiteralExpression(init.expression)
  ) {
    throw new Error("internal: style attribute initializer is not an object literal");
  }
  const obj = init.expression;

  const existingByKey = new Map<string, ts.ObjectLiteralElementLike>();
  const spreads: ts.SpreadAssignment[] = [];
  for (const p of obj.properties) {
    if (ts.isSpreadAssignment(p)) {
      spreads.push(p);
      continue;
    }
    const name = (p as { name?: ts.PropertyName }).name;
    if (!name) continue;
    const key = ts.isIdentifier(name)
      ? name.text
      : ts.isStringLiteral(name)
        ? name.text
        : null;
    if (key) existingByKey.set(key, p);
  }

  const orderedKeys: string[] = [];
  for (const k of existingByKey.keys()) orderedKeys.push(k);
  for (const k of Object.keys(styleUpdates)) {
    if (!existingByKey.has(k)) orderedKeys.push(k);
  }

  const parts: string[] = [];
  for (const sp of spreads) parts.push(sp.getText(sf));
  for (const k of orderedKeys) {
    if (k in styleUpdates) {
      parts.push(`${formatKey(k)}: ${formatValue(styleUpdates[k])}`);
    } else {
      const existing = existingByKey.get(k);
      if (existing) parts.push(existing.getText(sf));
    }
  }

  const newObjText = parts.length ? `{ ${parts.join(", ")} }` : `{}`;
  const start = obj.getStart(sf);
  const end = obj.getEnd();
  return source.slice(0, start) + newObjText + source.slice(end);
}

function insertNewStyleAttribute(
  source: string,
  opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  styleUpdates: Record<string, string | number | boolean>,
): string {
  const tagNameEnd = opening.tagName.getEnd();
  const entries = Object.entries(styleUpdates);
  const inner = entries
    .map(([k, v]) => `${formatKey(k)}: ${formatValue(v)}`)
    .join(", ");
  const insertion = ` style={{ ${inner} }}`;
  return source.slice(0, tagNameEnd) + insertion + source.slice(tagNameEnd);
}

function formatKey(key: string): string {
  return /^[a-zA-Z_$][a-zA-Z_$0-9]*$/.test(key) ? key : JSON.stringify(key);
}

function formatValue(value: string | number | boolean): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}
