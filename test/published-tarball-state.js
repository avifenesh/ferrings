'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const rootPackage = require(path.join(repoRoot, 'package.json'));
const script = path.join(repoRoot, 'scripts', 'check-published.js');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ferrings-published-tarball-'));
const preload = path.join(tmpDir, 'mock-spawn.js');

fs.writeFileSync(
  preload,
  `
    'use strict';

    const childProcess = require('node:child_process');
    const path = require('node:path');
    const originalSpawnSync = childProcess.spawnSync;
    const rootPackage = require(path.resolve(process.cwd(), 'package.json'));
    const missingNative = process.env.FERRINGS_TEST_MISSING_NATIVE_TARBALL === '1';
    const missingNativeExports = process.env.FERRINGS_TEST_MISSING_NATIVE_EXPORTS === '1';
    const rootNative = process.env.FERRINGS_TEST_ROOT_NATIVE_TARBALL === '1';

    const targets = [
      {
        package: '@avifen/ferrings-linux-x64-gnu',
        platform: 'linux-x64-gnu',
        main: 'ferrings.linux-x64-gnu.node',
        cpu: ['x64'],
        libc: ['glibc']
      },
      {
        package: '@avifen/ferrings-linux-x64-musl',
        platform: 'linux-x64-musl',
        main: 'ferrings.linux-x64-musl.node',
        cpu: ['x64'],
        libc: ['musl']
      },
      {
        package: '@avifen/ferrings-linux-arm64-gnu',
        platform: 'linux-arm64-gnu',
        main: 'ferrings.linux-arm64-gnu.node',
        cpu: ['arm64'],
        libc: ['glibc']
      },
      {
        package: '@avifen/ferrings-linux-arm64-musl',
        platform: 'linux-arm64-musl',
        main: 'ferrings.linux-arm64-musl.node',
        cpu: ['arm64'],
        libc: ['musl']
      }
    ];

    childProcess.spawnSync = function mockedSpawnSync(command, args = [], options = {}) {
      const commandArgs = args.map(String);
      if (command === 'npm' && commandArgs[0] === 'view') {
        return npmView(commandArgs.slice(1));
      }
      if (command === 'npm' && commandArgs[0] === 'pack') {
        return npmPack(commandArgs.slice(1));
      }
      return originalSpawnSync(command, args, options);
    };

    function npmView(args) {
      if (args[0] === rootPackage.name && args[1] === 'dist-tags') {
        return done(0, JSON.stringify({ latest: rootPackage.version }) + '\\n');
      }

      const spec = String(args[0]);
      const versionAt = spec.lastIndexOf('@');
      const name = versionAt > 0 ? spec.slice(0, versionAt) : spec;
      if (name === rootPackage.name) {
        return done(0, JSON.stringify(rootMetadata()) + '\\n');
      }

      const target = targets.find((entry) => entry.package === name);
      if (target) {
        return done(0, JSON.stringify(nativeMetadata(target)) + '\\n');
      }

      return done(1, '', 'not found\\n');
    }

    function npmPack(args) {
      const spec = String(args[0]);
      if (!spec.startsWith('https://registry.npmjs.org/')) {
        return done(1, '', 'name-based npm pack should not be used for published tarball verification\\n');
      }
      const name = spec.slice('https://registry.npmjs.org/'.length).split('/-/')[0];
      if (name === rootPackage.name) {
        return done(0, JSON.stringify([rootPack()]) + '\\n');
      }

      const target = targets.find((entry) => entry.package === name);
      if (target) {
        return done(0, JSON.stringify([nativePack(target)]) + '\\n');
      }

      return done(1, '', 'not found\\n');
    }

    function rootMetadata() {
      return {
        name: rootPackage.name,
        version: rootPackage.version,
        description: rootPackage.description,
        keywords: rootPackage.keywords,
        license: rootPackage.license,
        main: rootPackage.main,
        exports: rootPackage.exports,
        bin: rootPackage.bin,
        engines: rootPackage.engines,
        os: rootPackage.os,
        cpu: rootPackage.cpu,
        libc: rootPackage.libc,
        optionalDependencies: rootPackage.optionalDependencies,
        repository: rootPackage.repository,
        homepage: rootPackage.homepage,
        bugs: rootPackage.bugs,
        dist: dist(rootPackage.name)
      };
    }

    function nativeMetadata(target) {
      return {
        name: target.package,
        version: rootPackage.version,
        description: 'Native ferrings binding for ' + target.platform,
        keywords: rootPackage.keywords,
        license: rootPackage.license,
        main: target.main,
        exports: missingNativeExports ? undefined : {
          '.': './' + target.main,
          './package.json': './package.json'
        },
        engines: rootPackage.engines,
        os: ['linux'],
        cpu: target.cpu,
        libc: target.libc,
        repository: rootPackage.repository,
        homepage: rootPackage.homepage,
        bugs: rootPackage.bugs,
        dist: dist(target.package)
      };
    }

    function dist(packageName) {
      return {
        integrity: 'sha512-test',
        tarball: 'https://registry.npmjs.org/' + packageName + '/-/' + packageName.split('/').pop() + '-' + rootPackage.version + '.tgz',
        attestations: {
          url: 'https://registry.npmjs.org/-/npm/v1/attestations/ferrings',
          provenance: { predicateType: 'https://slsa.dev/provenance/v1' }
        },
        signatures: [{ keyid: 'SHA256:test', sig: 'signature' }]
      };
    }

    function rootPack() {
      const files = [
        'package.json',
        'README.md',
        'CHANGELOG.md',
        'CONTRIBUTING.md',
        'CODE_OF_CONDUCT.md',
        'SECURITY.md',
        'docs/production.md',
        'LICENSE-APACHE',
        'LICENSE-MIT',
        'index.js',
        'index.mjs',
        'index.d.ts',
        'index.d.mts',
        'native.js',
        'native.mjs',
        'native.d.ts',
        'native.d.mts',
        'tcp-transport.js',
        'tcp-transport.d.ts',
        'tcp-transport.d.mts',
        'zcrx-smoke.js',
        'zcrx-smoke.d.ts',
        'zcrx-smoke.d.mts',
        'bin/ferrings.js',
        'benchmark/compare.js',
        'benchmark/quick-benchmark.js',
        'benchmark/high-concurrency.js',
        'benchmark/syscalls.js',
        'benchmark/tcp-echo.js',
        'examples/http-fixed.js',
        'examples/tcp-echo.js'
      ];
      if (rootNative) {
        files.push('ferrings.linux-x64-gnu.node');
      }
      return {
        name: rootPackage.name,
        version: rootPackage.version,
        filename: 'ferrings.tgz',
        files: files.map((file) => ({ path: file }))
      };
    }

    function nativePack(target) {
      const files = ['package.json', 'LICENSE-APACHE', 'LICENSE-MIT'];
      if (!(missingNative && target.package === '@avifen/ferrings-linux-arm64-musl')) {
        files.push(target.main);
      }
      return {
        name: target.package,
        version: rootPackage.version,
        filename: target.package + '.tgz',
        files: files.map((file) => ({ path: file }))
      };
    }

    function done(status, stdout = '', stderr = '') {
      return {
        pid: 1,
        output: [null, stdout, stderr],
        stdout,
        stderr,
        status,
        signal: null,
        error: undefined
      };
    }
  `
);

