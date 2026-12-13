'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');
const { UringTcpServer } = require('../');

function halfCloseRoundTrip(port, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.end(Buffer.from(payload));
    });

    let body = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      body = Buffer.concat([body, chunk]);
    });
    socket.on('end', () => resolve(body.toString('utf8')));
    socket.on('error', reject);
    socket.setTimeout(1500, () => {
      socket.destroy(new Error(`timed out waiting for half-close response after ${body.length} bytes`));
    });
  });
}

async function withServer(options, start) {
  const server = new UringTcpServer({
    host: '127.0.0.1',
    port: 0,
    bufferCount: 256,
    bufferSize: 2048,
    ...options
  });
  const info = start(server);
  try {
    const body = await halfCloseRoundTrip(info.port, 'ping');
    assert.equal(server.info().halfCloseTimeouts, body === '' ? 1 : 0);
    return body;
  } finally {
    server.stop();
  }
}

(async () => {
  assert.throws(() => new UringTcpServer({ halfCloseTimeoutMs: -1 }), /halfCloseTimeoutMs/);
  const single = await withServer({}, (server) =>
    server.start((event) => {
      if (event.eventType === 'data') {
        assert.equal(event.data.toString('utf8'), 'ping');
        assert.equal(server.sendAndClose(event.connectionId, Buffer.from('pong')), true);
      }
    })
  );
  assert.equal(single, 'pong');

  const batch = await withServer({}, (server) =>
    server.startBatch((events) => {
      const sends = [];
      for (const event of events) {
        if (event.eventType === 'data') {
          assert.equal(event.data.toString('utf8'), 'ping');
          sends.push({ connectionId: event.connectionId, data: Buffer.from('batch-') });
          sends.push({ connectionId: event.connectionId, data: Buffer.from('pong') });
        }
      }
      if (sends.length > 0) {
        assert.equal(server.sendBatchAndClose(sends), true);
      }
    })
  );
  assert.equal(batch, 'batch-pong');

  const zeroCopy = await withServer(
    {
      useZeroCopySend: true,
      sendBufferCount: 1,
      sendBufferSize: 64
    },
    (server) =>
      server.start((event) => {
        if (event.eventType === 'data') {
          assert.equal(event.data.toString('utf8'), 'ping');
          assert.equal(server.sendAndClose(event.connectionId, Buffer.from('zc-pong')), true);
        }
      })
  );
  assert.equal(zeroCopy, 'zc-pong');

  // Other clients must not consume this client's time to answer a FIN.
  const delayed = await withServer({ halfCloseTimeoutMs: 1000 }, (server) =>
    server.start(({ eventType, connectionId }) => {
      if (eventType !== 'data') return;
      let remaining = 20;
      const timer = setInterval(() => {
        // Each command wakes the worker without replying to the pending request.
        server.send(0, Buffer.from('wake'));
        if (--remaining === 0) {
          clearInterval(timer);
          server.sendAndClose(connectionId, Buffer.from('delayed'));
        }
      }, 3);
    })
  );
  assert.equal(delayed, 'delayed');

  // A non-final write is only part of the reply. The first send can
  // complete while JS is still preparing the rest of the body.
  const multipart = await withServer({ halfCloseTimeoutMs: 1000 }, (server) =>
    server.start(({ eventType, connectionId }) => {
      if (eventType !== 'data') return;
      setTimeout(() => {
        server.sendv(connectionId, [Buffer.from('head:')]);
        setTimeout(() => server.sendAndClose(connectionId, Buffer.from('body')), 30);
      }, 20);
    })
  );
  assert.equal(multipart, 'head:body');

  // FIN may also arrive after the header has already reached the peer.
  const lateFin = new UringTcpServer({ halfCloseTimeoutMs: 1000 });
  const info = lateFin.start(({ eventType, connectionId }) => {
    if (eventType !== 'data') return;
    lateFin.send(connectionId, Buffer.from('head:'));
    setTimeout(() => lateFin.sendv(connectionId, [Buffer.from('body')], true), 75);
  });
  const peer = net.connect(info.port, '127.0.0.1', () => peer.write('ping'));
  peer.setTimeout(2000, () => peer.destroy(new Error('late FIN timeout')));
  try {
    const chunks = [];
    for await (const data of peer) {
      if (chunks.length === 0) peer.end();
      chunks.push(data);
    }
    assert.equal(Buffer.concat(chunks).toString(), 'head:body');
    assert.equal(lateFin.info().halfCloseTimeouts, 0);
  } finally {
    peer.destroy();
    lateFin.stop();
  }

  const expired = await withServer({ halfCloseTimeoutMs: 30 }, (server) => {
    const info = server.start(() => {});
    assert.equal(info.halfCloseTimeoutMs, 30);
    return info;
  });
  assert.equal(expired, '');
  // The peer sends another request and FIN while the first reply is
  // blocked. An explicit close must cancel the second request's timer.
  const server = new UringTcpServer({ halfCloseTimeoutMs: 1000, socketSendBufferSize: 4096 });
  const payload = Buffer.alloc(1024 * 1024);
  const { port } = server.start(({ eventType, connectionId, data }) => {
    if (eventType !== 'data') return;
    if (data.toString() === 'a') {
      server.send(connectionId, payload);
    } else {
      setTimeout(() => {
        server.closeConnection(connectionId);
        socket.resume();
      }, 30);
    }
  });
  const socket = net.connect(port, '127.0.0.1', () => socket.write('a'));
  let bytes = 0;
  socket.once('data', () => {
    socket.pause();
    socket.end('b');
  });
  socket.on('data', (data) => { bytes += data.length; });
  socket.setTimeout(3000, () => socket.destroy(new Error('blocked send did not close')));
  try {
    await require('node:events').once(socket, 'end');
    assert.equal(bytes, payload.length);
    assert.equal(server.info().halfCloseTimeouts, 0);
  } finally {
    socket.destroy();
    server.stop();
  }
  console.log('tcp half-close ok');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
