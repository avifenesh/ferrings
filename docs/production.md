# Production Runbook

This runbook is for deploying ferrings in Linux Node.js services and validating
that the native transport is actually active.

## Supported Targets

- Linux only.
- Node.js 22, 24, or 26. Node 26 is the current release line; Node 24 and 22
  are LTS.
- `x64` or `arm64`.
- glibc or musl.
- The root package must install one matching optional native package:
  `@avifen/ferrings-linux-x64-gnu`, `@avifen/ferrings-linux-x64-musl`,
  `@avifen/ferrings-linux-arm64-gnu`, or `@avifen/ferrings-linux-arm64-musl`.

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

All servers expose `ServerInfo`. In production, export or log at least:

- `acceptedConnections`
- `closedConnections`
- `rejectedConnections`
- `bytesReceived`
- `bytesSent`
- `recvBufferStarvations`
- `eventQueueDrops`
- `sendQueueDrops`
- `fixedSendBufferMisses`
- `zeroCopySend`
- `zcrxReady`
- `zcrxPackets`
- `zcrxBytes`

Runtime counters are reported as JavaScript `number` values backed by 64-bit
native atomics and clamp only at `Number.MAX_SAFE_INTEGER`. They are suitable
for long-lived service telemetry; scrape them periodically rather than assuming
process-lifetime counters reset before 4 GiB or 4B events.

Treat increasing queue drops, receive buffer starvation, or fixed-send misses as
capacity signals. Raise queue, receive-buffer, or send-buffer limits only after
checking `RLIMIT_MEMLOCK`, process memory, and workload shape.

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
    bufferSize: 2048,
    useRecvBundle: true,
    useZeroCopySend: true
  },
  (connection) => {
    connection.on('data', (data) => {
      connection.end(data);
    });
  }
);

server.listen();
```

Tune from counters rather than from defaults alone. Larger `queueDepth`,
`bufferCount`, `sendBufferCount`, and fixed buffers can require a higher locked
memory limit.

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
    ALPNProtocols: ['http/1.1'],
    handshakeTimeout: 120000,
    useRecvBundle: true,
    useZeroCopySend: true
  },
  (socket) => {
    socket.on('data', (data) => {
      socket.end(data);
    });
  }
);

server.on('tlsClientError', (error) => {
  console.warn('TLS client error', error.message);
});

server.listen();
```

Treat TLS certificate rotation, SNI, ALPN, client-certificate policy, and
`tlsClientError` telemetry the same way you would for a Node `tls.Server`.
Kernel TLS/offload is not part of this path.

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
