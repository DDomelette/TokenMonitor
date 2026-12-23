import React from 'react';

export default class LoadBoundary extends React.Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="startup-state">
        仪表盘加载失败
        <button type="button" onClick={() => window.location.reload()}>重新加载</button>
      </div>
    );
  }
}
