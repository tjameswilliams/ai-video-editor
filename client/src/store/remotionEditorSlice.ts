import type { StateCreator } from "zustand";
import { api, ApiError } from "../api/client";
import type { AppState } from "./index";

/**
 * Pull the component authoring/validation errors out of a 422 ApiError. The
 * authoring endpoint returns `{ lastErrors: [...] }`, the save endpoint returns
 * `{ errors: [...] }` — pass whichever key applies. Returns null when this
 * isn't a structured 422, so the caller falls back to a generic message.
 */
function validationErrorsFromApiError(err: unknown, key: "lastErrors" | "errors"): string[] | null {
  if (err instanceof ApiError && err.status === 422 && err.body && typeof err.body === "object") {
    const arr = (err.body as Record<string, unknown>)[key];
    if (Array.isArray(arr)) return arr as string[];
  }
  return null;
}

export type RemotionEditorSaveStatus =
  | "idle"
  | "dirty"
  | "saving"
  | "saved"
  | "error";

export interface RemotionEditorMeta {
  brief: string;
  createdAt: string;
  hash: string;
}

/** Source location encoded in the [data-rsl] attribute by the source-loc Babel plugin. */
export type ElementLoc = [
  startLine: number,
  startColumn: number,
  endLine: number,
  endColumn: number,
];

/**
 * Why we entered code-edit mode. The two scopes share most state (source,
 * draft, scrubber) but diverge on header chrome, fork semantics, and where
 * "Done" lands the user. Chat scoping itself is keyed on the hash, not the
 * scope — overlays and styleguide animations sharing a hash share the thread.
 */
export type EditingScope = "overlay" | "styleguide-animation";

export type EditingContext =
  | { scope: "overlay"; overlayId: string }
  | {
      scope: "styleguide-animation";
      animationId: string;
      defaultDurationSeconds: number;
    };

export interface RemotionEditorSlice {
  /** When set, EditorPane / StyleguideBuilderPane swap to RemotionEditorPane. */
  editingComponentHash: string | null;
  editingScope: EditingScope | null;
  /** Overlay scope only — anchors handle drags + scrubber duration. */
  editingOverlayId: string | null;
  /** Styleguide-animation scope only — points back to the row the card came from. */
  editingStyleguideAnimationId: string | null;
  /** Styleguide-animation scope only — fallback duration when there's no overlay. */
  editingStyleguideAnimationDuration: number | null;

  remotionEditorDraft: string;
  /** Last-known-saved source. Diverges from draft only while the user is typing. */
  remotionEditorBaseline: string;
  remotionEditorMeta: RemotionEditorMeta | null;

  remotionEditorSaveStatus: RemotionEditorSaveStatus;
  remotionEditorValidationErrors: string[];
  remotionEditorSmokeError: string | null;
  /** Caught by PreviewErrorBoundary when the live Player throws. */
  remotionEditorRuntimeError: string | null;

  remotionEditorScrub: number;
  remotionEditorIsPlayingPreview: boolean;
  /** Bumped on every explicit seek so InfographicLayer re-syncs. */
  remotionEditorSeekVersion: number;
  /**
   * Bumped to force a full remount of the canvas Player + cache-bust the
   * smoke poster. Decoupled from seekVersion so user-initiated reloads also
   * re-fetch the on-disk preview, not just re-seek the existing player.
   */
  remotionEditorPreviewVersion: number;

  /** Element selected on canvas (Phase B). null when nothing is selected. */
  remotionEditorSelectedElementLoc: ElementLoc | null;

