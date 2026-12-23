import { useEffect, useState } from 'react';
import { getTokenSpeed, onTokenSpeedChanged } from '../api.js';

export default function useTokenSpeed() {
  const [value, setValue] = useState(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    let received = false;
    const unsubscribe = onTokenSpeedChanged((snapshot) => {
      if (!active) return;
      received = true;
      setValue(snapshot);
      setError(false);
    });
    getTokenSpeed().then((snapshot) => {
      if (!active || received) return;
      setValue(snapshot);
      setError(!snapshot);
    }).catch(() => {
      if (active && !received) setError(true);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [attempt]);

  return {
    value, error, loading: !value && !error,
    retry() { setError(false); setAttempt(n => n + 1); }
  };
}
