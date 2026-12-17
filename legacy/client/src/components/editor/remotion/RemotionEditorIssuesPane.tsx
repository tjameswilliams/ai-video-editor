import { useStore } from "../../../store";

export function RemotionEditorIssuesPane() {
  const validation = useStore((s) => s.remotionEditorValidationErrors);
  const smokeError = useStore((s) => s.remotionEditorSmokeError);
  const runtimeError = useStore((s) => s.remotionEditorRuntimeError);

  const hasIssues =
    validation.length > 0 || !!smokeError || !!runtimeError;

  return (
    <div className="border-t border-zinc-800 bg-zinc-900 px-3 py-2 text-[11px] max-h-32 overflow-auto shrink-0">
      {!hasIssues && <div className="text-zinc-500">No issues.</div>}
      {validation.length > 0 && (
        <div className="text-red-400 font-mono">
          {validation.map((e, i) => (
            <div key={i}>· {e}</div>
          ))}
        </div>
      )}
      {runtimeError && (
        <div className="text-amber-400 font-mono mt-1">
          · runtime: {runtimeError}
        </div>
      )}
      {smokeError && (
        <div className="text-amber-300 font-mono mt-1">
          · smoke render: {smokeError}
        </div>
      )}
    </div>
  );
}
