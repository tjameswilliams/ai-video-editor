import { Component, type ReactNode } from "react";
import { useStore } from "../../../store";

interface State {
  error: Error | null;
}

/**
 * Catches React render errors thrown by the Remotion Player when the user's
 * edited code is syntactically valid but fails at runtime. Without this, a bad
 * edit takes down the whole editor pane.
 */
export class PreviewErrorBoundary extends Component<
  { children: ReactNode },
  State
> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error) {
    useStore.getState().setRemotionEditorRuntimeError(error.message);
  }

  componentDidUpdate(_prev: { children: ReactNode }, prevState: State) {
    // Reset boundary when children change after an error so a fixed edit clears it.
    if (prevState.error && this.state.error && prevState.error === this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="h-full w-full flex items-center justify-center bg-zinc-950 text-amber-300 text-xs font-mono p-4">
          <div>
            <div className="font-semibold mb-1">Preview crashed</div>
            <div className="opacity-80">{this.state.error.message}</div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
