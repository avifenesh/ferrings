'use strict';

const { EventEmitter } = require('node:events');
const tls = require('node:tls');
const { Duplex } = require('node:stream');

const TCP_OPTION_KEYS = new Set([
  'host',
  'port',
  'backlog',
  'queueDepth',
  'bufferCount',
  'bufferSize',
  'maxConnections',
  'idleTimeoutMs',
  'halfCloseTimeoutMs',
  'tcpNoDelay',
  'reusePort',
  'tcpDeferAcceptSeconds',
  'socketRecvBufferSize',
  'socketSendBufferSize',
  'commandQueueCapacity',
  'eventQueueCapacity',
  'eventBatchSize',
  'sendQueueCapacity',
  'useRegisteredSendBuffer',
  'useRecvBundle',
  'useZeroCopySend',
  'sendBufferCount',
  'sendBufferSize',
  'useZeroCopyReceive',
  'zcrxInterfaceName',
  'zcrxRxQueue',
  'zcrxRxBufferSize'
]);

const TLS_TRANSPORT_OPTION_KEYS = new Set(['tcp', 'transport']);

function createTcpTransportExports(UringTcpServer) {
  class IoUringTcpConnection extends EventEmitter {
    constructor(server, event) {
      super();
      Object.defineProperties(this, {
        id: {
          value: event.connectionId,
          enumerable: true
        },
        remoteAddress: {
          value: event.remoteAddress || event.remoteAddr,
          enumerable: true
        },
        remoteFamily: {
          value: event.remoteFamily,
          enumerable: true
        },
        remotePort: {
          value: event.remotePort,
          enumerable: true
        },
        destroyed: {
          value: false,
          writable: true,
          enumerable: true
        },
        _server: {
          value: server
        }
      });
    }

    write(data) {
      if (this.destroyed) return false;
      return this._server._send(this.id, toBuffer(data));
    }

    writev(chunks) {
      return this._writev(chunks, false);
    }

    endv(chunks) {
      return this._writev(chunks, true);
    }

    _writev(chunks, close) {
      if (this.destroyed) return false;
      if (!Array.isArray(chunks)) throw new TypeError('chunks must be an array');
      const native = this._server._native;
      const buffers = Array.from(chunks, toBuffer);
      // Reading an array element can invoke a getter that closed the connection.
      if (!native || native !== this._server._native || this.destroyed) return false;
      const accepted = native.sendv(this.id, buffers, close);
      if (accepted && close) this.destroyed = true;
      return accepted;
    }

    end(data) {
      if (this.destroyed) return false;
      if (data === undefined || data === null) {
        const accepted = this._server._closeConnection(this.id);
        if (accepted) this.destroyed = true;
        return accepted;
      }
      const accepted = this._server._sendAndClose(this.id, toBuffer(data));
      if (accepted) this.destroyed = true;
      return accepted;
    }

    destroy() {
      if (this.destroyed) return false;
      const accepted = this._server._closeConnection(this.id);
      if (accepted) this.destroyed = true;
      return accepted;
    }
  }

  class IoUringTcpTransportServer extends EventEmitter {
    constructor(options, connectionListener) {
      super();
      if (typeof options === 'function') {
        connectionListener = options;
        options = undefined;
      }
      if (options !== undefined && options !== null && !isPlainObject(options)) {
        throw new TypeError('options must be an object');
      }
      if (
        connectionListener !== undefined &&
        connectionListener !== null &&
        typeof connectionListener !== 'function'
      ) {
        throw new TypeError('connectionListener must be a function');
      }
      this._baseOptions = options ? { ...options } : {};
      this._native = null;
      this._connections = new Map();
      this._info = null;
      this._keepAlive = null;
      this._keepAliveRefed = true;
      this._closed = true;
      if (connectionListener) {
        this.on('connection', connectionListener);
      }
    }

    start(...args) {
      if (this._info) {
        throw new Error('server is already running');
      }
      const { options, callback } = parseStartArgs(this._baseOptions, args);
      return this._startWithOptions(options, callback);
    }

    listen(...args) {
      if (this._info) {
        throw new Error('server is already running');
      }
      const { options, callback } = parseListenArgs(this._baseOptions, args);
      this._startWithOptions(options, callback);
      return this;
    }

    _startWithOptions(options, callback) {
      if (this._info) {
        throw new Error('server is already running');
      }
      const native = new UringTcpServer(options);
      this._native = native;
      let info;
      try {
        info = native.startBatch((events) => {
          this._handleNativeEvents(native, events);
        });
      } catch (error) {
        this._native = null;
        this._info = null;
        this._closed = true;
        this._clearKeepAlive();
        if (native && typeof native.stop === 'function') {
          try {
            native.stop();
          } catch {}
        }
        throw error;
      }
      this._info = info;
      this._closed = false;
      this._ensureKeepAlive();
      try {
        if (callback) callback(info);
        if (this._native === native) this.emit('listening', info);
      } catch (error) {
        try {
          if (this._native === native) this.close();
        } catch (closeError) {
          attachCause(error, closeError);
        }
        throw error;
      }
      return info;
    }

    close(callback) {
      if (callback !== undefined && callback !== null && typeof callback !== 'function') {
        throw new TypeError('callback must be a function');
      }
      if (this._closed) {
        if (callback) callback();
        return this;
      }
      this._closed = true;
      const connections = [...this._connections.values()];
      this._connections.clear();
      const native = this._native;
      this._native = null;
      this._info = null;
      this._clearKeepAlive();

      let stopError;
      if (native) {
        try {
          native.stop();
        } catch (error) {
          stopError = error;
        }
      }

      let closeError = stopError;
      // A close listener may immediately start another server with recycled IDs.
      for (const connection of connections) connection.destroyed = true;
      for (const connection of connections) {
        try {
          connection.emit('close');
        } catch (error) {
          if (!closeError) closeError = error;
        }
      }

      if (callback) {
        try {
          callback();
        } catch (error) {
          if (!closeError) closeError = error;
        }
      }
      try {
        this.emit('close');
      } catch (error) {
        if (!closeError) closeError = error;
      }
      if (closeError) {
        throw closeError;
      }
      return this;
    }

    stop() {
      this.close();
    }

    info() {
      return this._native ? this._native.info() : null;
    }

    address() {
      const info = this.info() || this._info;
      if (!info) return null;
      return {
        address: info.host,
        family: info.host.includes(':') ? 'IPv6' : 'IPv4',
        port: info.port
      };
    }

    connections() {
      return [...this._connections.values()];
    }

    getConnections(callback) {
      if (typeof callback !== 'function') {
        throw new TypeError('callback must be a function');
      }
      process.nextTick(() => {
        callback(null, this._connectionCount());
      });
      return this;
    }

    sendBatch(sends) {
      const batch = normalizeBatchSends(sends, this);
      if (batch.hasDestroyedConnection) return false;
      return this._native ? this._native.sendBatch(batch.sends) : false;
    }

    sendBatchAndClose(sends) {
      const batch = normalizeBatchSends(sends, this);
      if (batch.hasDestroyedConnection) return false;
      if (!this._native) return false;
      const accepted = this._native.sendBatchAndClose(batch.sends);
      if (accepted) {
        for (const connection of batch.connections) {
          connection.destroyed = true;
        }
      }
      return accepted;
    }

    ref() {
      this._keepAliveRefed = true;
      if (this._keepAlive && typeof this._keepAlive.ref === 'function') {
        this._keepAlive.ref();
      }
      return this;
    }

    unref() {
      this._keepAliveRefed = false;
      if (this._keepAlive && typeof this._keepAlive.unref === 'function') {
        this._keepAlive.unref();
      }
      return this;
    }

    _handleEvent(native, event) {
      if (this._closed) return;
      const errors = [];

      if (event.eventType === 'connect') {
        const existingConnection = this._connections.get(event.connectionId);
        if (existingConnection) {
          this._connections.delete(existingConnection.id);
          existingConnection.destroyed = true;
          emitCapturing(errors, existingConnection, 'close');
          if (this._native === native) emitCapturing(errors, this, 'connectionClose', existingConnection);
          if (this._native !== native) return throwCaptured(errors);
        }
        const connection = new IoUringTcpConnection(this, event);
        this._connections.set(connection.id, connection);
        emitCapturing(errors, this, 'connection', connection);
        throwCaptured(errors);
        return;
      }

      const connection = this._connectionFor(event, errors);
      if (!connection || this._native !== native) return throwCaptured(errors);

      if (event.eventType === 'data') {
        emitCapturing(errors, connection, 'data', event.data);
        if (this._native === native) emitCapturing(errors, this, 'data', connection, event.data);
      } else if (event.eventType === 'close') {
        this._connections.delete(connection.id);
        connection.destroyed = true;
        emitCapturing(errors, connection, 'close');
        if (this._native === native) emitCapturing(errors, this, 'connectionClose', connection);
      }
      throwCaptured(errors);
    }

    _handleNativeEvents(native, events) {
      let firstError;
      for (const event of events) {
        // A listener can stop and restart us even in the middle of a batch.
        if (this._native !== native) break;
        try {
          this._handleEvent(native, event);
        } catch (error) {
          if (!firstError) firstError = error;
        }
      }
      if (firstError) {
        throw firstError;
      }
    }

    _connectionFor(event, errors) {
      let connection = this._connections.get(event.connectionId);
      if (!connection && event.eventType === 'data') {
        connection = new IoUringTcpConnection(this, event);
        this._connections.set(connection.id, connection);
        emitCapturing(errors, this, 'connection', connection);
      }
      return connection;
    }

    _send(connectionId, data) {
      return this._native ? this._native.send(connectionId, data) : false;
    }

    _sendAndClose(connectionId, data) {
      return this._native ? this._native.sendAndClose(connectionId, data) : false;
    }

    _closeConnection(connectionId) {
      return this._native ? this._native.closeConnection(connectionId) : false;
    }

    _connectionCount() {
      const info = this.info();
      return info ? info.activeConnections : this._connections.size;
    }

    _ensureKeepAlive() {
      if (this._keepAlive) return;
      this._keepAlive = setInterval(() => {}, 1 << 30);
      if (!this._keepAliveRefed && typeof this._keepAlive.unref === 'function') {
        this._keepAlive.unref();
      }
    }

    _clearKeepAlive() {
      if (!this._keepAlive) return;
      clearInterval(this._keepAlive);
      this._keepAlive = null;
    }
  }

  class IoUringTlsTransportServer extends EventEmitter {
    constructor(options, secureConnectionListener) {
      super();
      if (typeof options === 'function') {
        secureConnectionListener = options;
        options = undefined;
      }
      if (options !== undefined && options !== null && !isPlainObject(options)) {
        throw new TypeError('TLS server options must be an object');
      }
      if (
        secureConnectionListener !== undefined &&
        secureConnectionListener !== null &&
        typeof secureConnectionListener !== 'function'
      ) {
        throw new TypeError('secureConnectionListener must be a function');
      }

      const { tcpOptions, tlsOptions } = splitTlsServerOptions(options);
      this._tcpOptions = tcpOptions;
      this._tlsOptions = tlsOptions;
      this._tcpServer = null;
      this._tlsSockets = new Set();

      if (secureConnectionListener) {
        this.on('secureConnection', secureConnectionListener);
      }
    }

    start(...args) {
      if (this._tcpServer) {
        throw new Error('server is already running');
      }
      const { callback, args: tcpArgs } = extractTrailingCallback(args);
      return this._startTcpServer('start', tcpArgs, callback);
    }

    listen(...args) {
      if (this._tcpServer) {
        throw new Error('server is already running');
      }
      const { callback, args: tcpArgs } = extractTrailingCallback(args);
      this._startTcpServer('listen', tcpArgs, callback);
      return this;
    }

    close(callback) {
      if (callback !== undefined && callback !== null && typeof callback !== 'function') {
        throw new TypeError('callback must be a function');
      }
      if (!this._tcpServer) {
        if (callback) callback();
        return this;
      }

      const tcpServer = this._tcpServer;
      this._tcpServer = null;

      for (const socket of [...this._tlsSockets]) {
        socket.destroy();
      }
      this._tlsSockets.clear();
      tcpServer.close(callback);
      return this;
    }

    stop() {
      this.close();
    }

    info() {
      return this._tcpServer ? this._tcpServer.info() : null;
    }

    address() {
      return this._tcpServer ? this._tcpServer.address() : null;
    }

    connections() {
      return [...this._tlsSockets];
    }

    getConnections(callback) {
      if (typeof callback !== 'function') {
        throw new TypeError('callback must be a function');
      }
      process.nextTick(() => {
        callback(null, this._tlsSockets.size);
      });
      return this;
    }

    ref() {
      if (this._tcpServer) this._tcpServer.ref();
      return this;
    }

    unref() {
      if (this._tcpServer) this._tcpServer.unref();
      return this;
    }

    _startTcpServer(method, args, callback) {
      // Node's TLS server owns the shared context, handshake and certificate
      // checks. Only its secureConnection event reaches application code.
      const tlsServer = tls.createServer(this._tlsOptions);
      const tcpServer = new IoUringTcpTransportServer(this._tcpOptions, (connection) => {
        if (this._tcpServer !== tcpServer) return connection.destroy();
        tlsServer.emit('connection', new IoUringConnectionDuplex(connection));
      });
      tlsServer.on('tlsClientError', (error, socket) => {
        // A handshake timeout can report an error while the TCP stream is still open.
        socket.destroy();
        if (this._tcpServer === tcpServer) this.emit('tlsClientError', error, socket);
      });
      tlsServer.on('secureConnection', (socket) => {
        if (this._tcpServer !== tcpServer) return socket.destroy();
        this._tlsSockets.add(socket);
        socket.once('close', () => this._tlsSockets.delete(socket));
        socket.on('error', (error) => {
          if (this._tcpServer === tcpServer) this.emit('clientError', error, socket);
        });
        try {
          this.emit('secureConnection', socket);
        } catch (error) {
          socket.destroy(error);
          throw error;
        }
      });
      tcpServer.on('close', () => this.emit('close'));

      this._tcpServer = tcpServer;
      const startArgs = [...args, (info) => {
        if (callback) callback(info);
        if (this._tcpServer === tcpServer) this.emit('listening', info);
      }];

      try {
        const result = tcpServer[method](...startArgs);
        return method === 'start' ? result : this;
      } catch (error) {
        if (this._tcpServer === tcpServer) this._tcpServer = null;
        try {
          tcpServer.close();
        } catch (closeError) {
          attachCause(error, closeError);
        }
        throw error;
      }
    }
  }

  class IoUringConnectionDuplex extends Duplex {
    constructor(connection) {
      super({ allowHalfOpen: false });
      this._connection = connection;
      this.id = connection.id;
      this.remoteAddress = connection.remoteAddress;
      this.remoteFamily = connection.remoteFamily;
      this.remotePort = connection.remotePort;

      connection.on('data', (data) => {
        if (!this.destroyed) {
          this.push(data);
        }
      });
      connection.on('close', () => {
        if (!this.destroyed) {
          this.push(null);
          this.destroy();
        }
      });
    }

    _read() {}

    _write(chunk, _encoding, callback) {
      if (this.destroyed || this._connection.destroyed) {
        callback(new Error('connection is closed'));
        return;
      }
      try {
        const accepted = this._connection.write(toBuffer(chunk));
        if (accepted) {
          callback();
        } else {
          callback(new Error('native send queue rejected TLS data'));
        }
      } catch (error) {
        callback(error);
      }
    }

    _final(callback) {
      try {
        if (!this._connection.destroyed) {
          this._connection.end();
        }
        callback();
      } catch (error) {
        callback(error);
      }
    }

    _destroy(error, callback) {
      try {
        if (!this._connection.destroyed) {
          this._connection.destroy();
        }
        callback(error);
      } catch (closeError) {
        callback(error || closeError);
      }
    }
  }

  return {
    IoUringTcpConnection,
    IoUringTcpTransportServer,
    IoUringTlsTransportServer,
    createTcpServer(options, connectionListener) {
      return new IoUringTcpTransportServer(options, connectionListener);
    },
    createTlsServer(options, secureConnectionListener) {
      return new IoUringTlsTransportServer(options, secureConnectionListener);
    }
  };
}

