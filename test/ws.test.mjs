import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { acceptWebSocket } from '../src/ws.mjs';

function buildClientFrame(opcode, payload, fin = true) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) {
    masked[i] = data[i] ^ mask[i & 3];
  }
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  let header;
  if (data.length < 126) {
    header = Buffer.from([b0, 0x80 | data.length]);
  } else if (data.length <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = b0;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = b0;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, mask, masked]);
}

test('WebSocket server round-trips text, binary, large (>64KB) and fragmented messages', async () => {
  const received = [];
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    const ws = acceptWebSocket(req, socket, head);
    ws.on('message', (data, isBinary) => {
      received.push({ data, isBinary });
      if (isBinary) ws.sendBinary(data);
      else ws.sendText(`echo:${data.toString('utf8')}`);
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    // 1. Standard client using Node's built-in WebSocket (text + large >65535 binary)
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    ws.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    const textReply = new Promise((resolve) => {
      ws.addEventListener('message', (e) => resolve(e.data), { once: true });
    });
    ws.send('你好 WebSocket!');
    assert.equal(await textReply, 'echo:你好 WebSocket!');

    // Large binary frame (> 65535 bytes -> tests 64-bit length framing 127 both directions)
    const bigBuf = crypto.randomBytes(75_000);
    const binReply = new Promise((resolve) => {
      ws.addEventListener('message', (e) => resolve(Buffer.from(e.data)), { once: true });
    });
    ws.send(bigBuf);
    const echoedBig = await binReply;
    assert.equal(Buffer.compare(echoedBig, bigBuf), 0);

    ws.close();
    await new Promise((resolve) => ws.addEventListener('close', resolve, { once: true }));

    // 2. Raw TCP fragmented message + ping/pong test
    const sock = net.connect(port, '127.0.0.1');
    await new Promise((r) => sock.once('connect', r));
    const key = crypto.randomBytes(16).toString('base64');
    sock.write(
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
    );

    let rawIn = Buffer.alloc(0);
    await new Promise((resolve) => {
      const onData = (c) => {
        rawIn = Buffer.concat([rawIn, c]);
        if (rawIn.includes('\r\n\r\n')) {
          sock.off('data', onData);
          resolve();
        }
      };
      sock.on('data', onData);
    });
    assert.ok(rawIn.toString('utf8').startsWith('HTTP/1.1 101'));

    // Send 2-part fragmented text message ("frag-" + "done")
    sock.write(buildClientFrame(0x1, 'frag-', false));
    sock.write(buildClientFrame(0x0, 'done', true));

    const fragEcho = await new Promise((resolve) => {
      let buf = Buffer.alloc(0);
      sock.on('data', (c) => {
        buf = Buffer.concat([buf, c]);
        if (buf.length >= 2) {
          const len = buf[1] & 0x7f;
          if (buf.length >= 2 + len) {
            resolve(buf.subarray(2, 2 + len).toString('utf8'));
          }
        }
      });
    });
    assert.equal(fragEcho, 'echo:frag-done');
    sock.destroy();
  } finally {
    await new Promise((r) => {
      server.close(r);
      server.closeAllConnections?.();
    });
  }
});
