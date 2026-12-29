const MAX_CONCURRENT_RENDERS = 2;

interface RenderJob {
  priority: number;
  cancelled: boolean;
  start: () => Promise<void>;
}

let activeCount = 0;
const queue: RenderJob[] = [];

function pump() {
  while (activeCount < MAX_CONCURRENT_RENDERS && queue.length > 0) {
    let bestIndex = 0;
    for (let i = 1; i < queue.length; i++) {
      if (queue[i].priority < queue[bestIndex].priority) {
        bestIndex = i;
      }
    }
    const [job] = queue.splice(bestIndex, 1);
    if (!job || job.cancelled) continue;
    activeCount++;
    void job
      .start()
      .catch(() => {})
      .finally(() => {
        activeCount--;
        pump();
      });
  }
}

/**
 * Schedules a PDF canvas render with bounded concurrency and priority
 * (lower priority number runs sooner, e.g. distance from active page).
 */
export function schedulePdfRender(
  start: () => Promise<void>,
  priority = 0,
): () => void {
  const job: RenderJob = { priority, cancelled: false, start };
  queue.push(job);
  pump();
  return () => {
    job.cancelled = true;
    const index = queue.indexOf(job);
    if (index >= 0) queue.splice(index, 1);
  };
}

export function isPdfRenderCancelled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error.name === 'RenderingCancelledException' ||
      error.name === 'AbortException')
  );
}
