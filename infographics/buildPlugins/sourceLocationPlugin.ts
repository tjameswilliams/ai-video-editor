/**
 * Babel plugin: inject `data-rsl="<startLine>:<startColumn>:<endLine>:<endColumn>"`
 * onto every JSX opening element under `infographics/custom/**`.
 *
 * Used by the Remotion code editor's element-level selection: clicking on a
 * rendered DOM node walks up to the nearest `[data-rsl]`, parses the source
 * loc, and asks the server to surgically rewrite the matching JSX element's
 * `style={{ ... }}` literal (see server/lib/codegen/elementPatch.ts).
 *
 * Scoped strictly to the per-component custom files so unrelated client code
 * (built-in components, app shell, libraries) is untouched. Skips React
 * fragments — they don't render a DOM node.
 *
 * Loc convention matches Babel's node.loc:
 *   - line: 1-indexed
 *   - column: 0-indexed
 *
 * Idempotent — if `data-rsl` is already present (e.g. plugin runs twice in a
 * dev refresh) we leave the existing attribute alone so values don't drift.
 *
 * Plugin types are kept loose to avoid pulling @babel/core / @babel/types into
 * this package's tsconfig. Babel calls into it at runtime; the rest of this
 * file's correctness is enforced by integration testing the editor.
 */

const FILE_PATTERN = /\/infographics\/custom\/[^/]+\/index\.tsx?$/;

interface BabelTypesNS {
  isJSXAttribute(n: unknown): boolean;
  isJSXIdentifier(n: unknown): boolean;
  jsxAttribute(name: unknown, value: unknown): unknown;
  jsxIdentifier(name: string): unknown;
  stringLiteral(value: string): unknown;
}

interface PluginAPI {
  types: BabelTypesNS;
}

interface JSXAttributeNode {
  name: { name?: string };
}

interface JSXOpeningElementNode {
  attributes: unknown[];
  loc?: {
    start: { line: number; column: number };
    end: { line: number; column: number };
  };
}

interface VisitorPath {
  node: JSXOpeningElementNode;
}

interface VisitorState {
  filename?: string;
  file?: { opts?: { filename?: string } };
}

export default function sourceLocationPlugin({ types: t }: PluginAPI) {
  return {
    name: "infographics-source-location",
    visitor: {
      JSXOpeningElement(path: VisitorPath, state: VisitorState) {
        const filename = state.filename ?? state.file?.opts?.filename ?? "";
        if (!FILE_PATTERN.test(filename)) return;

        const node = path.node;
        for (const attr of node.attributes) {
          const a = attr as JSXAttributeNode;
          if (
            t.isJSXAttribute(a) &&
            t.isJSXIdentifier(a.name) &&
            a.name.name === "data-rsl"
          ) {
            return;
          }
        }

        const loc = node.loc;
        if (!loc) return;
        const value = `${loc.start.line}:${loc.start.column}:${loc.end.line}:${loc.end.column}`;

        node.attributes.push(
          t.jsxAttribute(t.jsxIdentifier("data-rsl"), t.stringLiteral(value)),
        );
      },
    },
  };
}
