// The main thread's side of worker.js: start a job, follow its progress, cancel it.
// The worker (about 100 MB with its copy of the model) is created by the first
// job and shut down after a few idle minutes.

const IDLE_MS = 3 * 60e3;

export function createJobs(terrain) {
  let worker = null;
  let idle = null;
  let next = 1;
  const waiting = new Map(); // id -> { resolve, reject, onProgress }

  function stop(error) {
    worker?.terminate();
    worker = null;
    for (const job of waiting.values()) job.reject(error ?? new Error('stopped'));
    waiting.clear();
  }

  function start(t) {
    if (worker) return worker;
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => {
      const job = waiting.get(data.id);
      if (!job) return;
      if (data.progress !== undefined) return void job.onProgress?.(data.progress);
      waiting.delete(data.id);
      if (data.error) job.reject(new Error(data.error));
      else job.resolve(data.cancelled ? null : Object.assign(data.result, { ms: data.ms }));
      if (!waiting.size) idle = setTimeout(stop, IDLE_MS);
    };
    worker.onerror = (e) => stop(new Error(e.message || 'the analysis worker could not start'));
    worker.postMessage({ init: t.buffers() });
    return worker;
  }

  /**
   * { promise, cancel() }. The promise gives the result (with .ms, the time it
   * took) or null if cancelled, and rejects if the job failed.
   */
  return function run(type, params, onProgress) {
    const id = next++;
    let off = false;
    const promise = terrain.load().then(
      (t) =>
        new Promise((resolve, reject) => {
          if (off) return resolve(null);
          clearTimeout(idle);
          waiting.set(id, { resolve, reject, onProgress });
          start(t).postMessage({ id, type, params });
        }),
    );
    return {
      promise,
      cancel() {
        off = true;
        if (waiting.has(id)) worker?.postMessage({ cancel: id });
      },
    };
  };
}
