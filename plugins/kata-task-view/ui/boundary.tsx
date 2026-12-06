import { Component, type ErrorInfo, type ReactNode } from "react";
import { ErrorBanner } from "./primitives.tsx";

type Props = {
  /** What could not be shown, as the banner title. */
  title: string;
  /** A new key (another tab or item) shows the part again. */
  resetKey: string;
  /** Read the part's data again before Retry shows it again. */
  onRetry?: () => unknown;
  /** Leave the part, such as closing the detail sheet that replaced the list; the part shows again. */
  onClose?: () => void;
  /** The leave button's label. */
  closeLabel?: string;
  children: ReactNode;
};
type State = { error: Error | null; resetKey: string };

/**
 * Keeps a failure in one part of the page to that part: it shows an inline error with Retry
 * instead of letting bb disable the whole panel for the session.
 */
export class PartBoundary extends Component<Props, State> {
  override state: State = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.resetKey ? null : { error: null, resetKey: props.resetKey };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.warn(`[kata-task-view] ${this.props.title}: ${error.message}`, info.componentStack);
  }

  close = () => {
    this.props.onClose?.();
    this.setState({ error: null });
  };

  retry = async () => {
    try { await this.props.onRetry?.(); } finally { this.setState({ error: null }); }
  };

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const button = "rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
    return <div className="p-4">
      <ErrorBanner title={this.props.title}>
        <p className="break-words">{error.message}</p>
        <div className="mt-2 flex gap-2">
          <button type="button" onClick={() => { void this.retry(); }} className={button}>Retry</button>
          {this.props.onClose ? <button type="button" onClick={this.close} className={button}>{this.props.closeLabel ?? "Close"}</button> : null}
        </div>
      </ErrorBanner>
    </div>;
  }
}
