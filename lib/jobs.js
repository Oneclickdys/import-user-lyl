'use strict';

const CRYPTO = require('crypto');

const MAX_JOBS = 50;

/**
 * In-memory job store. Jobs (and their reports) live only as long as the
 * process: a redeploy or restart clears them. Only one job runs at a time so
 * two people cannot launch overlapping imports against the same server.
 * @return {Object} job store
 */
function createJobStore() {
  const jobs = new Map();

  function prune() {
    if (jobs.size <= MAX_JOBS) {
      return;
    }
    const finished = Array.from(jobs.values())
      .filter((job) => job.status === 'done' || job.status === 'failed')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    while (jobs.size > MAX_JOBS && finished.length > 0) {
      jobs.delete(finished.shift().id);
    }
  }

  function running() {
    return Array.from(jobs.values()).find((job) => job.status === 'running') || null;
  }

  /**
   * Create a job and start it right away.
   * @param {Object} meta public job fields (type, mode, fileName, user...)
   * @param {function(function(Object): void): Promise<Object>} task receives a
   *   progress callback and resolves with the job result
   * @return {Object} the job (status 'running')
   */
  function start(meta, task) {
    const job = Object.assign({}, meta, {
      id: CRYPTO.randomUUID(),
      status: 'running',
      createdAt: new Date().toISOString(),
      finishedAt: null,
      progress: { processed: 0, total: 0 },
      result: null,
      error: null
    });
    jobs.set(job.id, job);
    prune();

    job.promise = Promise.resolve()
      .then(() =>
        task((progress) => {
          job.progress = progress;
        })
      )
      .then((result) => {
        job.result = result;
        job.status = 'done';
      })
      .catch((err) => {
        job.error = err && err.message ? err.message : String(err);
        job.status = 'failed';
      })
      .then(() => {
        job.finishedAt = new Date().toISOString();
        return job;
      });

    return job;
  }

  return {
    start,
    running,
    get: (id) => jobs.get(id) || null,
    list: () => Array.from(jobs.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  };
}

module.exports = { createJobStore };
