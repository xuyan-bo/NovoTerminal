/** Chunk requests one SFTP channel may have outstanding; running transfers share this budget. */
const XFER_REQUEST_BUDGET = 64;
/** Deepest pipeline a single transfer may use, however much of the budget is free. */
const XFER_MAX_FLIGHT = 64;
/** Floor per active transfer so no file starves when many run at once. */
const XFER_MIN_FLIGHT = 4;
/** File-level cap implied by the budget: the smallest share still admits this many transfers. */
const XFER_ACTIVE_LIMIT = Math.floor(XFER_REQUEST_BUDGET / XFER_MIN_FLIGHT);
const XFER_PACKET_BYTES = 32 * 1024;
const XFER_INITIAL_REQUESTS = 4;

function isFinished(task) {
  return !task || task.status === 'done' || task.status === 'error' || task.status === 'canceled';
}

class TransferScheduler {
  constructor(tasks) {
    this.tasks = tasks;
  }

  takeSlot(c, task) {
    c.running.add(task.taskId);
    this.shareBudget(c);
  }

  freeSlot(c, task) {
    if (!c.running.delete(task.taskId)) return;
    c.flow?.waiting.delete(task.taskId);
    this.wakeTransferRequests(c);
    this.shareBudget(c);
  }

  /** Split the channel's request budget over the running transfers. */
  shareBudget(c) {
    const share = c.running.size
      ? Math.max(XFER_MIN_FLIGHT, Math.min(XFER_MAX_FLIGHT, Math.floor(XFER_REQUEST_BUDGET / c.running.size)))
      : XFER_MAX_FLIGHT;
    c.running.forEach((id) => {
      const task = this.tasks.get(id);
      if (task) task.flight = share;
    });
  }

  resumePump(task) {
    const resume = task._resume;
    task._resume = null;
    if (typeof resume === 'function') this.schedulePump(task, resume);
  }

  cancelPump(c, task) {
    task._resume = null;
    clearImmediate(task._pumpScheduled);
    task._pumpScheduled = null;
    c?.flow?.waiting.delete(task.taskId);
  }

  schedulePump(task, pump) {
    if (task._pumpScheduled) return;
    task._pumpScheduled = setImmediate(() => {
      task._pumpScheduled = null;
      if (this.tasks.has(task.taskId)) pump();
    });
  }

  takeTransferRequest(c, task, pump, bytes = XFER_PACKET_BYTES) {
    const flow = c.flow ||= { limit: XFER_INITIAL_REQUESTS, active: 0, activeBytes: 0, minRtt: Infinity, adjustedAt: 0, waiting: new Map() };
    const firstWaiting = flow.waiting.keys().next().value;
    if ((firstWaiting && firstWaiting !== task.taskId)
      || flow.active >= XFER_REQUEST_BUDGET || flow.activeBytes + bytes > flow.limit * XFER_PACKET_BYTES) {
      task._resume = pump;
      flow.waiting.set(task.taskId, { task, pump });
      return null;
    }
    flow.waiting.delete(task.taskId);
    if (task._resume === pump) task._resume = null;
    flow.active++;
    flow.activeBytes += bytes;
    let sentAt;
    let released = false;
    return {
      start: () => { sentAt = Date.now(); },
      finish: (success) => {
        if (released) return;
        released = true;
        const full = flow.activeBytes >= flow.limit * XFER_PACKET_BYTES || flow.waiting.size > 0;
        flow.active--;
        flow.activeBytes -= bytes;
        if (success && sentAt != null && !isFinished(task)) {
          const now = Date.now();
          const rtt = Math.max(1, now - sentAt);
          flow.minRtt = Math.min(flow.minRtt, rtt);
          // Delay feedback grows the pipeline on fast paths without filling a slow tunnel's queue.
          if (full && now - flow.adjustedAt >= Math.max(50, flow.minRtt)) {
            const queued = flow.limit * (1 - flow.minRtt / rtt);
            if (queued > 1.5) flow.limit = Math.max(1, flow.limit - 1);
            else if (queued < 0.5) flow.limit = Math.min(XFER_REQUEST_BUDGET, flow.limit + 1);
            flow.adjustedAt = now;
          }
        }
        this.wakeTransferRequests(c);
      },
    };
  }

  wakeTransferRequests(c) {
    for (const { task, pump } of c.flow?.waiting.values() || []) this.schedulePump(task, pump);
  }
}

module.exports = { TransferScheduler, isFinished, XFER_ACTIVE_LIMIT, XFER_MIN_FLIGHT, XFER_PACKET_BYTES, XFER_INITIAL_REQUESTS };