function parseStartArgs(baseOptions, args) {
  const options = { ...baseOptions };
  const values = [...args];
  let callback;

  if (values.length > 2) {
    throw new TypeError('start accepts at most options and callback arguments');
  }
  if (values.length > 1) {
    callback = values.pop();
    if (callback !== undefined && callback !== null && typeof callback !== 'function') {
      throw new TypeError('callback must be a function');
    }
  } else if (typeof values[0] === 'function') {
    callback = values.pop();
  }

  if (values.length === 0 || values[0] === undefined || values[0] === null) {
    return { options: normalizeListenOptions(options), callback };
  }
  if (!isPlainObject(values[0])) {
    throw new TypeError('start options must be an object');
  }
  Object.assign(options, values[0]);
  return { options: normalizeListenOptions(options), callback };
}

function extractTrailingCallback(args) {
  const values = [...args];
  let callback;
  if (typeof values[values.length - 1] === 'function') {
    callback = values.pop();
  }
  return { args: values, callback };
}

function parseListenArgs(baseOptions, args) {
  const options = { ...baseOptions };
  let callback;
  const values = [...args];
  if (typeof values[values.length - 1] === 'function') {
    callback = values.pop();
  }
  if (values.length > 3) {
    throw new TypeError('listen accepts at most port, host, and backlog arguments');
  }
  if (values.length > 0 && values[0] !== null && typeof values[0] === 'object') {
    if (!isPlainObject(values[0])) {
      throw new TypeError('listen options must be an object');
    }
    if (values.length > 1) {
      throw new TypeError('listen options object cannot be combined with positional arguments');
    }
    Object.assign(options, values[0]);
    return { options: normalizeListenOptions(options), callback };
  }

  if (values.length > 0 && values[0] !== undefined && values[0] !== null) {
    options.port = normalizePort(values[0]);
  }
  if (values.length > 1 && values[1] !== undefined && values[1] !== null) {
    if (typeof values[1] === 'string') {
      options.host = values[1];
    } else if (values.length === 2) {
      options.backlog = normalizeBacklog(values[1]);
    } else {
      throw new TypeError('host must be a string');
    }
  }
  if (values.length > 2 && values[2] !== undefined && values[2] !== null) {
    options.backlog = normalizeBacklog(values[2]);
  }

  return { options: normalizeListenOptions(options), callback };
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function attachCause(error, cause) {
  if (!error || typeof error !== 'object' || error.cause !== undefined) return;
  try {
    error.cause = cause;
  } catch {}
}

function emitCapturing(errors, emitter, eventName, ...args) {
  try {
    emitter.emit(eventName, ...args);
  } catch (error) {
    errors.push(error);
  }
}

function throwCaptured(errors) {
  if (errors.length > 0) {
    throw errors[0];
  }
}

function normalizeListenOptions(options) {
  const normalized = { ...options };
  if (
    normalized.host !== undefined &&
    normalized.host !== null &&
    typeof normalized.host !== 'string'
  ) {
    throw new TypeError('host must be a string');
  }
  if (normalized.port !== undefined && normalized.port !== null) {
    normalized.port = normalizePort(normalized.port);
  }
  if (normalized.backlog !== undefined && normalized.backlog !== null) {
    normalized.backlog = normalizeBacklog(normalized.backlog);
  }
  return normalized;
}

function normalizePort(value) {
  const port = numberOption('port', value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError('port must be an integer between 0 and 65535');
  }
  return port;
}

function normalizeBacklog(value) {
  const backlog = numberOption('backlog', value);
  if (!Number.isInteger(backlog) || backlog < 1 || backlog > 0x7fffffff) {
    throw new RangeError('backlog must be an integer between 1 and 2147483647');
  }
  return backlog;
}

function numberOption(name, value) {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    return Number(value);
  }
  throw new TypeError(`${name} must be a number`);
}

