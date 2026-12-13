# ferrings

[![CI](https://github.com/avifenesh/ferrings/actions/workflows/ci.yml/badge.svg)](https://github.com/avifenesh/ferrings/actions/workflows/ci.yml)
[![Release](https://github.com/avifenesh/ferrings/actions/workflows/release.yml/badge.svg)](https://github.com/avifenesh/ferrings/actions/workflows/release.yml)
[![npm](https://img.shields.io/npm/v/@avifen/ferrings)](https://www.npmjs.com/package/@avifen/ferrings)
![Node.js 22/24/26](https://img.shields.io/badge/node-22%20%7C%2024%20%7C%2026-339933)
![License](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue)

`ferrings` is a ready-to-use Linux `io_uring` TCP transport for Node.js services: a typed CommonJS/ESM npm package with Rust/NAPI native binaries for Linux `x64`/`arm64`, a Node-style TCP facade, optional TLS over Node's `TLSSocket`, fixed-response HTTP, and lower-level raw/batched TCP APIs.

Use it when a Linux Node service is spending real time in the socket path. Accept, receive, send, shutdown, buffer ownership, and event batching run on a native `io_uring` worker while application code can stay in ordinary JavaScript callbacks.

The broadly deployable path is multishot accept/recv plus provided buffer rings. ZCRX is implemented as a gated receive fast path for capable hosts; it is not required for the benchmarked wins below. Treat ZCRX hardware receive as untested for production until your target host passes the `ZCRX Hardware Certification` workflow or the equivalent `doctor --require-zcrx` plus routed traffic-smoke commands.

**Using ferrings 0.2.50 from npm?** The [quick start](#quick-start) works with that release.
The [multi-part writes](#multi-part-writes), half-close timer and TLS client
certificate fixes landed after 0.2.50. [Build from source](#build-from-source)
to use them. See the [changelog](CHANGELOG.md#unreleased) for upgrade notes.

## Benchmarks

### Released transport

`@avifen/ferrings@0.2.50` ships the transport measured below as release 0.2.49. On Node `v26.4.0` it reached **2.51x** Node `http` throughput, **2.34x** Node `net` throughput on the native TCP path, **2.00x** throughput through the Node-style TCP facade, **2.02x** with facade batch sends, and **37-57% fewer server syscalls per completed connection** on the same host.

The release benchmark used multishot accept and receive with provided buffer rings. ZCRX was disabled.

Measured on 2026-06-29 with release 0.2.49 and carried over with `@avifen/ferrings@0.2.50`, which changes dependencies and the npm scope with no transport behavior change. Setup: Node `v26.4.0`, npm `11.17.0`, Rust `1.96.0`, Linux `7.0.0-27-generic`, Intel Core Ultra 9 275HX, loopback traffic, 5,000 completed requests per case, `strace -f -c`, and an 8 MiB locked-memory limit. Absolute numbers are machine-specific; rerun this on the machine class you plan to deploy.

| Workload | Baseline | ferrings path | Baseline req/s | ferrings req/s | Result |
| --- | --- | --- | ---: | ---: | --- |
| Fixed-response HTTP | Node `http` | `UringHttpServer` | 6,886 | 17,302 | **2.51x throughput**, **66% lower p50**, **42% lower p99**, **57% fewer syscalls/conn** |
| TCP echo | Node `net` | native echo worker | 8,869 | 20,794 | **2.34x throughput**, **61% lower p50**, **61% lower p95**, **54% fewer syscalls/conn** |
| TCP echo | Node `net` | Node-style TCP facade | 8,869 | 17,725 | **2.00x throughput**, **53% lower p50**, **51% lower p95**, **38% fewer syscalls/conn** |
| TCP echo | Node `net` | facade batch send | 8,869 | 17,948 | **2.02x throughput**, **56% lower p50**, **38% lower p95**, **37% fewer syscalls/conn** |

Detailed latency and syscall data from the same run:

| Case | req/s | p50 ms | p95 ms | p99 ms | server syscalls/conn | Transport path |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Node `http` | 6,886 | 8.054 | 16.280 | 29.053 | 9.665 | libuv/epoll |
| ferrings HTTP | 17,302 | 2.770 | 7.954 | 16.731 | 4.169 | `io_uring` accept/recv + provided buffers |
| Node `net` TCP echo | 8,869 | 6.770 | 10.251 | 13.386 | 9.474 | libuv/epoll |
| ferrings native TCP echo | 20,794 | 2.647 | 3.988 | 25.923 | 4.355 | native echo worker + provided buffers |
| ferrings TCP facade | 17,725 | 3.178 | 5.069 | 20.459 | 5.915 | Node-style JS facade + batched native events |
| ferrings TCP facade batch send | 17,948 | 2.981 | 6.339 | 14.866 | 6.000 | JS facade + batched native events/sends |

The ferrings server info for this run reported `multishotAccept: true`, `multishotRecv: true`, `providedBufferRing: true`, and `zeroCopyReceive: false`.

To repeat this workload, build the release you want to measure first.
The table above used the 0.2.49 binding.

```bash
REQUESTS=5000 CONCURRENCY=64 QUEUE_DEPTH=64 BUFFER_COUNT=512 BUFFER_SIZE=2048 \
CASES=node-http,ferrings-http,node-tcp,ferrings-native-tcp,ferrings-tcp-facade,ferrings-tcp-facade-batch \
REPORT_PATH=artifacts/benchmark-readme-node26-2026-06-29-0.2.49-5000.json \
npm run bench:syscalls
```

Watch throughput, server syscalls per completed connection, and tail latency together. In this one-host loopback run ferrings improved TCP p50/p95 across the listed TCP paths; TCP p99 was higher across the TCP echo cases while HTTP p99 was lower. Payload size, kernel, NIC path, CPU governor, queue settings, and JavaScript callback work can change that balance.

### Persistent TCP connections

With 8,192 idle sockets and one active client, median throughput rose
**9.7%**. The worker previously scanned every connection on each pass to
find half-closed sockets. It now checks only pending reply deadlines.

| Idle connections | [`c99f793`](https://github.com/avifenesh/ferrings/commit/c99f793) replies/s | [`4a832ea`](https://github.com/avifenesh/ferrings/commit/4a832ea) replies/s | Change |
| ---: | ---: | ---: | ---: |
| 0 | 64,975 | 65,767 | +1.2% |
| 8,192 | 59,512 | 65,281 | +9.7% |

The table shows medians of five runs per source build on 2026-12-13.
One client sent one byte at a time over loopback and checked every reply
before sending again. Each run included 2,000 warmups and 100,000 measured
replies. The comparison covers all changes between the commits. With 8,192 idle peers,
the five runs ranged from 57,201 to 60,126 replies/s before the changes
and 64,341 to 92,017 after. With no idle peers, the difference was within
run-to-run variation.

The host used an Intel Core Ultra 9 275HX, Linux `7.0.0-48-generic`, Node
`26.12.0`, npm `11.20.0` and Rust `1.97.1`, with the process pinned to CPUs
4 and 5. [Repeat the test on your host](docs/production.md#persistent-connections).

## Where It Fits

- Use ferrings for Linux Node services where TCP syscall count, socket-path overhead, or connection churn shows up in profiles.
- Use the Node-style TCP facade when you want familiar `connection` and `data` callbacks over a native `io_uring` transport.
- Use `createTlsServer` when clients should connect over TLS while the underlying accepted socket still uses the ferrings TCP transport.
- Use raw or batched TCP events when the hot path can work with connection IDs and fewer JavaScript objects.
- Use `UringHttpServer` for fixed health, readiness, or simple edge responses where an HTTP framework would be unnecessary weight.
- Keep ZCRX as an optional receive fast path on hosts where the kernel, NIC, queue setup, permissions, and traffic route support it.

## Installation

```bash
npm install @avifen/ferrings
```

The npm package is `@avifen/ferrings` from 0.2.50, with native packages under `@avifen/ferrings-linux-*`. The unscoped `ferrings` packages stay at 0.2.49. The `ferrings` command name is unchanged.

Use `const { createTcpServer } = require('@avifen/ferrings')` in CommonJS
or `import { createTcpServer } from '@avifen/ferrings'` in ESM.

## Quick Start

Save this fixed-length echo example as `quickstart.cjs`. The server waits
for all five request bytes, even when TCP splits them across reads.

```js
'use strict';

const net = require('node:net');
const { createTcpServer } = require('@avifen/ferrings');

const request = Buffer.from('hello');
const server = createTcpServer((connection) => {
  const parts = [Buffer.from('echo:')];
  let received = 0;
  connection.on('data', (data) => {
    received += data.length;
    if (received > request.length) return connection.destroy();
    parts.push(data);
    if (received === request.length) connection.end(Buffer.concat(parts));
  });
});

server.listen(0, '127.0.0.1', ({ host, port }) => {
  const client = net.createConnection({ host, port }, () => client.write(request));
  let reply = '';
  client.setEncoding('utf8');
  client.on('data', (chunk) => { reply += chunk; });
  client.on('end', () => console.log(reply));
  client.on('close', () => server.close());
});
```

Run it:

```bash
node quickstart.cjs
```

It prints `echo:hello`. Your application stays in ordinary JavaScript callbacks while ferrings handles accept, receive, send, shutdown, and buffer management on the native worker.

### Build from source

From a Linux checkout with Node.js 26, npm and stable Rust installed, run

```bash
npm ci --omit=optional
npm run build
node -e "const f = require('.'); console.log(typeof new f.UringTcpServer().sendv)"
```

The last command prints `function`. In scripts saved in the checkout root,
use `require('.')` to load the local build. An installed app normally needs
its matching optional native package. The build above compiles it locally.

## Supported Targets

Supported runtime targets:

- Linux
- Node.js 22, 24, or 26
- `x64` or `arm64`
- glibc or musl

CI tests Node 22, 24, and 26 on Linux. Per the [Node.js release schedule](https://nodejs.org/en/about/previous-releases), Node 26, 24, and 22 are LTS, and Node 20 is EOL. Node 20, 23, and 25 are EOL and not supported.

For local development, the repository pins Node 26 through `.nvmrc` and `.node-version`.

The root package installs the matching optional native package for the current Linux target:

- `@avifen/ferrings-linux-x64-gnu`
- `@avifen/ferrings-linux-x64-musl`
- `@avifen/ferrings-linux-arm64-gnu`
- `@avifen/ferrings-linux-arm64-musl`

The root package ships JavaScript, TypeScript declarations, docs, examples, and benchmarks. Native binaries live in the platform packages above, so the loader path is the same on every supported target.

If the native binding cannot be loaded, ferrings throws `FerringsNativeLoadError` with code `FERRINGS_NATIVE_LOAD_FAILED`, the detected platform target, supported native package names, the original loader error, and a structured `loadErrors` list with the generated NAPI loader attempts.

The CLI keeps version/help diagnostics available without a native binding. When optional native dependencies are missing, `ferrings doctor --json` reports `verdict: "native-load-blocked"` with a `nativeLoadError` object and loader-attempt details instead of failing before it can explain the install problem.

## What Runs

The default ferrings path is the broadly useful production path:

- a normal Linux listening socket
- `io_uring` accept, recv, and send on a native worker
- multishot accept and multishot recv to reduce resubmission overhead
- provided receive buffers for explicit receive-buffer ownership
- bounded NAPI callbacks from native events into JavaScript
- bounded JavaScript-to-native command queues for writes and shutdown

ZCRX is not required to use ferrings. It is an implemented receive path for capable hardware, and ferrings exposes probes, server counters, and smoke tests so you can gate it per host.

## API Choices

### Node-Style TCP

```js
const { createTcpServer } = require('@avifen/ferrings');

const server = createTcpServer((connection) => {
  connection.once('data', (data) => connection.end(data));
});

server.listen(0, '127.0.0.1', (info) => {
  console.log(info);
});
```

Use this for the most familiar server shape. The facade exposes `connection`, `data`, `close`, `write()`, `end()`, `destroy()`, `address()`, and `getConnections()`.

### Multi-part writes

On a [source build](#build-from-source), send a header and body on one
connection with `writev(parts)`. Use `endv(parts)` for the final write.
This example sends a complete greeting as soon as a client connects.

```js
const { createTcpServer } = require('.');

const server = createTcpServer((connection) => {
  const payload = Buffer.from('hello');
  if (!connection.endv(['length=', String(payload.length), '\n', payload])) {
    console.warn('Greeting rejected', connection.id);
  }
});

server.listen(0, '127.0.0.1', ({ port }) => console.log(port));
```

| Method | Input | On acceptance |
| --- | --- | --- |
| `connection.writev(parts)` | Strings, Buffers or Uint8Array views | Queues one payload and keeps the write side open. |
| `connection.endv(parts)` | Same as `writev` | Queues the final payload and requests a close after sending. |
| `server.sendv(id, buffers, closeAfterSend)` | An array of Buffers on a raw `UringTcpServer` | Uses one payload for that ID. The last argument defaults to `false`. |

The binding copies the parts into one buffer before returning. A write
with at least one byte takes one command and at most one slot in the
per-connection send backlog. `writev([])` does nothing. `endv([])` requests
a close. Use `sendBatch()` to target several connections in one call.

A `true` result on a nonempty write means the command entered the worker
queue. The worker can still drop the payload if the connection's send
backlog fills. [Monitor both queues](docs/production.md#runtime-counters).
TCP can split or combine writes across `data` events. Frame messages in
your application protocol.

### TLS TCP

```js
const fs = require('node:fs');
const { createTlsServer } = require('@avifen/ferrings');

const server = createTlsServer(
  {
    key: fs.readFileSync('server-key.pem'),
    cert: fs.readFileSync('server-cert.pem'),
    host: '0.0.0.0',
    port: 8443,
    handshakeTimeout: 120000
  },
  (socket) => {
    socket.once('data', (data) => socket.end(data));
  }
);

server.on('tlsClientError', (error) => {
  console.error('TLS handshake failed:', error.message);
});

server.listen();
```

The listener receives a Node `TLSSocket`. Pass TCP options alongside TLS
options or group them under `tcp` or `transport`. For client certificates,
use the [source build](#build-from-source) and follow the
[mutual TLS checks](docs/production.md#mutual-tls).

### Raw TCP Events

```js
const { UringTcpServer } = require('@avifen/ferrings');

const server = new UringTcpServer({
  host: '127.0.0.1',
  port: 0
});

const info = server.start((event) => {
  if (event.eventType === 'data') {
    server.sendAndClose(event.connectionId, Buffer.from('pong'));
  }
});

console.log(`tcp://${info.host}:${info.port}`);
```

Use this when direct event objects and explicit connection IDs fit your service better than per-connection JavaScript objects.

### Batched TCP Events And Sends

```js
const { UringTcpServer } = require('@avifen/ferrings');

const server = new UringTcpServer({ host: '127.0.0.1', port: 0 });

const info = server.startBatch((events) => {
  const sends = [];
  for (const event of events) {
    if (event.eventType === 'data') {
      sends.push({ connectionId: event.connectionId, data: event.data });
    }
  }
  if (sends.length > 0) {
    server.sendBatchAndClose(sends);
  }
});

console.log(`tcp://${info.host}:${info.port}`);
```

Use this for hot paths where native event batching is worth a less Node-like shape.

### Fixed-Response HTTP

```js
const { UringHttpServer } = require('@avifen/ferrings');

const server = new UringHttpServer({
  host: '127.0.0.1',
  port: 0,
  responseBody: 'hello from ferrings\n',
  useZeroCopySend: true
});

const info = server.start();
console.log(`http://${info.host}:${info.port}`);
```

`UringHttpServer` is a fixed-response server for health-style responses and simple edge responses. It is not an HTTP application framework.

### Native TCP Echo

```js
const { UringTcpEchoServer } = require('@avifen/ferrings');

const server = new UringTcpEchoServer({
  host: '127.0.0.1',
  port: 0,
  useZeroCopySend: true
});

const info = server.start();
console.log(`tcp://${info.host}:${info.port}`);
```

Use this to isolate the native TCP path from JavaScript event delivery when benchmarking or checking host behavior.

## Configuration

Common server options:

| Option | Default | Applies to | Purpose |
| --- | ---: | --- | --- |
| `host` | `127.0.0.1` | all servers | Bind address. |
| `port` | `0` | all servers | Bind port; `0` asks the kernel for a free port. |
| `backlog` | `1024` | all servers | Passed to `listen(2)`, subject to host `somaxconn`. |
| `queueDepth` | `64` | all servers | `io_uring` queue depth. |
| `bufferCount` | `512` | all servers | Receive buffer slots. |
| `bufferSize` | `2048` | all servers | Size of each receive buffer. |
| `maxConnections` | `0` | all servers | `0` means unlimited tracked active connections. |
| `halfCloseTimeoutMs` | `500` | JS TCP servers, including TLS | Source build only. Time to finish a reply after the peer ends its write side on a stream that has exchanged data. Set to `0` to skip the wait. Pending sends still drain. |
| `idleTimeoutMs` | `0` | all servers | `0` disables native idle eviction. |
| `tcpNoDelay` | `true` | all servers | Applies `TCP_NODELAY` to accepted sockets. |
| `reusePort` | `false` | all servers | Applies `SO_REUSEPORT` before bind. |
| `tcpDeferAcceptSeconds` | `0` | all servers | Applies `TCP_DEFER_ACCEPT` when positive. |
| `socketRecvBufferSize` | `0` | all servers | `SO_RCVBUF`; `0` keeps kernel defaults. |
| `socketSendBufferSize` | `0` | all servers | `SO_SNDBUF`; `0` keeps kernel defaults. |
| `useRecvBundle` | `false` | all servers | Requests recv-bundle mode when supported. |
| `useZeroCopySend` | `false` | all servers | Requests `IORING_OP_SEND_ZC`. |
| `useRegisteredSendBuffer` | `false` | all servers | Requests fixed-buffer send mode. |
| `useZeroCopyReceive` | `false` | all servers | Requests ZCRX; requires capable hardware and permissions. |

`createTlsServer` accepts Node TLS server options such as `key`, `cert`, `ca`,
`requestCert`, `rejectUnauthorized`, `ALPNProtocols`, `SNICallback`, and
`handshakeTimeout`, plus the ferrings TCP options above. It emits
`secureConnection`, `tlsClientError`, `clientError`, `listening`, and `close`.

On the source build, Node's TLS server handles the handshake and checks
client certificates. To require a trusted certificate, set
`requestCert: true` and `rejectUnauthorized: true`, then supply the client CA in `ca`.
On that build, `server.connections()` returns an array of established TLS
sockets. `server.getConnections(callback)` passes their count to the
callback. Use `server.info().activeConnections` to include TCP connections
still negotiating TLS.

### Half-closed TCP connections

On the source build, `server.info().halfCloseTimeouts` counts expired
reply windows. After the peer sends FIN, each nonempty write the worker queues
restarts the timer. This works even if the peer sends FIN after receiving
the first part of a reply. A shorter `idleTimeoutMs` can close an idle
connection first. Use `connection.end()` or `connection.endv()` to finish
without waiting for expiry. [Server shutdown](docs/production.md#shutdown-and-restarts)
has separate limits.

### TCP queue options

| Option | Default | Purpose |
| --- | ---: | --- |
| `commandQueueCapacity` | `65536` | JS-to-native command queue bound. |
| `eventQueueCapacity` | `65536` | Native-to-JS event queue bound. |
| `eventBatchSize` | `64` | Events per JS batch in `startBatch()` and the facade. |
| `sendQueueCapacity` | `1024` | Per-connection native send backlog. |
| `sendBufferCount` | `256` | Fixed-send pool slot count. |
| `sendBufferSize` | `2048` | Fixed-send pool slot size. |

## Server Info And Counters

`server.info()` returns `ServerInfo` with bind details, active configuration,
fast-path flags, queue-drop counters, byte counters, and ZCRX counters. Runtime
counters such as `acceptedConnections`, `bytesReceived`, `bytesSent`,
`recvBufferStarvations`, `commandQueueDrops`, `eventQueueDrops`, `sendQueueDrops`,
`zeroCopySendRequests`, `zcrxPackets`, and `zcrxBytes` are JavaScript `number`
values backed by 64-bit native atomics and clamp only at
`Number.MAX_SAFE_INTEGER`.

## Capabilities And Doctor

```js
const { capabilities, zcrxProbe } = require('@avifen/ferrings');

console.log(capabilities());
console.log(zcrxProbe({
  interfaceName: 'eth0',
  rxQueue: 0,
  activeRegistration: true
}));
```

The installed CLI exposes the same checks:

```bash
npx @avifen/ferrings --version
npx @avifen/ferrings capabilities --json
npx @avifen/ferrings doctor --require-ready --json
npx @avifen/ferrings doctor --interface eth0 --rx-queue 0 --active --json
npx @avifen/ferrings doctor --interface eth0 --rx-queue 0 --active --require-zcrx --require-ready --json
npx @avifen/ferrings zcrx-probe --interface eth0 --rx-queue 0 --active --json
```

`capabilities()` reports kernel and `io_uring` fast-path availability, including multishot accept/recv, provided buffer rings, recv-bundle, zero-copy send, registered-buffer send, ZCRX opcode support, CQE32 ring setup, and fast poll.

`doctor` treats the default multishot/provided-buffer transport as the normal readiness path. Its top-level `ready` and `defaultReady` fields can be true while `zcrx.ready` is false; in that case ZCRX blockers are reported under `optionalBlockers`. Add `--require-zcrx --require-ready` when zero-copy receive must be a hard deployment gate.

## ZCRX

ZCRX is implemented as a gated receive path for hosts with the right kernel, permissions, NIC support, header/data split, RX queue setup, and flow steering or RSS isolation. Start with the default multishot/provided-buffer path, then enable ZCRX only after the probe and hardware smoke test pass on the target host.

Current delivery status: the default transport is the supported production path. ZCRX hardware receive is shipped behind capability gates, but remains untested/uncertified unless a target host produces passing `doctor --require-zcrx` and hardware-smoke reports.

```bash
node bin/ferrings.js zcrx-probe --interface eth0 --rx-queue 0 --active --json
ZCRX_INTERFACE=eth0 ZCRX_CONNECT_HOST=<nic-routed-host> npm run test:zcrx
```

The ZCRX gate checks the running kernel release against known upstream ZCRX security advisory ranges, including CVE-2026-43121, CVE-2026-43174, CVE-2026-43224, and CVE-2026-45995. A matching kernel makes ZCRX not-ready and blocks `useZeroCopyReceive` startup before IFQ registration. If a distro kernel has the fix backported while retaining an affected-looking release string, set `FERRINGS_ZCRX_ALLOW_KERNEL_SECURITY_RISK=1` only after verifying the vendor patch level.

`test:zcrx` resolves `ZCRX_CONNECT_HOST`, verifies `ip -json route get <resolved-address>` exits through `ZCRX_INTERFACE`, starts the HTTP, native TCP echo, and programmable TCP servers with `useZeroCopyReceive: true`, drives traffic to that route-checked address, and requires `ServerInfo.zcrxPackets` and `zcrxBytes` to increase.

For real NIC receive validation, `ZCRX_CONNECT_HOST` must be a concrete non-loopback host routed through the selected NIC queue. Do not use `127.0.0.1`, `localhost`, `0.0.0.0`, or `::` for that check. Passed and route-mismatch JSON smoke reports include `trafficRoute` evidence with the resolved address, command, selected route device, matched interface, and any route blocker.

## Run Your Own Benchmarks

Run these on the same machine class and kernel path you expect to deploy:

```bash
npm run bench
npm run bench:quick
npm run bench:tcp
npm run bench:high
REQUESTS=1000 CONCURRENCY=32 npm run bench:syscalls
```

Benchmark entrypoints:

- [`benchmark/compare.js`](benchmark/compare.js) compares Node HTTP with `UringHttpServer`.
- `npm run bench:quick` runs a compact HTTP, TCP, and syscall benchmark bundle.
- [`benchmark/tcp-echo.js`](benchmark/tcp-echo.js) compares Node TCP, the ferrings TCP facade, raw TCP, native echo, recv-bundle, and zero-copy-send variants when available.
- [`benchmark/persistent.js`](benchmark/persistent.js) measures one active TCP connection with `IDLE` parked clients. It prints JSON to stdout.
- [`benchmark/high-concurrency.js`](benchmark/high-concurrency.js) runs HTTP and TCP cases with higher concurrency defaults.
- [`benchmark/syscalls.js`](benchmark/syscalls.js) uses `strace -f -c` when installed to report server-side syscalls per completed connection.

For runners that support it, set `REPORT_PATH=artifacts/<name>.json` to keep machine-readable reports. Useful knobs include `DURATION_MS`, `REQUESTS`, `CONCURRENCY`, `QUEUE_DEPTH`, `BUFFER_COUNT`, `BUFFER_SIZE`, `CASES`, and `SYSCALL_CASES`. If you raise `BUFFER_COUNT`, `QUEUE_DEPTH`, or fixed send-buffer counts, raise `ulimit -l` / `RLIMIT_MEMLOCK` too.

## Packages

Published packages:

- [`@avifen/ferrings`](https://www.npmjs.com/package/@avifen/ferrings)
- [`@avifen/ferrings-linux-x64-gnu`](https://www.npmjs.com/package/@avifen/ferrings-linux-x64-gnu)
- [`@avifen/ferrings-linux-x64-musl`](https://www.npmjs.com/package/@avifen/ferrings-linux-x64-musl)
- [`@avifen/ferrings-linux-arm64-gnu`](https://www.npmjs.com/package/@avifen/ferrings-linux-arm64-gnu)
- [`@avifen/ferrings-linux-arm64-musl`](https://www.npmjs.com/package/@avifen/ferrings-linux-arm64-musl)

Source development:

```bash
git clone https://github.com/avifenesh/ferrings.git
cd ferrings
npm install
npm test
```

## Project Health

- npm package: [`@avifen/ferrings`](https://www.npmjs.com/package/@avifen/ferrings)
- Changelog: [`CHANGELOG.md`](CHANGELOG.md)
- Production runbook: [`docs/production.md`](docs/production.md)
- Examples: [`examples/http-fixed.js`](examples/http-fixed.js), [`examples/tcp-echo.js`](examples/tcp-echo.js)
- Benchmarks: [`benchmark/`](benchmark/)
- Type surface: [`index.d.ts`](index.d.ts), [`native.d.ts`](native.d.ts), [`tcp-transport.d.ts`](tcp-transport.d.ts)
- CLI entrypoint: [`bin/ferrings.js`](bin/ferrings.js)
- CI workflow: [`.github/workflows/ci.yml`](.github/workflows/ci.yml)
- Release workflow: [`.github/workflows/release.yml`](.github/workflows/release.yml)
- ZCRX hardware certification workflow: [`.github/workflows/zcrx-hardware.yml`](.github/workflows/zcrx-hardware.yml)
- Security workflow: [`.github/workflows/security.yml`](.github/workflows/security.yml)
- Security policy: [`SECURITY.md`](SECURITY.md)
- Contributing guide: [`CONTRIBUTING.md`](CONTRIBUTING.md)
- Code of conduct: [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)

There is no separate docs site yet; the README, production runbook, type definitions, examples, benchmarks, and tests are the current reference material.

## Release Checks

Useful checks before cutting a release:

```bash
npm run check:main-health
npm run check:workflows
npm run check:lockfile
npm run check:native-packages
npm run check:npm-names
npm run check:release-repository
npm run check:release-ready -- --full --strict
npm run check:release-ready -- --full --require-zcrx
npm run check:registry-install -- --version "$(node -p "require('./package.json').version")" --retries 12 --retry-delay-ms 5000
```

`check:release-ready -- --require-zcrx` requires `ZCRX_INTERFACE` and a non-loopback `ZCRX_CONNECT_HOST`, then runs `npm run test:zcrx`. Use this only on hardware where traffic can be routed through the selected NIC queue; the smoke test rejects hosts whose route device does not match `ZCRX_INTERFACE`.

The manual `ZCRX Hardware Certification` workflow runs the same hard gate on a self-hosted runner labeled `self-hosted`, `linux`, and `zcrx`. Dispatch it with the target interface, RX queue, and concrete routed connect host when you have a NIC/kernel setup that should certify the zero-copy receive path. It uploads the doctor and hardware-smoke JSON reports as run artifacts.

For host-level deployment checks, use `npx @avifen/ferrings doctor --require-ready --json` for the default transport and add `--require-zcrx` only on hosts where ZCRX receive is required.

Tag pushes that match the package version build all native artifacts, run package checks, publish to npm with the repository `NPM_TOKEN` secret, verify the published root package, native packages, integrity metadata, provenance attestations, registry signatures, and dist-tag from the npm registry, and then create or update the GitHub release. Manual `workflow_dispatch` runs can also publish when `publish=true`.

Release reruns are registry-aware: if the exact version is already published and passes `check:published`, the workflow skips native rebuilds and the immutable `npm publish` call, then keeps the registry verification and install-smoke steps.

After a release has propagated, this should pass:

```bash
npm run check:published -- --tag latest --verify-tarballs
npm run check:main-health
```

`check:published --verify-tarballs` verifies registry metadata, provenance, signatures, dist-tags, and downloaded npm tarball contents for the root package and every native package. `check:registry-install` accepts `--retries` and `--retry-delay-ms` for the short post-publish window where the root package can become visible before every optional native package resolves consistently from all npm caches.

For a new release, bump the package version first; npm versions are immutable after publication, so `check:release-ready` is a release gate rather than a normal post-release main-branch check. Use `check:main-health` when validating current `main` after a release or docs/tooling follow-up.

## Limitations

- Linux only; there is no macOS or Windows transport.
- Node.js 22, 24, or 26 is required. Node 20, 23, and 25 are EOL and not supported.
- This is a native addon, so kernel support and process limits affect which fast paths are active.
- The TCP facade follows the common Node server shape, but it is not a drop-in replacement for every `net.Server` behavior.
- `UringHttpServer` is a fixed-response server, not an HTTP application framework.
- TLS is implemented as optional Node `TLSSocket` encryption over the ferrings TCP facade; kernel TLS/offload is not implemented.
- ZCRX requires specific NIC hardware, kernel support, queue setup, permissions, and routed traffic through the selected RX queue.
- ZCRX hardware receive should be considered untested on any host that has not passed the ZCRX certification workflow or equivalent hard-gate commands.
- Registered-buffer send can be unavailable even when the kernel supports other modern `io_uring` networking features; ferrings reports that through `capabilities().registeredSendBuffer`.
- ferrings is in the `0.x` version line: patch releases are intended to be safe updates, while minor releases may adjust API names or defaults.

## Contributing

Issues and pull requests are welcome. Start with [`CONTRIBUTING.md`](CONTRIBUTING.md).

Run this baseline before opening a change:

```bash
npm install
npm test
npm run audit:deps
npm run check:pack
```

For changes that touch native packaging, also run:

```bash
npm run check:native-packages
npm run check:pack
```

For type-surface changes, `npm test` runs `npm run test:types`, which compiles a consumer TypeScript smoke test against the published `.d.ts` entrypoints.

For ZCRX changes, include `npm run test:zcrx` output when you have access to capable hardware. If you do not, include `node bin/ferrings.js zcrx-probe --all --active --json` output so reviewers can see the blocker.

## License

Licensed under either of:

- [MIT](LICENSE-MIT)
- [Apache-2.0](LICENSE-APACHE)

at your option.
