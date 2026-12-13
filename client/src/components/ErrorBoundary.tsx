import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

interface Props {
  children: ReactNode;
  /** When this value changes (e.g. the route), a caught error is cleared. */
  resetKey?: string;
  /** Fill the viewport (top-level boundary) instead of sitting inside the page chrome. */
  fullPage?: boolean;
}

interface State {
  error: Error | null;
}

/** Keeps a render-time crash from blanking the whole app. */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Unhandled client error', error, info.componentStack);
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div
        role="alert"
        style={{
          padding: '64px 20px',
          textAlign: 'center',
          minHeight: this.props.fullPage ? '100vh' : undefined,
          boxSizing: 'border-box',
        }}
      >
        <div style={{ fontFamily: "'Spectral',serif", fontSize: 21, fontWeight: 500 }}>
          Something went wrong
        </div>
        <div style={{ fontSize: 14, color: 'var(--fnt)', margin: '6px auto 16px', maxWidth: 420 }}>
          This screen hit an unexpected error. Your QuickBooks data is not affected. Reloading
          usually fixes it.
        </div>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            border: '1px solid var(--bd2)',
            background: 'var(--card)',
            color: 'inherit',
            borderRadius: 7,
            height: 34,
            padding: '0 14px',
            cursor: 'pointer',
            fontFamily: 'inherit',
            fontSize: 13.5,
            fontWeight: 600,
          }}
        >
          Reload
        </button>
      </div>
    );
  }
}