function normalizeBatchSends(sends, server) {
  if (!Array.isArray(sends)) {
    throw new TypeError('sends must be an array');
  }

  const connections = [];
  let hasDestroyedConnection = false;
  const entries = sends.map((send) => {
    if (!isPlainObject(send)) {
      throw new TypeError('each send must be an object');
    }

    const connection = send.connection;
    if (connection !== undefined && connection !== null) {
      if (send.connectionId !== undefined && send.connectionId !== null) {
        throw new TypeError('send must include either connection or connectionId, not both');
      }
      if (typeof connection !== 'object' || connection._server !== server) {
        throw new TypeError('send connection must belong to this server');
      }
      if (connection.destroyed) {
        hasDestroyedConnection = true;
      }
    }
    const connectionId =
      send.connectionId !== undefined && send.connectionId !== null
        ? send.connectionId
        : connection && connection.id;
    if (!Number.isInteger(connectionId) || connectionId < 0 || connectionId > 0xffffffff) {
      throw new RangeError('send connectionId must be a uint32');
    }
    const trackedConnection = connection || server._connections.get(connectionId);
    if (trackedConnection && trackedConnection.destroyed) {
      hasDestroyedConnection = true;
    }
    if (trackedConnection) {
      connections.push(trackedConnection);
    }
    return {
      send,
      connectionId
    };
  });

  if (hasDestroyedConnection) {
    return {
      sends: [],
      connections,
      hasDestroyedConnection
    };
  }

  const normalized = entries.map(({ send, connectionId }) => {
    return {
      connectionId,
      data: toBuffer(send.data)
    };
  });

  return {
    sends: normalized,
    connections,
    hasDestroyedConnection
  };
}

function splitTlsServerOptions(options) {
  const tcpOptions = {};
  const tlsOptions = {};
  if (options === undefined || options === null) {
    return { tcpOptions, tlsOptions };
  }

  for (const [key, value] of Object.entries(options)) {
    if (TCP_OPTION_KEYS.has(key)) {
      tcpOptions[key] = value;
    } else if (!TLS_TRANSPORT_OPTION_KEYS.has(key)) {
      tlsOptions[key] = value;
    }
  }

  for (const key of TLS_TRANSPORT_OPTION_KEYS) {
    const nested = options[key];
    if (nested === undefined || nested === null) continue;
    if (!isPlainObject(nested)) {
      throw new TypeError(`${key} TLS transport options must be an object`);
    }
    Object.assign(tcpOptions, nested);
  }

  return { tcpOptions, tlsOptions };
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data);
  if (data instanceof Uint8Array) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError('data must be a Buffer, string, or Uint8Array');
}

module.exports = createTcpTransportExports;
