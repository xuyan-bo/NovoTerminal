const TAIL_LIMIT = 512 * 1024;
const SEND_LIMIT = 32 * 1024;
const ACK_INTERVAL = 64 * 1024;
const HIGH_WATER = 512 * 1024;
const LOW_WATER = 128 * 1024;

function sliceFrom(text, offset) {
  const first = text.charCodeAt(offset);
  return text.slice(offset + (first >= 0xdc00 && first <= 0xdfff ? 1 : 0));
}

class TerminalOutput {
  constructor(send, setPaused = () => {}) {
    this.send = send;
    this.setPaused = setPaused;
    this.sent = 0;
    this.acked = 0;
    this.ackRequested = 0;
    this.paused = false;
    this.chunks = [];
    this.chars = 0;
    this.pending = '';
    this.flushTask = null;
    this.flushOnPush = false;
  }

  prioritizeNext() {
    this.flushOnPush = true;
  }

  push(text) {
    this.pending += text;
    if (this.flushOnPush || this.pending.length >= SEND_LIMIT) this.flush();
    else if (!this.flushTask) this.flushTask = setImmediate(() => this.flush());
  }

  remember(text) {
    if (text.length >= TAIL_LIMIT) {
      const tail = structuredClone(sliceFrom(text, text.length - TAIL_LIMIT));
      this.chunks = [tail];
      this.chars = tail.length;
      return;
    }
    const index = this.chunks.length - 1;
    const last = this.chunks[index];
    if (last && last.length < SEND_LIMIT) {
      const block = last + text;
      this.chunks[index] = block.length >= SEND_LIMIT ? structuredClone(block) : block;
    } else {
      this.chunks.push(text.length >= SEND_LIMIT ? structuredClone(text) : text);
    }
    this.chars += text.length;
    while (this.chars > TAIL_LIMIT) {
      const first = this.chunks[0];
      const excess = this.chars - TAIL_LIMIT;
      this.chars -= first.length;
      if (excess >= first.length) this.chunks.shift();
      else {
        this.chunks[0] = sliceFrom(first, excess);
        this.chars += this.chunks[0].length;
      }
    }
  }

  replay() {
    const batches = [];
    let text = '';
    let skip = Math.max(0, this.chars + this.pending.length - TAIL_LIMIT);
    for (const chunk of [...this.chunks, this.pending]) {
      if (skip >= chunk.length) {
        skip -= chunk.length;
        continue;
      }
      text += skip ? sliceFrom(chunk, skip) : chunk;
      skip = 0;
      if (text.length >= SEND_LIMIT) {
        batches.push(text);
        text = '';
      }
    }
    if (text) batches.push(text);
    return batches;
  }

  flush() {
    const text = this.pending;
    this.clearPending();
    if (!text) return;
    this.remember(text);
    this.sent += text.length;
    if (this.sent - this.ackRequested >= ACK_INTERVAL) {
      this.ackRequested = this.sent;
      this.send({ text, ack: this.ackRequested });
    } else {
      this.send(text);
    }
    if (!this.paused && this.sent - this.acked >= HIGH_WATER) {
      this.paused = true;
      this.setPaused(true);
    }
  }

  acknowledge(offset) {
    if (!Number.isSafeInteger(offset) || offset <= this.acked || offset > this.ackRequested) return;
    this.acked = offset;
    if (this.paused && this.sent - this.acked <= LOW_WATER) {
      this.paused = false;
      this.setPaused(false);
    }
  }

  releaseOwner() {
    this.acked = this.sent;
    this.ackRequested = this.sent;
    if (this.paused) {
      this.paused = false;
      this.setPaused(false);
    }
  }

  clearPending() {
    clearImmediate(this.flushTask);
    this.flushTask = null;
    this.pending = '';
    this.flushOnPush = false;
  }
}

module.exports = TerminalOutput;
