'use strict';

const CRYPTO = require('crypto');
const FS = require('fs');
const PATH = require('path');

const MAX_JOBS_IN_MEMORY = 200;
const ID_RE = /^[0-9a-f-]{36}$/;

/**
 * Job store. Only one job runs at a time so two people cannot launch
 * overlapping imports against the same server.
 *
 * With a data directory (Railway volume), every job is written to
 * <dataDir>/jobs/<id>.json when it starts and when it finishes, so the
 * history and its reports survive restarts. A job found "running" at startup
 * was cut off by a restart and is marked as interrupted. Jobs older than the
 * retention period are deleted. Without a data directory everything stays in
 * memory.
 *
 * @param {Object} [options] options
 * @param {string} [options.dataDir] directory to persist jobs in
 * @param {number} [options.retentionDays] days to keep finished jobs
 * @param {function(string): void} [options.log] logger
 * @return {Object} job store
 */
function createJobStore(options) {
  const opts = options || {};
  const jobsDir = opts.dataDir ? PATH.join(opts.dataDir, 'jobs') : '';
  const retentionMs = (opts.retentionDays || 30) * 24 * 3600 * 1000;
  const log = opts.log || (() => {});
  const jobs = new Map();

  function serializable(job) {
    const copy = Object.assign({}, job);
    delete copy.promise;
    return copy;
  }

  function save(job) {
    if (!jobsDir) {
      return;
    }
    try {
      const path = PATH.join(jobsDir, `${job.id}.json`);
      const tmp = `${path}.tmp`;
      FS.writeFileSync(tmp, JSON.stringify(serializable(job)), 'utf8');
      FS.renameSync(tmp, path);
    } catch (err) {
      log(`[jobs] no se pudo guardar ${job.id}: ${err.message}`);
    }
  }

  function removeFile(id) {
    if (!jobsDir) {
      return;
    }
    try {
      FS.unlinkSync(PATH.join(jobsDir, `${id}.json`));
    } catch (err) {
      // already gone
    }
  }

  function load() {
    if (!jobsDir) {
      return;
    }
    FS.mkdirSync(jobsDir, { recursive: true });
    const now = Date.now();
    const names = FS.readdirSync(jobsDir);
    // Half-written files left by a crash in the middle of a save.
    names
      .filter((name) => name.endsWith('.json.tmp'))
      .forEach((name) => {
        try {
          FS.unlinkSync(PATH.join(jobsDir, name));
        } catch (err) {
          // ignore
        }
      });
    names
      .filter((name) => name.endsWith('.json') && ID_RE.test(name.slice(0, -5)))
      .forEach((name) => {
        let job;
        try {
          job = JSON.parse(FS.readFileSync(PATH.join(jobsDir, name), 'utf8'));
        } catch (err) {
          log(`[jobs] ignorando ${name}: ${err.message}`);
          return;
        }
        // Only trust files that look like a job we wrote: the id must be the
        // file name (it is used to build paths) and the fields the page sorts
        // and renders must have the right type.
        if (!job || typeof job !== 'object' || job.id !== name.slice(0, -5) || typeof job.createdAt !== 'string' || Number.isNaN(Date.parse(job.createdAt))) {
          log(`[jobs] ignorando ${name}: no tiene el formato esperado`);
          return;
        }
        if (now - Date.parse(job.createdAt) > retentionMs) {
          removeFile(job.id);
          return;
        }
        if (!['running', 'done', 'failed'].includes(job.status) || (job.status === 'done' && (!job.result || !Array.isArray(job.result.results)))) {
          log(`[jobs] ignorando ${name}: no tiene el formato esperado`);
          return;
        }
        if (job.status === 'running') {
          job.status = 'failed';
          job.interrupted = true;
          job.error = 'Interrumpida: el servicio se reinició mientras se ejecutaba. Si era una importación real, relanza el mismo CSV y verifica.';
          job.finishedAt = job.finishedAt || new Date().toISOString();
          save(job);
        }
        job.promise = Promise.resolve(job);
        jobs.set(job.id, job);
      });
    prune();
  }

  function prune() {
    const finished = Array.from(jobs.values())
      .filter((job) => job.status !== 'running')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const now = Date.now();
    finished.forEach((job) => {
      if (now - Date.parse(job.createdAt) > retentionMs) {
        jobs.delete(job.id);
        removeFile(job.id);
      }
    });
    // Memory cap: older jobs are dropped from memory (and disk) past the cap.
    while (jobs.size > MAX_JOBS_IN_MEMORY && finished.length > 0) {
      const oldest = finished.shift();
      if (jobs.has(oldest.id)) {
        jobs.delete(oldest.id);
        removeFile(oldest.id);
      }
    }
  }

  function running() {
    return Array.from(jobs.values()).find((job) => job.status === 'running') || null;
  }

  /**
   * Create a job and start it right away.
   * @param {Object} meta public job fields (type, mode, fileName, user...)
   * @param {function(function(Object): void, function(): boolean): Promise<Object>} task
   *   receives a progress callback and an isCancelled check, and resolves with the job result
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
      error: null,
      cancelRequested: false,
      cancelledBy: null
    });
    jobs.set(job.id, job);
    prune();
    save(job);

    job.promise = Promise.resolve()
      .then(() =>
        task(
          (progress) => {
            job.progress = progress;
          },
          () => job.cancelRequested
        )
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
        save(job);
        return job;
      });

    return job;
  }

  /**
   * Ask a running job to stop: rows already in flight finish, the rest are
   * reported as not-processed.
   * @param {string} id job id
   * @param {string} user who asked
   * @return {boolean} true when the job was running
   */
  function cancel(id, user) {
    const job = jobs.get(id);
    if (!job || job.status !== 'running') {
      return false;
    }
    if (!job.cancelRequested) {
      job.cancelRequested = true;
      job.cancelledBy = user || null;
      save(job);
    }
    return true;
  }

  load();

  return {
    start,
    cancel,
    running,
    persistent: Boolean(jobsDir),
    get: (id) => jobs.get(id) || null,
    list: () => Array.from(jobs.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  };
}

module.exports = { createJobStore };
