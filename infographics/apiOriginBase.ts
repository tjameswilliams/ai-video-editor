/**
 * Injects a `<base href>` tag into the document head so relative URLs like
 * `/api/uploads/foo.png` resolve against the API server during Remotion
 * export, not against Remotion's bundle-serve origin (random localhost
 * ports). Editor preview goes through Vite's `/api` proxy so it doesn't
 * need this — `apiOrigin` is only passed in by the server-side renderer.
 *
 * Called synchronously during the InfographicFrame render so the base is
 * present in the DOM before React commits any child <img>/<Img>/<image>
 * elements that would otherwise issue requests to the wrong origin.
 */
export function ensureApiOriginBase(apiOrigin: string | undefined): void {
  if (!apiOrigin) return;
  if (typeof document === "undefined") return;
  const href = apiOrigin.endsWith("/") ? apiOrigin : apiOrigin + "/";
  let base = document.head.querySelector("base[data-api-origin]") as HTMLBaseElement | null;
  if (base) {
    if (base.getAttribute("href") !== href) base.setAttribute("href", href);
    return;
  }
  base = document.createElement("base");
  base.setAttribute("href", href);
  base.setAttribute("data-api-origin", "1");
  document.head.insertBefore(base, document.head.firstChild);
}
