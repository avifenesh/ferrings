# Production Runbook

Use this runbook to verify the installed binding, monitor a running server
and check a new build before rollout.

## Supported Targets

- Linux only.
- Node.js 22, 24, or 26. CI tests all three release lines.
- `x64` or `arm64`.
- glibc or musl.
- The root package must install one matching optional native package:
  `@avifen/ferrings-linux-x64-gnu`, `@avifen/ferrings-linux-x64-musl`,
  `@avifen/ferrings-linux-arm64-gnu`, or `@avifen/ferrings-linux-arm64-musl`.

## Release and source builds

The npm release 0.2.50 predates `writev()`, `endv()`, `sendv()`, the
half-close timer and the TLS and shutdown changes in
[Unreleased](../CHANGELOG.md#unreleased). Use the
[source build instructions](../README.md#build-from-source) to test these
changes. Run `node bin/ferrings.js doctor --require-ready --json` from the
checkout to check the local binding.

For an installed service, verify the loaded API as well as the version.
A local build and the published package can have the same version number.

```bash
node -e "const f = require('@avifen/ferrings'); console.log(typeof new f.UringTcpServer().sendv)"
```

Expect `undefined` on 0.2.50 from npm and `function` with the new binding.

## Install Verification

Run these on the target host after installation:

```bash
npx @avifen/ferrings --version
node -e "console.log(require('@avifen/ferrings').capabilities())"
npx @avifen/ferrings doctor --require-ready --json
npx @avifen/ferrings capabilities --json
```

A healthy normal deployment should show:

- `ready: true` and `defaultReady: true` in `npx @avifen/ferrings doctor --json`.
- `backend: "io_uring"` in server info.
- `ioUringAvailable: true`.
- `acceptMulti: true` and `recvMulti: true` on recent kernels.
- `providedBufferRing: true` when the host supports provided buffer rings.
- No `FerringsNativeLoadError` at process startup.

ZCRX is optional for the normal transport. `doctor` reports ZCRX blockers under
`optionalBlockers` unless `--require-zcrx` is passed.

If loading fails, reinstall with optional dependencies enabled and check that
the matching native package exists under `node_modules/`.

`npx @avifen/ferrings --version` and `npx @avifen/ferrings --help` do not
require the native binding to load. If optional native dependencies are missing,
`npx @avifen/ferrings doctor --json` returns a structured `nativeLoadError`
report with `verdict: "native-load-blocked"` and a `loadErrors` array with the
attempted NAPI loader paths/packages, so install diagnostics can still run.

## Runtime Counters

Read `server.info()` while the server is running. The object returned by
`start()` is an initial snapshot. Sample the counters periodically and reset
your baseline after a restart. Native 64-bit counters clamp to
`Number.MAX_SAFE_INTEGER` when exposed to JavaScript.

| Signal | What to check |
| --- | --- |
| `activeConnections`, `acceptedConnections`, `closedConnections`, `rejectedConnections` | Compare current connections with `maxConnections`. A rise in rejections means the worker reached the configured limit. |
| `bytesReceived`, `bytesSent` | Track both rates alongside completed application requests. Sent bytes do not confirm peer receipt. |
| `commandQueueDrops` | JS could not enqueue a command. Check write return values and `commandQueueCapacity`. |
| `eventQueueDrops` | The worker dropped events headed to JS. Check event loop stalls and `eventQueueCapacity`. An application may have missed stream data or a close. |
| `sendQueueDrops` | A connection's native backlog filled after command acceptance. Check slow readers and `sendQueueCapacity`. |
| `idleTimeouts`, `halfCloseTimeouts` | Separate idle evictions from expired reply windows. The second counter requires the source build. |
| `recvBufferStarvations`, `fixedSendBufferMisses` | Check buffer counts, sizes, workload and locked memory limits before increasing allocations. |
| `zeroCopySend`, `zeroCopySendRequests`, `zeroCopySendCopied`, `zeroCopySendErrors` | Check whether the kernel copied data or sends fell back. Enabling the option alone does not establish zero-copy delivery. |
| `zcrxReady`, `zcrxPackets`, `zcrxBytes` | Verify activity on a [validated NIC path](#zcrx-validation). |

### Writes and half-closes

With the source build, use `connection.endv([header, body])` for a
multi-part final reply to one peer. Use `server.sendBatchAndClose(sends)`
for replies to several peers. Each batch entry can consume a separate
send slot. A vector combines the parts for one connection into one payload.

On the plain TCP facade, `false` means the write was rejected. The facade
does not retry it on `drain`. A `true` result for a nonempty write confirms
command acceptance. The per-connection backlog can still overflow.
If delivery matters, use acknowledgements in the application protocol.

When the peer sends FIN after exchanging data, it can still read your
reply. The worker waits up to `halfCloseTimeoutMs` (default 500 ms) for
the next part. Each nonempty write the worker queues restarts that window.
An accepted `end()` or `endv()` cancels it and lets pending sends drain.
Setting the timeout to zero skips the wait for new writes. An earlier idle
timeout can close an idle connection first.

If `halfCloseTimeouts` rises, check whether the handler explicitly ends
its reply. Expiry can also mean the last write finished and the handler
left the stream open. Compare the deadline with the time between queued
writes before increasing it.

### Shutdown and restarts

Remove the instance from traffic and finish application requests before
calling `server.close()` on a facade or `stop()` on a raw server. These
calls stop the worker synchronously. A TCP worker gives pending sends a
bounded drain period and can abort stalled sockets. TLS shutdown destroys
the remaining TLS sockets. Use a connection's `end()` for a final reply.

The source build reclaims sockets accepted during shutdown, including
those waiting behind a full completion queue. If the kernel has yet to
confirm a send buffer is safe to reuse when the shutdown deadline passes,
the worker retains that storage until process exit. Investigate memory
growth across repeated stops with blocked clients.

Discard cached connection IDs when restarting. A new worker can reuse
numeric IDs. The source build ignores callbacks from an earlier worker.
With ferrings 0.2.50 from npm, create a fresh server object for each restart.

## Deployment Defaults

Start with the normal multishot/provided-buffer path:

```js
const { createTcpServer } = require('@avifen/ferrings');

const server = createTcpServer(
  {
    host: '0.0.0.0',
    port: 8080,
    backlog: 1024,
    queueDepth: 64,
    bufferCount: 512,
    bufferSize: 2048
  },
  (connection) => {
    connection.once('data', (data) => {
      connection.end(data);
    });
  }
);

server.listen();
```

This example echoes one received chunk and closes. TCP can split a request
across chunks. Parse your protocol's message boundaries before replying.
Test `useRecvBundle` and `useZeroCopySend` separately on the target host.
Larger queues and buffer pools can require a higher locked memory limit.

For encrypted clients, use the optional TLS facade. TLS is handled by Node's
`tls.TLSSocket`; ferrings supplies the accepted TCP stream underneath:

```js
const fs = require('node:fs');
const { createTlsServer } = require('@avifen/ferrings');

const server = createTlsServer(
  {
    key: fs.readFileSync('/etc/ferrings/server-key.pem'),
    cert: fs.readFileSync('/etc/ferrings/server-cert.pem'),
    host: '0.0.0.0',
    port: 8443,
    handshakeTimeout: 120000
  },
  (socket) => {
    socket.once('data', (data) => {
      socket.end(data);
    });
  }
);

server.on('tlsClientError', (error) => {
  console.warn('TLS client error', error.message);
});

server.listen();
```

### Mutual TLS

For mutual TLS, use a build with the [client certificate fixes](../CHANGELOG.md#unreleased).
Define `clientAuth` after importing `fs` and before creating the TLS server
above. Load the CA that issued your client certificates.

```js
const clientAuth = {
  ca: fs.readFileSync('/etc/ferrings/client-ca.pem'),
  requestCert: true,
  rejectUnauthorized: true
};
```

Spread `...clientAuth` into the options passed to `createTlsServer`.
[Node's TLS server](https://nodejs.org/api/tls.html#tlscreateserveroptions-secureconnectionlistener)
checks the certificate before passing the socket to your listener.

- A trusted client should reach `secureConnection` with `socket.authorized === true`.
- Clients without a certificate or with an untrusted certificate should
  trigger `tlsClientError` and receive no application data.
- A TCP client that never starts TLS should time out and release its socket.
  Check `server.info().activeConnections` for TCP connections including handshakes.
  On the source build, `server.connections()` lists established TLS sockets.
  Use `server.connections().length` for a snapshot or
  `server.getConnections((err, count) => console.log(count))` for an
  asynchronous count.

## Benchmarking A Host

Run same-host comparisons before claiming a production win:

```bash
REQUESTS=1000 CONCURRENCY=64 QUEUE_DEPTH=64 BUFFER_COUNT=512 BUFFER_SIZE=2048 \
CASES=node-http,ferrings-http,node-tcp,ferrings-native-tcp,ferrings-tcp-facade,ferrings-tcp-facade-batch \
REPORT_PATH=artifacts/benchmark-production.json \
npm run bench:syscalls
```

Watch throughput and server syscalls per completed connection. Tail latency is
sensitive to JavaScript callback work, payload size, queue depth, CPU governor,
kernel, and whether traffic uses loopback or a real NIC path.

### Persistent connections

Run the [persistent benchmark](../benchmark/persistent.js) from the checkout
after `npm run build`. It checks one byte per reply with one request in flight.
Set `IDLE` to the number of additional open connections. The client and server
run in one process, so allow two file descriptors per connection plus room
for the listener, ring and Node runtime.

```bash
ulimit -n
IDLE=0 REQUESTS=100000 node benchmark/persistent.js
IDLE=8192 REQUESTS=100000 node benchmark/persistent.js
```

The script prints JSON after 2,000 warmup replies and fails on a mismatched
reply or a queue drop. To compare revisions, build each in its own checkout
and run the same script with `BINDING` set to the absolute path of each
release `.node` file in turn. For the [README results](../README.md#persistent-tcp-connections)
we prefixed `node` with `taskset -c 4,5` and took the median of five runs
per build and idle count. Choose CPUs available to your process.

## ZCRX Validation

ZCRX is not the default production path. Enable it only after the selected host
passes active probing and traffic validation.

Delivery status: the default multishot/provided-buffer transport is the
supported production path. ZCRX hardware receive is available behind explicit
capability gates, but remains untested for a deployment until that target host
passes `doctor --require-zcrx --require-ready` and the routed hardware smoke
test.

Requirements:

- Kernel exposes `IORING_OP_RECV_ZC`.
- Running kernel release does not match a known upstream ZCRX security advisory
  range, or the operator has verified a distro backport before setting
  `FERRINGS_ZCRX_ALLOW_KERNEL_SECURITY_RISK=1`.
- `io_uring` CQE32 ring setup succeeds.
- Physical NIC supports the required zero-copy receive path.
- Header/data split and queue setup are configured for the NIC.
- Flow steering or RSS keeps traffic on the selected RX queue.
- The process has permission for IFQ registration and locked memory.
- Client traffic is routed through the selected NIC queue.

Validation command:

```bash
node bin/ferrings.js zcrx-probe --interface eth0 --rx-queue 0 --active --json
npx @avifen/ferrings doctor --interface eth0 --rx-queue 0 --active --require-zcrx --require-ready --json
ZCRX_INTERFACE=eth0 ZCRX_CONNECT_HOST=<nic-routed-host> npm run test:zcrx
```

The probe reports ZCRX kernel security warnings for upstream advisory ranges
such as CVE-2026-43121, CVE-2026-43174, CVE-2026-43224, and CVE-2026-45995.
Treat these as blockers unless your kernel vendor confirms the fixes are
backported to the exact running kernel build.

`ZCRX_CONNECT_HOST` must be a concrete non-loopback host routed through the
selected NIC path. Do not use `127.0.0.1`, `localhost`, `0.0.0.0`, or `::`.
The smoke test resolves the host and requires `ip -json route get
<resolved-address>` to report `dev: <ZCRX_INTERFACE>` before it starts traffic.

The hardware smoke test starts HTTP, native TCP echo, and programmable TCP
servers with `useZeroCopyReceive: true`, sends traffic through
`ZCRX_CONNECT_HOST`, and requires `zcrxPackets`, `zcrxBytes`, and selected RX
queue counters to increase when those queue counters are available. Its JSON
report includes `trafficRoute` evidence with the resolved address, route
command, route device, selected interface, and any route blocker. Route-mismatch
failures keep this evidence in the failed report so operators can see the
actual egress device without rerunning ad hoc route commands.

For repeatable CI-style certification, attach a self-hosted runner labeled
`self-hosted`, `linux`, and `zcrx` to the repository and run the manual
`ZCRX Hardware Certification` workflow. It builds the local binding, requires
`doctor --active --require-zcrx --require-ready` to pass, runs the routed
hardware traffic smoke, and uploads the doctor and smoke JSON reports as
artifacts.

If the workflow or equivalent commands fail, leave `useZeroCopyReceive` off and
ship the default transport. Do not treat ZCRX as production-certified from
opcode support alone.

## Release Verification

Before tagging:

```bash
npm test
cargo fmt -- --check
cargo clippy --all-targets -- -D warnings
npm run audit:deps
npm run check:release-ready -- --full --strict
```

For releases that intentionally require ZCRX hardware evidence:

```bash
ZCRX_INTERFACE=<ifname> ZCRX_CONNECT_HOST=<nic-routed-host> \
npm run check:release-ready -- --full --require-zcrx
```

After publication:

```bash
npm run check:published -- --tag latest --verify-tarballs
npm run check:registry-install -- --version "$(node -p "require('./package.json').version")" --retries 12 --retry-delay-ms 5000
npm run check:main-health -- --full
```

Use the registry-install retries immediately after publish. They cover the short
window where npm may resolve the root package before every optional native
package is visible through the same cache path.

## Rollback

Npm versions are immutable, so rollback is an application-level dependency
change:

```bash
npm install @avifen/ferrings@<previous-version>
```

Versions up to 0.2.49 were published as `ferrings`. To go back to one of
those, install `ferrings@<previous-version>` and use that name in `require` or
`import`.

Verify that the matching native optional package version is installed with the
root package. For production services, pin exact versions in lockfiles and roll
forward with a new patch release when possible.
