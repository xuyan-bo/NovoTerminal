const net = require('net');
const http = require('http');
const { performance } = require('node:perf_hooks');
const { WebSocketServer, createWebSocketStream } = require('ws');

// 主机黑洞（防火墙 DROP）时 TCP 连接不会失败也不会成，页签会永远停在「连接中」
const VNC_CONNECT_TIMEOUT_MS = 15000;
const VNC_HANDSHAKE_TIMEOUT_MS = 15000;

/**
 * Lightweight WebSocket-to-TCP proxy for VNC (RFB) sessions.
 *
 * noVNC (renderer) speaks RFB over WebSocket.
 * Standard VNC servers (x11vnc, TigerVNC …) speak RFB over raw TCP.
 * This proxy bridges the two: it listens on a local WebSocket port
 * and forwards every frame to a TCP socket connected to the remote VNC server.
 */
class VncProxy {
  constructor({ host, port, onState, onEnd }) {
    this.host = host;
    this.port = Number(port) || 5900;
    this.onState = onState || (() => {});
    this.onEnd = onEnd || (() => {});

    this._server = null;
    this._httpServer = null;
    this._wsPort = 0;
    this._tcpSock = null;
    this._wsClient = null;
    this._relay = null;
    this._handshakeTimer = null;
    this._closed = false;
  }

  /** Start the WebSocket server and return the local ws:// URL */
  start() {
    return new Promise((resolve, reject) => {
      this._httpServer = http.createServer();
      this._server = new WebSocketServer({ server: this._httpServer });

      this._server.on('connection', (ws) => this._onWsConnection(ws));
      this._server.on('error', (err) => this._fail(err));

      this._httpServer.once('error', (err) => {
        reject(err);
      });

      this._httpServer.listen(0, '127.0.0.1', () => {
        this._httpServer.removeAllListeners('error');
        // A later listener failure has no pending promise to reject, so it must end the session.
        this._httpServer.on('error', (err) => this._fail(err));
        const addr = this._httpServer.address();
        this._wsPort = addr.port;
        resolve({ wsUrl: `ws://127.0.0.1:${this._wsPort}`, port: this._wsPort });
      });
    });
  }

  _onWsConnection(ws) {
    if (this._wsClient) {
      ws.close(1008, 'only one VNC client allowed');
      return;
    }
    this._wsClient = ws;
    this.onState('connecting');

    const startedAt = performance.now();
    const tcp = net.createConnection({ host: this.host, port: this.port }, () => {
      if (this._closed) return;
      tcp.setTimeout(0);
      this._handshakeTimer = setTimeout(() => {
        this.onState('error', { message: 'VNC handshake timed out', code: 'VNC_HANDSHAKE_TIMEOUT' });
        cleanup('rfb-timeout');
      }, VNC_HANDSHAKE_TIMEOUT_MS);
      this.onState('ready', { transportMs: Math.round(performance.now() - startedAt) });
    });
    // 立刻登记引用：TCP 还没连上时 stop() 也要能销毁它，否则该远端连接会永久泄漏
    this._tcpSock = tcp;

    tcp.setNoDelay(true);
    ws._socket.setNoDelay(true);

    const relay = createWebSocketStream(ws);
    this._relay = relay;
    const cleanup = (origin) => {
      if (this._closed) return;
      this.stop();
      this.onEnd(origin);
    };

    tcp.setTimeout(VNC_CONNECT_TIMEOUT_MS);
    tcp.once('timeout', () => {
      this.onState('error', { message: 'VNC connect timed out', code: 'VNC_TIMEOUT' });
      cleanup('tcp-timeout');
    });

    tcp.on('error', (err) => {
      if (this._closed) return;
      this.onState('error', { message: err.message || 'TCP error', code: err.code });
      cleanup('tcp-error');
    });

    tcp.on('close', () => cleanup('tcp-close'));

    ws.on('error', () => cleanup('ws-error'));
    ws.on('close', () => cleanup('ws-close'));
    relay.on('error', () => cleanup('ws-error'));
    relay.pipe(tcp, { end: false });
    tcp.pipe(relay, { end: false });
  }

  _fail(err) {
    if (this._closed) return;
    this._closed = true;
    this.onState('error', { message: err.message || String(err) });
    this.stop();
    this.onEnd('proxy-error');
  }

  completeHandshake() {
    clearTimeout(this._handshakeTimer);
    this._handshakeTimer = null;
  }

  stop() {
    if (this._closed && !this._server) return;
    this._closed = true;
    this.completeHandshake();
    const relay = this._relay;
    this._relay = null;
    if (relay) {
      relay.unpipe();
      this._tcpSock?.unpipe(relay);
      relay.destroy();
    }
    try {
      if (this._wsClient) this._wsClient.close();
    } catch (_) {}
    try {
      if (this._tcpSock) this._tcpSock.destroy();
    } catch (_) {}
    try {
      this._server && this._server.close();
    } catch (_) {}
    try {
      this._httpServer && this._httpServer.close();
    } catch (_) {}
    this._wsClient = null;
    this._tcpSock = null;
    this._server = null;
    this._httpServer = null;
  }

  get wsPort() {
    return this._wsPort;
  }
}

module.exports = { VncProxy };
