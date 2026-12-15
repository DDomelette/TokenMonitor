import { useEffect, useState } from 'react';
import { getTokenSpeed, onTokenSpeedChanged } from '../api.js';

export default function useTokenSpeed() {
  const [snapshot, setSnapshot] = useState(null);

  useEffect(() => {
    let active = true;
    let liveRevision = 0;
    const initialRevision = liveRevision;
    const unsubscribe = onTokenSpeedChanged((value) => {
      if (!active) return;
      liveRevision += 1;
      setSnapshot(value);
    });
    getTokenSpeed()
      .then((value) => {
        if (active && liveRevision === initialRevision) setSnapshot(value);
      })
      .catch(() => {});
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  return snapshot;
}
