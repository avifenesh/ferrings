'use strict';

// One request in flight on one socket. Idle peers isolate the cost of work
// proportional to the number of open connections on each completion.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const net = require('node:net');
const { performance } = require('node:perf_hooks');
const { UringTcpServer } = process.env.BINDING ? require(process.env.BINDING) : require('../');

async function main() {
  const idle = Number(process.env.IDLE ?? 2048);
  const requests = Number(process.env.REQUESTS ?? 20000);
  assert.ok(Number.isSafeInteger(idle) && idle >= 0);
  assert.ok(Number.isSafeInteger(requests) && requests > 0);
  const server = new UringTcpServer();
  const sockets = [];
  const ready = Promise.withResolvers();
  let connected = 0;
  const { port } = server.startBatch((events) => {
    for (const event of events) {
      if (event.eventType === 'connect' && ++connected === idle + 1) ready.resolve();
      if (event.eventType === 'data') assert.ok(server.send(event.connectionId, event.data));
    }
  });
  const timer = setTimeout(() => { throw new Error('persistent benchmark stalled'); }, 60000);
  try {
    while (sockets.length <= idle) {
      const socket = net.connect(port, '127.0.0.1');
      sockets.push(socket);
      if (sockets.length % 64 === 0) await once(socket, 'connect');
    }
    await ready.promise;
    const active = sockets[0];
    const ping = Buffer.from('P');
    async function measure(count) {
      const start = performance.now();
      await new Promise((resolve, reject) => {
        function receive(data) {
          assert.ok(data.equals(ping));
          if (--count > 0) return active.write(ping);
          active.off('data', receive);
          active.off('error', reject);
          resolve();
        }
        active.on('error', reject);
        active.on('data', receive);
        active.write(ping);
      });
      return performance.now() - start;
    }
    await measure(2000);
    const ms = await measure(requests);
    const stats = server.info();
    assert.equal(stats.activeConnections, idle + 1);
    assert.equal(stats.eventQueueDrops + stats.sendQueueDrops + stats.commandQueueDrops, 0);
    console.log(JSON.stringify({ idle, requests, ms, requestsPerSecond: Math.round(requests * 1000 / ms) }));
  } finally {
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    server.stop();
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
