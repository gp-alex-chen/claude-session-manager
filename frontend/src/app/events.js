export function createEventBus({onError} = {}) {
  const topics = new Map();
  function report(error) {
    try {Promise.resolve(onError?.(error)).catch(() => {});} catch { /* Error reporting must not interrupt delivery. */ }
  }
  function on(topic, handler) {
    const listener = {handler, active: true};
    if (!topics.has(topic)) topics.set(topic, new Set());
    const listeners = topics.get(topic);
    listeners.add(listener);
    return () => {
      listener.active = false;
      listeners.delete(listener);
      if (!listeners.size && topics.get(topic) === listeners) topics.delete(topic);
    };
  }
  function emit(topic, payload) {
    const pending = [];
    // Snapshot registration order; reentrant emissions get a fresh snapshot.
    for (const listener of [...(topics.get(topic) || [])]) {
      if (!listener.active) continue;
      const reportActive = error => {if (listener.active) report(error);};
      try {pending.push(Promise.resolve(listener.handler(payload)).catch(reportActive));}
      catch (error) {reportActive(error);}
    }
    return Promise.all(pending).then(() => undefined);
  }
  function clear() {
    for (const listeners of topics.values()) for (const listener of listeners) listener.active = false;
    topics.clear();
  }
  return {on, emit, clear};
}
