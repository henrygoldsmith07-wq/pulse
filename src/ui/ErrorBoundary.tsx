import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * Catches a render-time throw so one broken part of Pulse cannot take the
 * whole app down to a blank page.
 *
 * The engine does real work in the render path — a scan runs when the app
 * opens — and a scan can fail on data nobody anticipated. Before this
 * existed, that failure unmounted the whole tree: the user saw a white
 * screen and no way back, and everything they had imported looked lost. It
 * was not lost. It was a single component throwing.
 *
 * What the fallback says matters as much as that it appears. It does not
 * claim the data is fine unless it knows, and it does not apologise for an
 * error it cannot describe.
 */
export interface ErrorBoundaryProps {
  children: ReactNode;
  /** What failed, in the user's terms: "the Timeline", "the search results". */
  label?: string;
  /** Shown when the error is not something the user can act on. */
  onReset?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // Kept in the console rather than a telemetry service: Pulse has no
    // backend, and a privacy product that phones home would be a different
    // product than the one described in the README.
    console.error("Pulse could not render this part of the app", error, info.componentStack);
  }

  private reset = (): void => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    const label = this.props.label ?? "this part of Pulse";
    return (
      <div className="app__error" role="alert">
        <h2>{label} could not be shown</h2>
        <p>
          Something in this part of Pulse failed while it was drawing. Your data is untouched — it is still on this
          device, and nothing was sent anywhere. You can try again, or move to another section.
        </p>
        {error.message ? (
          <p className="app__error-detail">
            <strong>What failed:</strong> {error.message}
          </p>
        ) : null}
        <button type="button" className="app__error-retry" onClick={this.reset}>
          Try again
        </button>
      </div>
    );
  }
}
