/**
 * Runs a task again and again, one run at a time, surviving failures.
 * Returns a function that stops it and waits for the current run.
 */
export function every(ms: number, name: string, task: () => Promise<void>): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout;
  let running = Promise.resolve();
  const run = () => {
    running = task()
      .catch((err) => console.error(`${name}:`, err instanceof Error ? err.message : err))
      .then(() => {
        if (!stopped) timer = setTimeout(run, ms);
      });
  };
  run();
  return () => {
    stopped = true;
    clearTimeout(timer);
    return running;
  };
}
