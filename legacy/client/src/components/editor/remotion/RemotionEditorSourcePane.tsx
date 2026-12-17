import CodeMirror from "@uiw/react-codemirror";
import { javascript } from "@codemirror/lang-javascript";
import { useStore } from "../../../store";

const extensions = [javascript({ jsx: true, typescript: true })];

export function RemotionEditorSourcePane() {
  const draft = useStore((s) => s.remotionEditorDraft);
  const setDraft = useStore((s) => s.setRemotionEditorDraft);

  return (
    <div className="h-full overflow-auto bg-zinc-950">
      <CodeMirror
        value={draft}
        height="100%"
        theme="dark"
        extensions={extensions}
        onChange={(value) => setDraft(value)}
        basicSetup={{
          lineNumbers: true,
          foldGutter: true,
          highlightActiveLine: true,
          highlightActiveLineGutter: true,
          autocompletion: true,
        }}
        className="h-full text-[12px] font-mono"
      />
    </div>
  );
}
