const locks = new Map<string, Promise<void>>();

export async function acquireLocalImportLock(key: string) {
  const previous = locks.get(key) ?? Promise.resolve();
  let releasePromise!: () => void;
  const current = new Promise<void>((resolve) => { releasePromise = resolve; });
  const queued = previous.then(() => current);
  locks.set(key, queued);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releasePromise();
    if (locks.get(key) === queued) locks.delete(key);
  };
}

export async function withLocalImportLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const release = await acquireLocalImportLock(key);
  try {
    return await operation();
  } finally {
    release();
  }
}
