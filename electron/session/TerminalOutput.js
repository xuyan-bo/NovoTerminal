const TAIL_LIMIT = 512 * 1024;
const SEND_LIMIT = 32 * 1024;
const SEND_DELAY_MS = 8;
const ACK_INTERVAL = 64 * 1024;
const HIGH_WATER = 512 * 1024;
const LOW_WATER = 128 * 1024;

class TerminalOutput {
  constructor(send, setPaused = () => {}) {
    this.send = send;
    this.setPaused = setPaused;
    this.sent = 0;
    this.acked = 0;
    this.ackRequested = 0;
    this.paused = false;
    this.chunks = [];
    this.head = 0;
    this.chars = 0;
    this.pending = '';
    this.timer = null;
  }

  push(text) {
    let history = text;
    if (history.length > TAIL_LIMIT) {
      history = history.slice(-TAIL_LIMIT);
      const first = history.charCodeAt(0);
      if (first >= 0xdc00 && first <= 0xdfff) history = history.slice(1);
      // 复制尾部，避免字符串切片继续持有整块超大输出。
      history = structuredClone(history);
    }
    this.chunks.push(history);
    this.chars += history.length;
    while (this.chars > TAIL_LIMIT && this.head < this.chunks.length - 1) {
      this.chars -= this.chunks[this.head].length;
      this.chunks[this.head++] = undefined;
    }
    // 摊销头部淘汰的成本，同时及时释放已淘汰分片的引用。
    if (this.head >= 1024 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }

    this.pending += text;
    if (this.pending.length >= SEND_LIMIT) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), SEND_DELAY_MS);
  }

  replay() {
    const batches = [];
    let text = '';
    for (let i = this.head; i < this.chunks.length; i++) {
      text += this.chunks[i];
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
    clearTimeout(this.timer);
    this.timer = null;
    this.pending = '';
  }
}

module.exports = TerminalOutput;
