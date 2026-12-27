import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';

export function codexAppServerEnvironment(environment = process.env) {
  const tmpdir = environment.CODECK_CODEX_TMPDIR;
  if (!tmpdir) return environment;
  return { ...environment, TMPDIR: tmpdir, TMP: tmpdir, TEMP: tmpdir };
}

function responseError(error) {
  if (typeof error === 'string') return new Error(error);
  const message = error?.message || 'Codex app-server request failed';
  const result = new Error(message);
  if (error?.code != null) result.code = error.code;
  if (error?.data != null) result.data = error.data;
  return result;
}

const DEFAULT_INIT_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export class CodexAppServer extends EventEmitter {
  constructor({ spawnProcess, env, initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    super();
    this.spawnProcess = spawnProcess || (() => spawn('codex', ['app-server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: codexAppServerEnvironment(env || process.env),
    }));
    this.initTimeoutMs = Number.isFinite(initTimeoutMs) && initTimeoutMs > 0 ? initTimeoutMs : DEFAULT_INIT_TIMEOUT_MS;
    this.requestTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0 ? requestTimeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
    this.process = null;
    this.ready = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuffer = '';
    this.closed = false;
  }

  async request(method, params = {}, { signal, timeoutMs } = {}) {
    if (this.closed) throw new Error('Codex app-server is closed');
    signal?.throwIfAborted();
    if (!signal) {
      await this.#ensureReady();
    } else {
      let abort;
      try {
        await Promise.race([this.#ensureReady(), new Promise((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        })]);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }
    signal?.throwIfAborted();
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : this.requestTimeoutMs;
    return this.#sendRequest(method, params, { signal, timeoutMs: effectiveTimeoutMs, killOnTimeout: true });
  }

  async respond(id, result) {
    if (!this.process || this.process.stdin?.destroyed) throw new Error('Codex app-server is not running');
    this.#write({ id, result });
  }

  async respondError(id, code, message) {
    if (!this.process || this.process.stdin?.destroyed) throw new Error('Codex app-server is not running');
    this.#write({ id, error: { code, message } });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const processHandle = this.process;
    this.process = null;
    this.ready = null;
    this.#rejectPending(new Error('Codex app-server was closed'));
    if (processHandle && !processHandle.killed) {
      processHandle.stdin?.end?.();
      processHandle.kill?.();
    }
  }

  #ensureProcess() {
    if (this.process) return;
    const processHandle = this.spawnProcess();
    if (!processHandle?.stdin || !processHandle?.stdout) {
      throw new Error('Unable to start Codex app-server: stdio is unavailable');
    }
    this.process = processHandle;
    this.stdoutBuffer = '';
    this.stdoutDecoder = new StringDecoder('utf8');
    this.stderrDecoder = new StringDecoder('utf8');
    processHandle.stdout.setEncoding?.('utf8');
    processHandle.stderr?.setEncoding?.('utf8');
    processHandle.stdout.on('data', (chunk) => {
      if (this.process !== processHandle) return;
      this.#consumeStdout(chunk);
    });
    processHandle.stderr?.on?.('data', (chunk) => {
      if (this.process !== processHandle) return;
      const text = Buffer.isBuffer(chunk) ? this.stderrDecoder.write(chunk) : String(chunk);
      if (text) this.emit('stderr', text);
    });
    processHandle.stdin.on?.('error', (error) => this.#handleExit(processHandle, error));
    processHandle.stdout.on?.('error', (error) => this.#handleExit(processHandle, error));
    processHandle.stderr?.on?.('error', (error) => this.#handleExit(processHandle, error));
    processHandle.once('error', (error) => this.#handleExit(processHandle, error));
    processHandle.once('close', (code, signal) => {
      const suffix = signal ? ` (signal ${signal})` : '';
      this.#handleExit(processHandle, new Error(`Codex app-server exited with code ${code ?? 'unknown'}${suffix}`));
    });
  }

  #ensureReady() {
    if (this.ready) return this.ready;
    this.#ensureProcess();
    this.ready = this.#sendRequest('initialize', {
      clientInfo: { name: 'codeck', title: 'Codeck', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    }, { timeoutMs: this.initTimeoutMs, killOnTimeout: true }).then((result) => {
      this.#write({ method: 'initialized', params: {} });
      return result;
    }).catch((error) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  #sendRequest(method, params, { signal = null, timeoutMs = 0, killOnTimeout = false } = {}) {
    const id = this.nextId;
    this.nextId += 1;
    const key = String(id);
    const processHandle = this.process;
    let abort;
    const result = new Promise((resolve, reject) => {
      const entry = { resolve, reject, method, timer: null };
      this.pending.set(key, entry);
      if (signal) {
        abort = () => {
          clearTimeout(entry.timer);
          this.pending.delete(key);
          reject(signal.reason);
        };
        signal.addEventListener('abort', abort, { once: true });
      }
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          entry.timer = null;
          if (!this.pending.has(key)) return;
          const timeoutError = new Error(`Codex app-server ${method} timed out after ${timeoutMs}ms`);
          timeoutError.code = 'ETIMEDOUT';
          if (killOnTimeout && processHandle && this.process === processHandle) {
            this.#handleExit(processHandle, timeoutError);
          } else {
            this.pending.delete(key);
            reject(timeoutError);
          }
        }, timeoutMs);
      }
    }).finally(() => {
      if (abort) signal.removeEventListener('abort', abort);
    });
    try {
      this.#write({ id, method, params });
    } catch (error) {
      const pending = this.pending.get(key);
      clearTimeout(pending?.timer);
      this.pending.delete(key);
      pending?.reject(error);
    }
    return result;
  }

  #write(message) {
    if (!this.process || this.process.stdin?.destroyed) throw new Error('Codex app-server is not running');
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #consumeStdout(chunk) {
    this.stdoutBuffer += Buffer.isBuffer(chunk) ? this.stdoutDecoder.write(chunk) : String(chunk);
    while (true) {
      const newline = this.stdoutBuffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        this.emit('protocolError', new Error(`Invalid JSON from Codex app-server: ${error.message}`));
        continue;
      }
      this.#handleMessage(message);
    }
  }

  #handleMessage(message) {
    if (message.id != null && !message.method) {
      const pending = this.pending.get(String(message.id));
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(String(message.id));
      if (message.error) pending.reject(responseError(message.error));
      else pending.resolve(message.result);
      return;
    }
    if (message.id != null && message.method) {
      this.emit('serverRequest', message);
      return;
    }
    if (message.method) this.emit('notification', message);
  }

  #handleExit(processHandle, error) {
    if (this.process !== processHandle) return;
    this.process = null;
    this.ready = null;
    if (processHandle && !processHandle.killed) {
      try { processHandle.stdin?.end?.(); } catch {}
      try { processHandle.kill?.(); } catch {}
    }
    this.#rejectPending(error);
    if (!this.closed) this.emit('exit', error);
  }

  #rejectPending(error) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }
}