  openRemotionEditor: (componentHash: string, ctx: EditingContext) => Promise<void>;
  closeRemotionEditor: () => Promise<void>;
  setRemotionEditorDraft: (value: string) => void;
  flushRemotionEditorSave: () => Promise<void>;
  triggerSmokeRender: () => Promise<void>;
  forkRemotionComponent: () => Promise<void>;
  /**
   * Drop any pending debounced save without writing. Used by the chat stream's
   * tool-result handler before re-pulling source the LLM just modified — so a
   * stale draft doesn't clobber the LLM's edit.
   */
  cancelRemotionEditorPendingSave: () => void;
  /** User-initiated canvas reload: remount Player + cache-bust the poster. */
  reloadRemotionEditorPreview: () => void;
  /**
   * Re-author the current component from a (possibly edited) brief, rebind
   * the overlay or styleguide animation to the new hash, and reopen the
   * editor on it. Throws on authoring failure with the LLM's last errors
   * surfaced via `remotionEditorValidationErrors`.
   */
  regenerateRemotionComponent: (brief: string) => Promise<void>;
  setRemotionEditorScrub: (t: number) => void;
  setRemotionEditorIsPlayingPreview: (v: boolean) => void;
  setRemotionEditorRuntimeError: (msg: string | null) => void;
  setRemotionEditorSelectedElement: (loc: ElementLoc | null) => void;
  patchSelectedElementStyle: (
    styleUpdates: Record<string, string | number | boolean>,
  ) => Promise<void>;
}

const SAVE_DEBOUNCE_MS = 600;
let _saveTimer: ReturnType<typeof setTimeout> | null = null;

function clearSaveTimer() {
  if (_saveTimer) {
    clearTimeout(_saveTimer);
    _saveTimer = null;
  }
}

export const createRemotionEditorSlice: StateCreator<
  AppState,
  [],
  [],
  RemotionEditorSlice
