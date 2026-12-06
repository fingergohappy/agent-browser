import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD = 16 * 1024 * 1024; // 16 MiB

export function computeAcceptKey(secWebSocketKey) {
  return crypto
    .createHash('sha1')
    .update(String(secWebSocketKey).trim() + WS_GUID, 'utf8')
    .digest('base64');
}

export function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return len === 0 ? header : Buffer.concat([header, data]);
}

export class WebSocketConnection extends EventEmitter {
  constructor(socket, { maxPayloadBytes = DEFAULT_MAX_PAYLOAD } = {}) {
    super();
    this.socket = socket;
    this.maxPayloadBytes = maxPayloadBytes;
    this.readyState = 1; // OPEN
    this.lastPongAt = Date.now();
    this._buffer = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragBytes = 0;
    this._closed = false;

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('end', () => {
      try {
        socket.end();
      } catch {
        // ignore
      }
      this._finalizeClose(1006, 'peer ended');
    });
    socket.on('close', () => this._finalizeClose(1006, ''));
    socket.on('error', (err) => {
      this.emit('error', err);
      this._finalizeClose(1006, err?.message || '');
    });
  }

  get bufferedAmount() {
    return this.socket.writableLength || 0;
  }

  feedHead(head) {
    if (head && head.length > 0) {
      this._onData(head);
    }
  }

  sendText(text) {
    if (this.readyState !== 1) return false;
    const payload = Buffer.from(String(text), 'utf8');
    return this.socket.write(encodeFrame(0x1, payload));
  }

  sendBinary(buf) {
    if (this.readyState !== 1) return false;
    return this.socket.write(encodeFrame(0x2, buf));
  }

  ping(payload = Buffer.alloc(0)) {
    if (this.readyState !== 1) return false;
    return this.socket.write(encodeFrame(0x9, payload));
  }

  pong(payload = Buffer.alloc(0)) {
    if (this.readyState !== 1) return false;
    return this.socket.write(encodeFrame(0xa, payload));
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return;
    this.readyState = 2; // CLOSING
    try {
      const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      this.socket.end(encodeFrame(0x8, body));
      const t = setTimeout(() => {
        try {
          this.socket.destroy();
        } catch {
          // ignore
        }
      }, 2000);
      t.unref?.();
    } catch {
      this.socket.destroy();
    }
    this._finalizeClose(code, reason);
  }

  terminate() {
    this.readyState = 3;
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
    this._finalizeClose(1006, 'terminated');
  }

  _finalizeClose(code, reason) {
    if (this._closed) return;
    this._closed = true;
    this.readyState = 3;
    this._buffer = Buffer.alloc(0);
    this._fragChunks = [];
    this.emit('close', code, reason);
  }

  _onData(chunk) {
    if (this._closed) return;
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);

    while (this._buffer.length >= 2 && !this._closed) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;

      if (rsv !== 0 || !masked) {
        this.close(1002, 'Protocol error');
        return;
      }

      let offset = 2;
      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.close(1009, 'Message too big');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.close(1009, 'Message too big');
        return;
      }

      const frameTotal = offset + 4 + payloadLen;
      if (this._buffer.length < frameTotal) return;

      const mask0 = this._buffer[offset];
      const mask1 = this._buffer[offset + 1];
      const mask2 = this._buffer[offset + 2];
      const mask3 = this._buffer[offset + 3];
      const dataStart = offset + 4;

      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        const m = (i & 3) === 0 ? mask0 : (i & 3) === 1 ? mask1 : (i & 3) === 2 ? mask2 : mask3;
        payload[i] = this._buffer[dataStart + i] ^ m;
      }

      this._buffer = this._buffer.subarray(frameTotal);

      // Control frames (cannot be fragmented, payload <= 125)
      if (opcode >= 0x8) {
        if (!fin || payloadLen > 125) {
          this.close(1002, 'Invalid control frame');
          return;
        }
        if (opcode === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
          const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
          this.close(code, reason);
          return;
        }
        if (opcode === 0x9) {
          this.pong(payload);
          continue;
        }
        if (opcode === 0xa) {
          this.lastPongAt = Date.now();
          this.emit('pong', payload);
          continue;
        }
        this.close(1002, 'Unknown control opcode');
        return;
      }

      // Data frames
      if (opcode === 0x0) {
        if (this._fragOpcode === null) {
          this.close(1002, 'Unexpected continuation frame');
          return;
        }
        this._fragBytes += payload.length;
        if (this._fragBytes > this.maxPayloadBytes) {
          this.close(1009, 'Fragmented message too big');
          return;
        }
        this._fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragChunks, this._fragBytes);
          const isBinary = this._fragOpcode === 0x2;
          this._fragOpcode = null;
          this._fragChunks = [];
          this._fragBytes = 0;
          this.emit('message', full, isBinary);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (this._fragOpcode !== null) {
          this.close(1002, 'Interleaved data frame');
          return;
        }
        if (fin) {
          this.emit('message', payload, opcode === 0x2);
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
          this._fragBytes = payload.length;
        }
      } else {
        this.close(1002, 'Unsupported opcode');
        return;
      }
    }
  }
}

export function acceptWebSocket(req, socket, head, opts = {}) {
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  const key = req.headers['sec-websocket-key'];
  if (upgrade !== 'websocket' || !key) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = computeAcceptKey(key);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const ws = new WebSocketConnection(socket, opts);
  ws.feedHead(head);
  return ws;
}
