'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const rootPackageJson = require(path.join(repoRoot, 'package.json'));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ferrings-package-'));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || repoRoot,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    ...options
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed with status ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    );
  }
  return result;
}

function runWithStatus(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || repoRoot,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    ...options
  });
  if (result.error) {
    throw result.error;
  }
  return result;
}

function temporarilyRemove(filePaths, callback) {
  const moved = [];
  for (const filePath of filePaths) {
    if (!fs.existsSync(filePath)) continue;
    const backupPath = `${filePath}.ferrings-smoke-backup-${process.pid}`;
    fs.renameSync(filePath, backupPath);
    moved.push({ filePath, backupPath });
  }

  try {
    callback();
  } finally {
    for (const { filePath, backupPath } of moved.reverse()) {
      if (fs.existsSync(backupPath)) {
        fs.renameSync(backupPath, filePath);
      }
    }
  }
}

try {
  const packDir = path.join(tmpRoot, 'pack');
  const appDir = path.join(tmpRoot, 'app');
  const nativePackageDir = path.join(tmpRoot, 'native-package');
  fs.mkdirSync(packDir, { recursive: true });
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(nativePackageDir, { recursive: true });

  const pack = run('npm', ['pack', '--pack-destination', packDir, '--json']);
  const [packed] = JSON.parse(pack.stdout);
  assert.ok(packed, 'npm pack should report one package');
  const packedFiles = new Set(packed.files.map((file) => file.path));
  assert.equal(packedFiles.has('README.md'), true);
  assert.equal(packedFiles.has('CHANGELOG.md'), true);
  assert.equal(packedFiles.has('CONTRIBUTING.md'), true);
  assert.equal(packedFiles.has('CODE_OF_CONDUCT.md'), true);
  assert.equal(packedFiles.has('SECURITY.md'), true);
  assert.equal(packedFiles.has('docs/production.md'), true);
  assert.equal(packedFiles.has('ferrings.linux-x64-gnu.node'), false);
  assert.equal(packedFiles.has('LICENSE-APACHE'), true);
  assert.equal(packedFiles.has('LICENSE-MIT'), true);
  assert.equal(packedFiles.has('index.js'), true);
  assert.equal(packedFiles.has('index.mjs'), true);
  assert.equal(packedFiles.has('index.d.ts'), true);
  assert.equal(packedFiles.has('index.d.mts'), true);
  assert.equal(packedFiles.has('native.js'), true);
  assert.equal(packedFiles.has('native.mjs'), true);
  assert.equal(packedFiles.has('native.d.ts'), true);
  assert.equal(packedFiles.has('native.d.mts'), true);
  assert.equal(packedFiles.has('tcp-transport.js'), true);
  assert.equal(packedFiles.has('tcp-transport.d.ts'), true);
  assert.equal(packedFiles.has('tcp-transport.d.mts'), true);
  assert.equal(packedFiles.has('zcrx-smoke.js'), true);
  assert.equal(packedFiles.has('zcrx-smoke.d.ts'), true);
  assert.equal(packedFiles.has('zcrx-smoke.d.mts'), true);
  assert.equal(packedFiles.has('bin/ferrings.js'), true);
  assert.equal(packedFiles.has('benchmark/quick-benchmark.js'), true);
  assert.equal(packedFiles.has('src/uring.rs'), false);
  assert.equal(packedFiles.has('test/smoke.js'), false);

  const tarball = path.join(packDir, packed.filename);
  const nativeTarball = packNativePackage(packDir, nativePackageDir);
  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    `${JSON.stringify({ private: true, type: 'commonjs' }, null, 2)}\n`
  );
  run(
    'npm',
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', tarball, nativeTarball],
    { cwd: appDir }
  );

  const installedPackageDir = path.join(appDir, 'node_modules', '@avifen/ferrings');
  const installedPackageJson = JSON.parse(
    fs.readFileSync(path.join(installedPackageDir, 'package.json'), 'utf8')
  );
  assert.equal(installedPackageJson.private, undefined);
  assert.equal(installedPackageJson.license, 'MIT OR Apache-2.0');
  assert.deepEqual(installedPackageJson.os, ['linux']);
  assert.deepEqual(installedPackageJson.cpu, rootPackageJson.cpu);
  assert.deepEqual(installedPackageJson.libc, rootPackageJson.libc);
  assert.deepEqual(installedPackageJson.napi.targets, [
    'x86_64-unknown-linux-gnu',
    'aarch64-unknown-linux-gnu',
    'x86_64-unknown-linux-musl',
    'aarch64-unknown-linux-musl'
  ]);
  assert.deepEqual(installedPackageJson.optionalDependencies, rootPackageJson.optionalDependencies);
  assert.deepEqual(installedPackageJson.exports, rootPackageJson.exports);
  assert.equal(fs.existsSync(path.join(installedPackageDir, 'index.mjs')), true);
  assert.equal(fs.existsSync(path.join(installedPackageDir, 'index.d.mts')), true);
  assert.equal(fs.existsSync(path.join(installedPackageDir, 'native.js')), true);
  assert.equal(fs.existsSync(path.join(installedPackageDir, 'native.mjs')), true);
  assert.equal(fs.existsSync(path.join(installedPackageDir, 'native.d.ts')), true);
  assert.equal(fs.existsSync(path.join(installedPackageDir, 'native.d.mts')), true);
  assert.equal(fs.existsSync(path.join(installedPackageDir, 'tcp-transport.d.ts')), true);
  assert.equal(fs.existsSync(path.join(installedPackageDir, 'tcp-transport.d.mts')), true);
  assert.equal(fs.existsSync(path.join(installedPackageDir, 'zcrx-smoke.d.ts')), true);
  assert.equal(fs.existsSync(path.join(installedPackageDir, 'zcrx-smoke.d.mts')), true);
  assert.equal(fs.existsSync(path.join(installedPackageDir, 'docs', 'production.md')), true);
  assert.equal(fs.existsSync(path.join(installedPackageDir, 'ferrings.linux-x64-gnu.node')), false);
  assert.equal(
    fs.existsSync(
      path.join(
        appDir,
        'node_modules',
        '@avifen/ferrings-linux-x64-gnu',
        'ferrings.linux-x64-gnu.node'
      )
    ),
    true
  );
  assert.match(
    fs.readFileSync(path.join(installedPackageDir, 'native.js'), 'utf8'),
    /require\('\.\/ferrings\.linux-x64-gnu\.node'\)/
  );

  temporarilyRemove(
    [
      path.join(
        appDir,
        'node_modules',
        '@avifen/ferrings-linux-x64-gnu',
        'ferrings.linux-x64-gnu.node'
      )
    ],
    () => {
      const binPath = path.join(appDir, 'node_modules', '.bin', 'ferrings');
      const cliVersion = run(process.execPath, [binPath, '--version'], {
        cwd: appDir
      });
      assert.equal(cliVersion.stdout.trim(), `${rootPackageJson.name} ${rootPackageJson.version}`);

      const missingDoctorResult = run(process.execPath, [binPath, 'doctor', '--json'], {
        cwd: appDir
      });
      const missingDoctor = JSON.parse(missingDoctorResult.stdout);
      assert.equal(missingDoctor.mode, 'doctor');
      assert.equal(missingDoctor.ready, false);
      assert.equal(missingDoctor.defaultReady, false);
      assert.equal(missingDoctor.verdict, 'native-load-blocked');
      assert.equal(missingDoctor.nativeLoadError.code, 'FERRINGS_NATIVE_LOAD_FAILED');
      assert.ok(
        Array.isArray(missingDoctor.nativeLoadError.loadErrors),
        'doctor nativeLoadError must expose loader attempts'
      );
      assert.ok(
        missingDoctor.nativeLoadError.loadErrors.some(
          (attempt) =>
            /Cannot find module/.test(attempt.message) &&
            /@avifen\/ferrings-linux-x64-gnu|ferrings\.linux-x64-gnu\.node/.test(attempt.message)
        ),
        'doctor nativeLoadError must include the missing platform binding attempt'
      );
      assert.ok(
        missingDoctor.blockers.some((blocker) => /could not load its native Linux binding/.test(blocker))
      );
      assert.match(missingDoctor.nextCommand, /optional dependencies enabled/);

      const missingDoctorRequired = runWithStatus(
        process.execPath,
        [binPath, 'doctor', '--require-ready', '--json'],
        { cwd: appDir }
      );
      assert.equal(missingDoctorRequired.status, 2);
      assert.equal(JSON.parse(missingDoctorRequired.stdout).verdict, 'native-load-blocked');
      assert.match(missingDoctorRequired.stderr, /doctor readiness requirements were not met/);

      const diagnosticScript = `
        const assert = require('node:assert/strict');
        try {
          require('@avifen/ferrings');
          assert.fail('requiring ferrings should fail without embedded or optional native bindings');
        } catch (error) {
          assert.equal(error.name, 'FerringsNativeLoadError');
          assert.equal(error.code, 'FERRINGS_NATIVE_LOAD_FAILED');
          assert.equal(error.target.platform, process.platform);
          assert.equal(error.target.arch, process.arch);
          assert.equal(Array.isArray(error.nativePackages), true);
          assert.match(error.message, /ferrings could not load its native Linux binding/);
          assert.match(error.message, /@avifen\\/ferrings-linux-x64-gnu/);
          assert.match(error.message, /optional dependencies enabled/);
          assert.match(error.message, /Original loader error:/);
          assert.match(error.message, /Native loader attempts:/);
          assert.ok(error.cause);
          assert.ok(Array.isArray(error.loadErrors));
          assert.ok(
            error.loadErrors.some(
              (attempt) =>
                /Cannot find module/.test(attempt.message) &&
                /@avifen\\/ferrings-linux-x64-gnu|ferrings\\.linux-x64-gnu\\.node/.test(attempt.message)
            )
          );
        }
      `;
      run(process.execPath, ['-e', diagnosticScript], {
        cwd: appDir
      });
    }
  );

  const smokeScript = `
    const assert = require('node:assert/strict');
    const net = require('node:net');
    const ferrings = require('@avifen/ferrings');
    assert.equal(typeof ferrings.UringTcpServer, 'function');
    assert.equal(typeof ferrings.createTcpServer, 'function');
    assert.equal(typeof ferrings.createTlsServer, 'function');
    assert.equal(typeof ferrings.IoUringTlsTransportServer, 'function');
    assert.equal(typeof ferrings.capabilities, 'function');
    const server = ferrings.createTcpServer((connection) => {
      assert.equal(connection.remoteAddress, '127.0.0.1');
      assert.equal(connection.remoteFamily, 'IPv4');
      assert.equal(typeof connection.remotePort, 'number');
      assert.ok(connection.remotePort > 0);
      connection.on('data', (data) => {
        connection.end('tarball:' + data.toString('utf8'));
      });
    });
    assert.equal(typeof server.sendBatch, 'function');
    assert.equal(typeof server.sendBatchAndClose, 'function');
    assert.equal(typeof server.getConnections, 'function');
    const info = server.listen(0, '127.0.0.1').info();
    server.getConnections((error, count) => {
      assert.ifError(error);
      assert.equal(count, 0);
    });
    assert.equal(info.backend, 'io_uring');
    assert.equal(info.tcpNoDelay, true);
    assert.equal(info.reusePort, false);
    assert.equal(info.tcpDeferAcceptSeconds, 0);
    assert.equal(info.socketRecvBufferSize, 0);
    assert.equal(info.socketSendBufferSize, 0);
    assert.equal(info.eventBatchSize, 64);
    assert.equal(info.sendBufferCount, 256);
    assert.equal(info.sendBufferSize, 2048);
    const socket = net.createConnection({ host: '127.0.0.1', port: info.port }, () => {
      socket.write('ok');
    });
    let body = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      body = Buffer.concat([body, chunk]);
    });
    socket.on('end', () => {
      try {
        assert.equal(body.toString('utf8'), 'tarball:ok');
        server.close();
      } catch (error) {
        server.close();
        throw error;
      }
    });
    socket.on('error', (error) => {
      server.close();
      throw error;
    });
  `;
  run(process.execPath, ['-e', smokeScript], {
    cwd: appDir
  });

  const exportsScript = `
    const assert = require('node:assert/strict');
    const path = require('node:path');
    const installedPackageDir = ${JSON.stringify(installedPackageDir)};
    const resolveInsidePackage = (specifier) => require.resolve(specifier);
    assert.equal(resolveInsidePackage('@avifen/ferrings'), path.join(installedPackageDir, 'index.js'));
    assert.equal(resolveInsidePackage('@avifen/ferrings/native'), path.join(installedPackageDir, 'native.js'));
    assert.equal(resolveInsidePackage('@avifen/ferrings/native.js'), path.join(installedPackageDir, 'native.js'));
    assert.equal(resolveInsidePackage('@avifen/ferrings/tcp-transport'), path.join(installedPackageDir, 'tcp-transport.js'));
    assert.equal(resolveInsidePackage('@avifen/ferrings/tcp-transport.js'), path.join(installedPackageDir, 'tcp-transport.js'));
    assert.equal(resolveInsidePackage('@avifen/ferrings/zcrx-smoke'), path.join(installedPackageDir, 'zcrx-smoke.js'));
    assert.equal(resolveInsidePackage('@avifen/ferrings/zcrx-smoke.js'), path.join(installedPackageDir, 'zcrx-smoke.js'));
    assert.equal(resolveInsidePackage('@avifen/ferrings/benchmark/quick-benchmark'), path.join(installedPackageDir, 'benchmark', 'quick-benchmark.js'));
    assert.equal(resolveInsidePackage('@avifen/ferrings/benchmark/quick-benchmark.js'), path.join(installedPackageDir, 'benchmark', 'quick-benchmark.js'));
    assert.equal(resolveInsidePackage('@avifen/ferrings/examples/tcp-echo'), path.join(installedPackageDir, 'examples', 'tcp-echo.js'));
    assert.equal(resolveInsidePackage('@avifen/ferrings/examples/tcp-echo.js'), path.join(installedPackageDir, 'examples', 'tcp-echo.js'));
    assert.equal(resolveInsidePackage('@avifen/ferrings/bin/ferrings'), path.join(installedPackageDir, 'bin', 'ferrings.js'));
    assert.equal(resolveInsidePackage('@avifen/ferrings/bin/ferrings.js'), path.join(installedPackageDir, 'bin', 'ferrings.js'));
    assert.equal(require('@avifen/ferrings/package.json').version, ${JSON.stringify(rootPackageJson.version)});
    assert.throws(
      () => resolveInsidePackage('@avifen/ferrings/README.md'),
      (error) => error && error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
    );
    assert.throws(
      () => resolveInsidePackage('@avifen/ferrings/docs/production.md'),
      (error) => error && error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
    );
  `;
  run(process.execPath, ['-e', exportsScript], {
    cwd: appDir
  });

  const esmSmokePath = path.join(appDir, 'esm-smoke.mjs');
  fs.writeFileSync(
    esmSmokePath,
    `
      import assert from 'node:assert/strict';
      import net from 'node:net';
      import ferrings, {
        UringTcpServer,
        capabilities,
        createTcpServer,
        IoUringTcpTransportServer,
        createTlsServer,
        IoUringTlsTransportServer,
        zcrxProbe as rootZcrxProbe
      } from '@avifen/ferrings';
      import native, {
        UringHttpServer,
        zcrxProbe
      } from '@avifen/ferrings/native';
      import nativeJs, {
        UringTcpEchoServer
      } from '@avifen/ferrings/native.js';

      assert.equal(ferrings.createTcpServer, createTcpServer);
      assert.equal(ferrings.createTlsServer, createTlsServer);
      assert.equal(ferrings.UringTcpServer, UringTcpServer);
      assert.equal(ferrings.IoUringTcpTransportServer, IoUringTcpTransportServer);
      assert.equal(ferrings.IoUringTlsTransportServer, IoUringTlsTransportServer);
      assert.equal(ferrings.zcrxProbe, rootZcrxProbe);
      assert.equal(native.UringHttpServer, UringHttpServer);
      assert.equal(native.zcrxProbe, zcrxProbe);
      assert.equal(nativeJs.UringTcpEchoServer, UringTcpEchoServer);
      assert.equal(typeof capabilities().ioUringAvailable, 'boolean');
      assert.throws(
        () => rootZcrxProbe({ rxQueue: -1 }),
        /zcrxProbe rxQueue must be an integer between 0 and 4294967295/
      );

      const server = createTcpServer((connection) => {
        connection.on('data', (data) => {
          connection.end('esm:' + data.toString('utf8'));
        });
      });
      assert.ok(server instanceof IoUringTcpTransportServer);
      server.listen(0, '127.0.0.1');
      const info = server.info();
      const socket = net.createConnection({ host: '127.0.0.1', port: info.port }, () => {
        socket.write('ok');
      });
      let body = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        body = Buffer.concat([body, chunk]);
      });
      await new Promise((resolve, reject) => {
        socket.on('end', resolve);
        socket.on('error', reject);
      });
      assert.equal(body.toString('utf8'), 'esm:ok');
      server.close();
    `,
    'utf8'
  );
  run(process.execPath, [esmSmokePath], {
    cwd: appDir
  });
  assertInstalledTypeSurface(appDir);

  const binPath = path.join(appDir, 'node_modules', '.bin', 'ferrings');
  const cliVersion = run(binPath, ['--version'], {
    cwd: appDir
  });
  assert.equal(cliVersion.stdout.trim(), `@avifen/ferrings ${rootPackageJson.version}`);

  const cliCaps = run(binPath, ['capabilities', '--json'], {
    cwd: appDir
  });
  const cliCapsReport = JSON.parse(cliCaps.stdout);
  assert.equal(cliCapsReport.package, '@avifen/ferrings');
  assert.equal(cliCapsReport.mode, 'capabilities');
  assert.equal(typeof cliCapsReport.capabilities.ioUringAvailable, 'boolean');

  const cliDoctor = run(binPath, ['doctor', '--interface', 'lo', '--json'], {
    cwd: appDir
  });
  const cliDoctorReport = JSON.parse(cliDoctor.stdout);
  assert.equal(cliDoctorReport.package, '@avifen/ferrings');
  assert.equal(cliDoctorReport.mode, 'doctor');
  assert.equal(cliDoctorReport.zcrx.interfaceName, 'lo');
  assert.equal(cliDoctorReport.zcrxRequired, false);
  assert.equal(cliDoctorReport.defaultReady, cliDoctorReport.transport.ready);
  assert.equal(cliDoctorReport.ready, cliDoctorReport.transport.ready);
  assert.equal(Array.isArray(cliDoctorReport.optionalBlockers), true);
  assert.equal(typeof cliDoctorReport.transport.ready, 'boolean');
  assert.equal(typeof cliDoctorReport.nextCommand, 'string');

  const cliProbe = run(binPath, ['zcrx-probe', '--interface', 'lo', '--json'], {
    cwd: appDir
  });
  const cliProbeReport = JSON.parse(cliProbe.stdout);
  assert.equal(cliProbeReport.package, '@avifen/ferrings');
  assert.equal(cliProbeReport.mode, 'zcrx-probe');
  assert.equal(cliProbeReport.probe.interfaceName, 'lo');

  const cliProbeShort = run(binPath, ['zcrx-probe', '-i', 'lo', '--json'], {
    cwd: appDir
  });
  const cliProbeShortReport = JSON.parse(cliProbeShort.stdout);
  assert.equal(cliProbeShortReport.probe.interfaceName, 'lo');

  const cliSmoke = run(binPath, ['zcrx-smoke', '--json'], {
    cwd: appDir
  });
  const cliSmokeReport = JSON.parse(cliSmoke.stdout);
  assert.equal(cliSmokeReport.status, 'skipped');
  assert.match(cliSmokeReport.skippedReason, /ZCRX_INTERFACE|--interface/);

  const installedBenchmarkReportPath = path.join(tmpRoot, 'installed-quick-benchmark.json');
  run(process.execPath, [path.join(installedPackageDir, 'benchmark', 'quick-benchmark.js')], {
    cwd: appDir,
    env: {
      ...process.env,
      DURATION_MS: '50',
      CONCURRENCY: '2',
      QUEUE_DEPTH: '32',
      BUFFER_COUNT: '64',
      BUFFER_SIZE: '2048',
      TCP_CASES: 'node:net echo,ferrings native tcp echo,ferrings tcp facade echo',
      SYSCALL_REQUESTS: '8',
      SYSCALL_CONCURRENCY: '2',
      SYSCALL_CASES: 'node-http,ferrings-http,node-tcp,ferrings-native-tcp',
      REPORT_PATH: installedBenchmarkReportPath
    }
  });
  const installedBenchmarkReport = JSON.parse(
    fs.readFileSync(installedBenchmarkReportPath, 'utf8')
  );
  assert.equal(installedBenchmarkReport.mode, 'quick-benchmark');
  assert.equal(installedBenchmarkReport.status, 'passed');
  assert.equal(typeof installedBenchmarkReport.capabilities.ioUringAvailable, 'boolean');
  assert.equal(installedBenchmarkReport.results.length, 3);

  const installedHttp = installedBenchmarkReport.results.find(
    (entry) => entry.script === 'compare.js'
  );
  assert.equal(installedHttp.status, 'passed');
  assert.equal(installedHttp.report.mode, 'http-fixed-response');
  const installedFerringsHttp = installedHttp.report.results.find(
    (entry) => entry.caseName === 'ferrings'
  );
  assert.equal(installedFerringsHttp.result.serverInfo.recvCopyBytes, 0);
  assert.equal(typeof installedFerringsHttp.result.serverInfo.fixedSendBufferMisses, 'number');

  const installedTcp = installedBenchmarkReport.results.find(
    (entry) => entry.script === 'tcp-echo.js'
  );
  assert.equal(installedTcp.status, 'passed');
  assert.equal(installedTcp.report.mode, 'tcp-echo-matrix');
  const installedFerringsNativeTcp = installedTcp.report.results.find(
    (entry) => entry.caseName === 'ferrings native tcp echo'
  );
  assert.ok(installedFerringsNativeTcp.result.serverInfo.recvCopyBytes > 0);
  assert.equal(
    typeof installedFerringsNativeTcp.result.serverInfo.fixedSendBufferMisses,
    'number'
  );
  const installedFerringsFacadeTcp = installedTcp.report.results.find(
    (entry) => entry.caseName === 'ferrings tcp facade echo'
  );
  assert.ok(installedFerringsFacadeTcp.result.serverInfo.recvCopyBytes > 0);
  assert.equal(
    typeof installedFerringsFacadeTcp.result.serverInfo.fixedSendBufferMisses,
    'number'
  );
  const installedSyscalls = installedBenchmarkReport.results.find(
    (entry) => entry.script === 'syscalls.js'
  );
  assert.ok(['passed', 'skipped'].includes(installedSyscalls.status));

  console.log('package install smoke ok');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

