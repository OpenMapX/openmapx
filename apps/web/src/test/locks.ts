/** Web Locks shared by the tabs of a test: one holder at a time, the others in order. */
export function fakeLocks() {
  const waiting = new Map<string, (() => void)[]>();
  return {
    async request<T>(
      name: string,
      { ifAvailable, signal }: LockOptions,
      task: (lock: { name: string } | null) => Promise<T>,
    ): Promise<T> {
      const queue = waiting.get(name);
      if (queue && ifAvailable) return task(null);
      if (queue) {
        await new Promise<void>((resolve, reject) => {
          queue.push(resolve);
          signal?.addEventListener("abort", () => {
            queue.splice(queue.indexOf(resolve), 1);
            reject(signal.reason);
          });
        });
      } else {
        waiting.set(name, []);
      }
      try {
        return await task({ name });
      } finally {
        const next = waiting.get(name)?.shift();
        if (next) next();
        else waiting.delete(name);
      }
    },
  };
}
