export function clearTimer(timer: number | undefined, clear: (handle: number) => void): undefined {
  if (timer !== undefined) clear(timer);
  return undefined;
}

export function boundedRecord<T>(record: Record<string, T>, limit: number): Record<string, T> {
  const entries = Object.entries(record);
  if (entries.length <= limit) return record;
  return Object.fromEntries(entries.slice(entries.length - limit));
}

// Detach before close(): the host may dispatch close after a new window opens.
export function createWindowOwner<W extends { on(event: "close", cb: () => void): () => void; close(): void }>() {
  let current: W | null = null;
  let unsubscribe: (() => void) | null = null;
  function detach() {
    const win = current;
    current = null;
    unsubscribe?.();
    unsubscribe = null;
    return win;
  }
  return {
    current: () => current,
    bind(win: W, onExternalClose: () => void) {
      if (win === current) return;
      detach();
      current = win;
      unsubscribe = win.on("close", () => {
        if (current !== win) return;
        detach();
        onExternalClose();
      });
    },
    close() { detach()?.close(); },
  };
}