> = (set, get) => ({
  editingComponentHash: null,
  editingScope: null,
  editingOverlayId: null,
  editingStyleguideAnimationId: null,
  editingStyleguideAnimationDuration: null,
  remotionEditorDraft: "",
  remotionEditorBaseline: "",
  remotionEditorMeta: null,
  remotionEditorSaveStatus: "idle",
  remotionEditorValidationErrors: [],
  remotionEditorSmokeError: null,
  remotionEditorRuntimeError: null,
  remotionEditorScrub: 0,
  remotionEditorIsPlayingPreview: false,
  remotionEditorSeekVersion: 0,
  remotionEditorPreviewVersion: 0,
  remotionEditorSelectedElementLoc: null,

  openRemotionEditor: async (hash, ctx) => {
    clearSaveTimer();
    set({
      editingComponentHash: hash,
      editingScope: ctx.scope,
      editingOverlayId: ctx.scope === "overlay" ? ctx.overlayId : null,
      editingStyleguideAnimationId:
        ctx.scope === "styleguide-animation" ? ctx.animationId : null,
      editingStyleguideAnimationDuration:
        ctx.scope === "styleguide-animation" ? ctx.defaultDurationSeconds : null,
      remotionEditorDraft: "",
      remotionEditorBaseline: "",
      remotionEditorMeta: null,
      remotionEditorSaveStatus: "idle",
      remotionEditorValidationErrors: [],
      remotionEditorSmokeError: null,
      remotionEditorRuntimeError: null,
      remotionEditorScrub: 0,
      remotionEditorIsPlayingPreview: false,
      remotionEditorSeekVersion: 0,
      remotionEditorSelectedElementLoc: null,
    });
    try {
      const res = await api.getCustomComponentSource(hash);
      set({
        remotionEditorDraft: res.source,
        remotionEditorBaseline: res.source,
        remotionEditorMeta: { brief: res.brief, createdAt: res.createdAt, hash: res.hash },
        remotionEditorSaveStatus: "saved",
      });
    } catch (err) {
      set({
        remotionEditorSaveStatus: "error",
        remotionEditorValidationErrors: [
          `failed to load source: ${(err as Error).message}`,
        ],
      });
    }
    // Swap chat to the per-component thread for this hash. loadMessages
    // dispatches by mode (component > styleguide > project), so simply
    // reloading is enough.
    set({ messages: [], messagesLoaded: false });
    await get().loadMessages();
  },

  closeRemotionEditor: async () => {
    await get().flushRemotionEditorSave();
    clearSaveTimer();
    set({
      editingComponentHash: null,
      editingScope: null,
      editingOverlayId: null,
      editingStyleguideAnimationId: null,
      editingStyleguideAnimationDuration: null,
      remotionEditorDraft: "",
      remotionEditorBaseline: "",
      remotionEditorMeta: null,
      remotionEditorSaveStatus: "idle",
      remotionEditorValidationErrors: [],
      remotionEditorSmokeError: null,
      remotionEditorRuntimeError: null,
      remotionEditorSelectedElementLoc: null,
    });
    // Restore the project- or styleguide-scoped thread.
    set({ messages: [], messagesLoaded: false });
    await get().loadMessages();
  },

  cancelRemotionEditorPendingSave: () => {
    clearSaveTimer();
    const draft = get().remotionEditorDraft;
    const baseline = get().remotionEditorBaseline;
    if (draft === baseline && get().remotionEditorSaveStatus !== "saved") {
      set({ remotionEditorSaveStatus: "saved" });
    }
  },

  reloadRemotionEditorPreview: () =>
    set((s) => ({ remotionEditorPreviewVersion: s.remotionEditorPreviewVersion + 1 })),

  regenerateRemotionComponent: async (brief) => {
    const hash = get().editingComponentHash;
    const scope = get().editingScope;
    if (!hash || !scope) return;
    const trimmed = brief.trim();
    if (!trimmed) {
      set({
        remotionEditorSaveStatus: "error",
        remotionEditorValidationErrors: ["brief is empty"],
      });
      return;
    }

    // Resolve duration from the binding the editor was opened against.
    let durationSeconds = 3;
    let overlayId: string | null = null;
    let animationId: string | null = null;
    if (scope === "overlay") {
      overlayId = get().editingOverlayId;
      const overlay = get()
        .tracks.flatMap((t) => t.overlays ?? [])
        .find((o) => o.id === overlayId);
      if (overlay) {
        durationSeconds = Math.max(0.5, overlay.endTime - overlay.startTime);
      }
    } else {
      animationId = get().editingStyleguideAnimationId;
      durationSeconds = get().editingStyleguideAnimationDuration ?? 3;
    }

    // Don't let a debounced save fire mid-regenerate and clobber the source
    // we're about to replace.
    clearSaveTimer();
    set({
      remotionEditorSaveStatus: "saving",
      remotionEditorValidationErrors: [],
      remotionEditorSmokeError: null,
    });

    try {
      const { newHash } = await api.regenerateCustomComponentByHash(hash, {
        brief: trimmed,
        durationSeconds,
      });

      if (scope === "overlay" && overlayId) {
        await get().updateOverlay(overlayId, {
          component: `custom.${newHash}`,
          properties: JSON.stringify({ brief: trimmed }),
        });
        await get().openRemotionEditor(newHash, { scope: "overlay", overlayId });
      } else if (scope === "styleguide-animation" && animationId) {
        const sgId = get().activeStyleguide?.id;
        await get().updateStyleguideAnimation(animationId, {
          componentHash: newHash,
          brief: trimmed,
        });
        if (sgId) await get().loadStyleguide(sgId);
        await get().openRemotionEditor(newHash, {
          scope: "styleguide-animation",
          animationId,
          defaultDurationSeconds: durationSeconds,
        });
      }
    } catch (err) {
      // 422 from authoring includes lastErrors — surface them in the issues pane.
      const lastErrors = validationErrorsFromApiError(err, "lastErrors");
      if (lastErrors) {
        set({
          remotionEditorSaveStatus: "error",
          remotionEditorValidationErrors: lastErrors,
        });
        return;
      }
      const message = (err as Error).message ?? "regenerate failed";
      set({
        remotionEditorSaveStatus: "error",
        remotionEditorValidationErrors: [`regenerate failed: ${message}`],
      });
    }
  },

  setRemotionEditorDraft: (value) => {
    const baseline = get().remotionEditorBaseline;
    set({
      remotionEditorDraft: value,
      remotionEditorSaveStatus: value === baseline ? "saved" : "dirty",
      remotionEditorRuntimeError: null,
    });
    clearSaveTimer();
    if (value === baseline) return;
    _saveTimer = setTimeout(() => {
      _saveTimer = null;
      void get().flushRemotionEditorSave();
    }, SAVE_DEBOUNCE_MS);
  },

  flushRemotionEditorSave: async () => {
    clearSaveTimer();
    const hash = get().editingComponentHash;
    const draft = get().remotionEditorDraft;
    const baseline = get().remotionEditorBaseline;
    if (!hash) return;
    if (draft === baseline) return;
    set({ remotionEditorSaveStatus: "saving" });
    try {
      const res = await api.putCustomComponentSource(hash, { source: draft });
      if (!res.ok) {
        set({
          remotionEditorSaveStatus: "error",
          remotionEditorValidationErrors: res.errors ?? [],
        });
        return;
      }
      set({
        remotionEditorBaseline: draft,
        remotionEditorSaveStatus: "saved",
        remotionEditorValidationErrors: [],
      });
      // Background smoke render — runtime errors bubble up via the smoke-error banner.
      void get().triggerSmokeRender();
    } catch (err) {
      // 422 carries the validation payload as { errors: [...] }.
      const errors = validationErrorsFromApiError(err, "errors");
      if (errors) {
        set({
          remotionEditorSaveStatus: "error",
          remotionEditorValidationErrors: errors,
        });
        return;
      }
      const message = (err as Error).message ?? "save failed";
      set({
        remotionEditorSaveStatus: "error",
        remotionEditorValidationErrors: [message],
      });
    }
  },

  triggerSmokeRender: async () => {
    const hash = get().editingComponentHash;
    if (!hash) return;
    try {
      const res = await api.smokeRenderCustomComponent(hash);
      set({ remotionEditorSmokeError: res.ok ? null : res.error ?? "smoke render failed" });
      // Smoke just regenerated the on-disk poster — bump previewVersion so
      // the canvas re-fetches it (the poster URL is `immutable`-cached).
      if (res.ok) get().reloadRemotionEditorPreview();
    } catch (err) {
      set({ remotionEditorSmokeError: (err as Error).message });
    }
  },

  forkRemotionComponent: async () => {
    const hash = get().editingComponentHash;
    const scope = get().editingScope;
    const overlayId = get().editingOverlayId;
    // Fork is overlay-only: a styleguide_animations row is 1:1 with its
    // componentHash, so forking would orphan the row's link. The header
    // hides the button for non-overlay scope; this is a defensive guard.
    if (!hash || scope !== "overlay" || !overlayId) return;
    await get().flushRemotionEditorSave();
    try {
      const { newHash, componentId } = await api.forkCustomComponent(hash, overlayId);
      // Reload tracks so the overlay row reflects the new component id.
      await get().loadTracks();
      // Re-bootstrap the editor on the freshly-forked hash.
      await get().openRemotionEditor(newHash, { scope: "overlay", overlayId });
      // componentId is unused locally but returned for symmetry with the API.
      void componentId;
    } catch (err) {
      set({
        remotionEditorSaveStatus: "error",
        remotionEditorValidationErrors: [
          `fork failed: ${(err as Error).message}`,
        ],
      });
    }
  },

  setRemotionEditorScrub: (t) =>
    set((s) => ({
      remotionEditorScrub: t,
      remotionEditorSeekVersion: s.remotionEditorSeekVersion + 1,
    })),

  setRemotionEditorIsPlayingPreview: (v) =>
    set({ remotionEditorIsPlayingPreview: v }),

  setRemotionEditorRuntimeError: (msg) =>
    set({ remotionEditorRuntimeError: msg }),

  setRemotionEditorSelectedElement: (loc) =>
    set({ remotionEditorSelectedElementLoc: loc }),

  patchSelectedElementStyle: async (styleUpdates) => {
    const hash = get().editingComponentHash;
    const loc = get().remotionEditorSelectedElementLoc;
    if (!hash || !loc) return;
    // Make sure any pending typed edits are flushed first — otherwise the
    // PATCH operates on stale source.
    await get().flushRemotionEditorSave();
    try {
      const res = await api.patchCustomComponentElement(hash, { loc, styleUpdates });
      if (!res.ok) {
        set({
          remotionEditorSaveStatus: "error",
          remotionEditorValidationErrors: res.errors ?? [],
        });
        return;
      }
      set({
        remotionEditorDraft: res.source,
        remotionEditorBaseline: res.source,
        remotionEditorSaveStatus: "saved",
        remotionEditorValidationErrors: [],
      });
      void get().triggerSmokeRender();
    } catch (err) {
      set({
        remotionEditorSaveStatus: "error",
        remotionEditorValidationErrors: [(err as Error).message],
      });
    }
  },
});
