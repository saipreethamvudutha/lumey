import { useEffect, useState } from 'react';

/**
 * Debounce a fast-changing value (e.g. a search box). Returns the input value
 * only after it has stayed unchanged for `delayMs`. Used by the kanban board
 * search so each keystroke doesn't refetch the backend.
 */
export function useDebouncedValue<T>(value: T, delayMs = 250): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(id);
  }, [value, delayMs]);
  return debounced;
}