function packNativePackage(packDir, nativePackageDir) {
  for (const fileName of [
    'package.json',
    'ferrings.linux-x64-gnu.node',
    'LICENSE-APACHE',
    'LICENSE-MIT'
  ]) {
    const source =
      fileName === 'package.json'
        ? path.join(repoRoot, 'npm', 'linux-x64-gnu', fileName)
        : path.join(repoRoot, fileName);
    assert.equal(fs.existsSync(source), true, `${source} is missing`);
    fs.copyFileSync(source, path.join(nativePackageDir, fileName));
  }

  const pack = run('npm', ['pack', nativePackageDir, '--pack-destination', packDir, '--json']);
  const [packed] = JSON.parse(pack.stdout);
  assert.equal(packed.name, '@avifen/ferrings-linux-x64-gnu');
  const packedFiles = new Set(packed.files.map((file) => file.path));
  assert.equal(packedFiles.has('ferrings.linux-x64-gnu.node'), true);
  assert.equal(packedFiles.has('LICENSE-APACHE'), true);
  assert.equal(packedFiles.has('LICENSE-MIT'), true);
  return path.join(packDir, packed.filename);
}

function assertInstalledTypeSurface(appDir) {
  const consumerPath = path.join(appDir, 'consumer-types.ts');
  const tsconfigPath = path.join(appDir, 'tsconfig.consumer.json');
  const esmConsumerPath = path.join(appDir, 'consumer-esm.mts');
  const esmTsconfigPath = path.join(appDir, 'tsconfig.consumer-esm.json');
  fs.writeFileSync(
    consumerPath,
    `
      import {
        UringTcpServer,
        createTcpServer,
        createTlsServer,
        capabilities,
        type IoUringTcpConnection,
        type IoUringTlsServerOptions,
        type ServerInfo,
        type TcpEvent,
        type TcpServerOptions
      } from '@avifen/ferrings';
      import {
        UringHttpServer,
        zcrxProbe,
        type Capabilities,
        type ServerOptions,
        type ZcrxProbe
      } from '@avifen/ferrings/native';
      import type { TcpSend } from '@avifen/ferrings/native.js';
      import createTcpTransportExports, {
        type TcpTransportExports
      } from '@avifen/ferrings/tcp-transport';
      import {
        runZcrxHardwareSmoke,
        type ZcrxSmokeReport
      } from '@avifen/ferrings/zcrx-smoke';

      const tcpOptions: TcpServerOptions = {
        host: '127.0.0.1',
        port: 0,
        queueDepth: 64,
        bufferCount: 512,
        bufferSize: 2048,
        useRecvBundle: true,
        useZeroCopySend: true
      };

      const facade = createTcpServer(tcpOptions, (connection: IoUringTcpConnection) => {
        const wrote: boolean = connection.write(Buffer.from('typed'));
        void wrote;
      });
      facade.listen((info: ServerInfo) => {
        const backend: string = info.backend;
        void backend;
      });

      const tlsOptions: IoUringTlsServerOptions = {
        key: Buffer.from('key'),
        cert: Buffer.from('cert'),
        host: '127.0.0.1',
        port: 0,
        tcp: { useZeroCopySend: true }
      };
      const tlsFacade = createTlsServer(tlsOptions, (connection) => {
        connection.write('typed-secure');
      });
      void tlsFacade;

      const raw = new UringTcpServer(tcpOptions);
      const rawInfo: ServerInfo = raw.start((event: TcpEvent) => {
        if (event.data) {
          const send: TcpSend = { connectionId: event.connectionId, data: event.data };
          raw.sendBatch([send]);
        }
      });
      void rawInfo;

      const httpOptions: ServerOptions = { responseBody: 'ok' };
      const http = new UringHttpServer(httpOptions);
      const httpInfo: ServerInfo | null = http.info();
      void httpInfo;

      const caps: Capabilities = capabilities();
      const ready: boolean = caps.ioUringAvailable;
      const probe: ZcrxProbe = zcrxProbe({ interfaceName: 'lo' });
      const transportFactory: (server: typeof UringTcpServer) => TcpTransportExports =
        createTcpTransportExports;
      const smokeReportPromise: Promise<ZcrxSmokeReport> = runZcrxHardwareSmoke({
        selfTest: true,
        timeoutMs: 1000
      });
      void ready;
      void probe;
      void transportFactory;
      void smokeReportPromise;
    `,
    'utf8'
  );
  fs.writeFileSync(
    tsconfigPath,
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2023',
          module: 'Node16',
          moduleResolution: 'Node16',
          strict: true,
          noEmit: true,
          types: ['node'],
          typeRoots: [path.join(repoRoot, 'node_modules', '@types')],
          skipLibCheck: false,
          forceConsistentCasingInFileNames: true
        },
        files: [consumerPath]
      },
      null,
      2
    )}\n`
  );

  run(path.join(repoRoot, 'node_modules', '.bin', 'tsc'), ['-p', tsconfigPath], {
    cwd: appDir
  });

  fs.writeFileSync(
    esmConsumerPath,
    `
      import ferrings, {
        UringTcpServer,
        createTcpServer,
        createTlsServer,
        capabilities,
        type IoUringTcpConnection,
        type IoUringTlsServerOptions,
        type ServerInfo,
        type TcpEvent,
        type TcpServerOptions
      } from '@avifen/ferrings';
      import native, {
        UringHttpServer,
        zcrxProbe,
        type Capabilities,
        type ServerOptions,
        type ZcrxProbe
      } from '@avifen/ferrings/native';
      import nativeJs, { type TcpSend } from '@avifen/ferrings/native.js';
      import createTcpTransportExports, {
        type TcpTransportExports
      } from '@avifen/ferrings/tcp-transport';
      import zcrxSmoke, {
        runZcrxHardwareSmoke,
        type ZcrxSmokeReport
      } from '@avifen/ferrings/zcrx-smoke';

      const tcpOptions: TcpServerOptions = { host: '127.0.0.1', port: 0 };
      const facade = createTcpServer(tcpOptions, (connection: IoUringTcpConnection) => {
        connection.write(Buffer.from('esm-types'));
      });
      const maybeInfo: ServerInfo | null = facade.info();
      void maybeInfo;

      const tlsOptions: IoUringTlsServerOptions = {
        key: Buffer.from('key'),
        cert: Buffer.from('cert'),
        host: '127.0.0.1',
        port: 0
      };
      const tlsFacade = createTlsServer(tlsOptions, (connection) => {
        connection.write('esm-secure');
      });
      void tlsFacade;

      const raw = new UringTcpServer(tcpOptions);
      const rawInfo: ServerInfo = raw.start((event: TcpEvent) => {
        if (event.data) {
          const send: TcpSend = { connectionId: event.connectionId, data: event.data };
          raw.sendBatch([send]);
        }
      });
      void rawInfo;

      const httpOptions: ServerOptions = { responseBody: 'ok' };
      const http = new UringHttpServer(httpOptions);
      const httpInfo: ServerInfo | null = http.info();
      void httpInfo;

      const caps: Capabilities = capabilities();
      const nativeCaps: Capabilities = native.capabilities();
      const ready: boolean = caps.ioUringAvailable && nativeCaps.ioUringAvailable;
      const probe: ZcrxProbe = zcrxProbe({ interfaceName: 'lo' });
      const defaultCreateTcpServer: typeof createTcpServer = ferrings.createTcpServer;
      const defaultCreateTlsServer: typeof createTlsServer = ferrings.createTlsServer;
      const defaultNativeProbe: typeof zcrxProbe = native.zcrxProbe;
      const defaultNativeJsProbe: typeof zcrxProbe = nativeJs.zcrxProbe;
      const transportFactory: (server: typeof UringTcpServer) => TcpTransportExports =
        createTcpTransportExports;
      const smokeReportPromise: Promise<ZcrxSmokeReport> = runZcrxHardwareSmoke({
        selfTest: true,
        timeoutMs: 1000
      });
      const defaultSmoke: typeof runZcrxHardwareSmoke = zcrxSmoke.runZcrxHardwareSmoke;
      void ready;
      void probe;
      void defaultCreateTcpServer;
      void defaultCreateTlsServer;
      void defaultNativeProbe;
      void defaultNativeJsProbe;
      void transportFactory;
      void smokeReportPromise;
      void defaultSmoke;
    `,
    'utf8'
  );
  fs.writeFileSync(
    esmTsconfigPath,
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          types: ['node'],
          typeRoots: [path.join(repoRoot, 'node_modules', '@types')],
          skipLibCheck: false,
          forceConsistentCasingInFileNames: true
        },
        files: [esmConsumerPath]
      },
      null,
      2
    )}\n`
  );

  run(path.join(repoRoot, 'node_modules', '.bin', 'tsc'), ['-p', esmTsconfigPath], {
    cwd: appDir
  });
}
