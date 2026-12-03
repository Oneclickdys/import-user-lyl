'use strict';

/**
 * Run an async function over every item with at most `limit` in flight.
 * Results keep the input order. The worker must not throw (callers catch per
 * item); if it does, the whole run rejects.
 * @param {Array<*>} items items to process
 * @param {number} limit max concurrent workers (>= 1)
 * @param {function(*, number): Promise<*>} worker async worker
 * @param {function(number): void} [onDone] called with the processed count after each item
 * @return {Promise<Array<*>>} worker results in input order
 */
async function mapWithConcurrency(items, limit, worker, onDone) {
  const results = new Array(items.length);
  const size = Math.max(1, Math.min(Number(limit) || 1, items.length || 1));
  let next = 0;
  let done = 0;

  async function lane() {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
      done++;
      if (onDone) {
        onDone(done);
      }
    }
  }

  const lanes = [];
  for (let i = 0; i < size; i++) {
    lanes.push(lane());
  }
  await Promise.all(lanes);
  return results;
}

module.exports = { mapWithConcurrency };
