import { Component, Fragment, type ErrorInfo, type ReactNode } from "react";

interface State {
  error: Error | null;
  /** Bumped by Reset so the subtree remounts with fresh state. */
  generation: number;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { error: null, generation: 0 };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("Unhandled UI error", error, info.componentStack);
  }

  override render(): ReactNode {
    const { error, generation } = this.state;
    if (!error) return <Fragment key={generation}>{this.props.children}</Fragment>;
    return (
      <div className="eb" role="alert">
        <h1>Something went wrong</h1>
        <p>{error.message || "The interface hit an unexpected error."}</p>
        <div className="eb__actions">
          <button
            type="button"
            className="eb__btn eb__btn--primary"
            onClick={() => this.setState((s) => ({ error: null, generation: s.generation + 1 }))}
          >
            Reset
          </button>
          <button type="button" className="eb__btn" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