try {
  const ok = runScenario();
  assert.equal(ok.status, 0, ok.stderr);
  const okReport = JSON.parse(ok.stdout);
  assert.equal(okReport.ok, true);
  assert.equal(okReport.verifyTarballs, true);
  assert.deepEqual(okReport.verifiedTarballs.sort(), [
    '@avifen/ferrings',
    '@avifen/ferrings-linux-arm64-gnu',
    '@avifen/ferrings-linux-arm64-musl',
    '@avifen/ferrings-linux-x64-gnu',
    '@avifen/ferrings-linux-x64-musl'
  ]);

  const rootNative = runScenario({ rootNative: true });
  assert.equal(rootNative.status, 1);
  const rootNativeReport = JSON.parse(rootNative.stdout);
  assert.equal(rootNativeReport.ok, false);
  assert.match(
    rootNativeReport.errors.join('\n'),
    /@avifen\/ferrings tarball unexpectedly includes native binary ferrings\.linux-x64-gnu\.node/
  );

  const missing = runScenario({ missingNative: true });
  assert.equal(missing.status, 1);
  const missingReport = JSON.parse(missing.stdout);
  assert.equal(missingReport.ok, false);
  assert.match(
    missingReport.errors.join('\n'),
    /@avifen\/ferrings-linux-arm64-musl tarball is missing ferrings\.linux-arm64-musl\.node/
  );

  const missingExports = runScenario({ missingNativeExports: true });
  assert.equal(missingExports.status, 1);
  const missingExportsReport = JSON.parse(missingExports.stdout);
  assert.equal(missingExportsReport.ok, false);
  assert.match(
    missingExportsReport.errors.join('\n'),
    /@avifen\/ferrings-linux-x64-gnu exports was undefined, expected/
  );

  console.log('published tarball state ok');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

function runScenario({ missingNative = false, missingNativeExports = false, rootNative = false } = {}) {
  return spawnSync(
    process.execPath,
    ['--require', preload, script, '--json', '--verify-tarballs'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        FERRINGS_TEST_MISSING_NATIVE_TARBALL: missingNative ? '1' : '0',
        FERRINGS_TEST_MISSING_NATIVE_EXPORTS: missingNativeExports ? '1' : '0',
        FERRINGS_TEST_ROOT_NATIVE_TARBALL: rootNative ? '1' : '0'
      },
      maxBuffer: 5 * 1024 * 1024
    }
  );
}
