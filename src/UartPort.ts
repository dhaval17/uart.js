/**
 * @file UartPort.ts
 * @description High-level wrapper class around serialport providing Promise-based operations,
 * event-driven line parsing, safe port opening/closing, write-draining, and timeout handling.
 */

import { EventEmitter } from 'events';
import { StringDecoder } from 'string_decoder';
import { SerialPort } from 'serialport';
import { UartConfig, WriteOptions, ReadOptions } from './types';

/** Maximum length of an unterminated line kept in memory before it is discarded. */
const MAX_LINE_BUFFER = 64 * 1024;

/** A pending `readLine()` call waiting for its delimiter. */
interface LineWaiter {
  delimiter: string;
  resolve: (line: string) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | null;
}

/**
 * `UartPort` encapsulates serial hardware interaction into a clean, event-driven,
 * and Promise-based interface.
 * 
 * Events emitted:
 * - `'open'`: Emitted when serial port connection opens successfully.
 * - `'close'`: Emitted when serial port connection closes.
 * - `'data'` `(buffer: Buffer)`: Emitted when raw binary data is received from port.
 * - `'line'` `(line: string)`: Emitted when a complete line terminated by `lineDelimiter` is parsed.
 * - `'error'` `(err: Error)`: Emitted when a serial error or device fault occurs.
 */
export class UartPort extends EventEmitter {
  /** Complete normalized configuration object with sensible defaults applied. */
  private config: Required<Omit<UartConfig, 'binding'>> & { binding?: any };

  /** Active underlying SerialPort instance, or `null` if port is currently closed. */
  private port: SerialPort | null = null;

  /** In-flight `open()` operation, shared by concurrent callers. */
  private opening: Promise<void> | null = null;

  /** Decodes incoming bytes to text without splitting multi-byte UTF-8 characters across chunks. */
  private decoder = new StringDecoder('utf8');

  /** Internal buffer accumulating incoming data stream to extract complete lines. */
  private lineBuffer: string = '';

  /** Delimiter character used to split incoming data into `'line'` events (defaults to '\n'). */
  private lineDelimiter: string = '\n';

  /** Text received while `readLine()` calls were pending and not yet consumed by one. */
  private readLineBuffer: string = '';

  /** Pending `readLine()` calls, served in call order. */
  private lineWaiters: LineWaiter[] = [];

  /**
   * Constructs a new `UartPort` instance with the provided configuration.
   * 
   * @param config - Serial port configuration options (path, baud rate, framing parameters).
   * 
   * @example
   * ```typescript
   * const uart = new UartPort({ path: '/dev/ttyUSB0', baudRate: 115200 });
   * uart.on('line', line => console.log('Line:', line));
   * await uart.open();
   * ```
   */
  constructor(config: UartConfig) {
    super();
    
    // Apply default values for any optional parameters omitted by user
    this.config = {
      path: config.path,
      baudRate: config.baudRate ?? 115200,
      dataBits: config.dataBits ?? 8,
      stopBits: config.stopBits ?? 1,
      parity: config.parity ?? 'none',
      autoOpen: config.autoOpen ?? false,
      rtscts: config.rtscts ?? false,
      xon: config.xon ?? false,
      xoff: config.xoff ?? false,
      xany: config.xany ?? false,
      hupcl: config.hupcl ?? true,
      binding: config.binding,
    };

    // If autoOpen is set to true, initiate non-blocking port opening immediately
    if (this.config.autoOpen) {
      this.open().catch((err) => {
        // Emit error event asynchronously if autoOpen fails
        this.emit('error', err);
      });
    }
  }

  /**
   * Retrieves a read-only snapshot of current port configuration settings.
   * 
   * @returns Copy of configuration object.
   */
  public getConfig(): Readonly<UartConfig> {
    return { ...this.config };
  }

  /**
   * Checks whether the underlying serial port connection is open and active.
   * 
   * @returns `true` if port is open, `false` otherwise.
   */
  public isOpen(): boolean {
    return this.port !== null && this.port.isOpen;
  }

  /**
   * Direct access to the raw underlying `SerialPort` instance from the `serialport` package.
   * Useful when low-level pin signaling (DTR, RTS) or custom bindings are required.
   * 
   * @returns Active `SerialPort` instance or `null` if closed.
   */
  public getUnderlyingPort(): SerialPort | null {
    return this.port;
  }

  /**
   * Sets custom character sequence used to segment incoming stream data into `'line'` events.
   * 
   * @param delimiter - String sequence defining end-of-line (default is `'\n'`).
   */
  public setLineDelimiter(delimiter: string): void {
    this.lineDelimiter = delimiter;
  }

  /**
   * Asynchronously opens the serial port connection.
   * 
   * Attaches event listeners for raw data streaming, error handling, and line parsing.
   * Resolves when the connection is established; rejects if opening fails (e.g. port locked or missing).
   * Concurrent calls while an open is in progress share the same operation.
   * 
   * @returns Promise resolving when port is open.
   */
  public open(): Promise<void> {
    // If port is already open, resolve immediately to avoid redundant re-opening
    if (this.isOpen()) return Promise.resolve();

    // If an open is already in progress (e.g. autoOpen), reuse it instead of creating a second port
    if (this.opening) return this.opening;

    const opening = new Promise<void>((resolve, reject) => {
      // Instantiate new SerialPort object with configured parameters
      const port = new SerialPort({
        path: this.config.path,
        baudRate: this.config.baudRate,
        dataBits: this.config.dataBits,
        stopBits: this.config.stopBits,
        parity: this.config.parity,
        rtscts: this.config.rtscts,
        xon: this.config.xon,
        xoff: this.config.xoff,
        xany: this.config.xany,
        hupcl: this.config.hupcl,
        ...(this.config.binding ? { binding: this.config.binding } : {}),
        autoOpen: false, // Explicit control over open timing
      });
      this.port = port;
      this.resetRxState();

      // Handle raw binary data received from hardware port
      port.on('data', (data: Buffer) => this.handleData(data));

      // Forward underlying serial port error events to UartPort listeners
      port.on('error', (err: Error) => {
        this.rejectLineWaiters(err);
        this.emit('error', err);
      });

      // Handle both requested closes and unexpected ones (e.g. device unplugged)
      port.on('close', () => this.handlePortClosed(port));

      // Initiate hardware port opening
      port.open((err) => {
        if (err) {
          port.removeAllListeners();
          port.on('error', () => undefined);
          if (this.port === port) this.port = null;
          reject(err);
        } else {
          this.emit('open');
          resolve();
        }
      });
    });

    this.opening = opening;
    const clear = () => {
      if (this.opening === opening) this.opening = null;
    };
    opening.then(clear, clear);
    return opening;
  }

  /**
   * Asynchronously closes the serial port connection.
   * 
   * Clears internal line buffer state, rejects pending `readLine()` calls,
   * and releases the OS file handle. Waits for an in-progress `open()` first.
   * 
   * @returns Promise resolving when port is closed.
   */
  public async close(): Promise<void> {
    if (this.opening) {
      await this.opening.catch(() => undefined);
    }

    const port = this.port;
    // If port is already closed or uninstantiated, resolve immediately
    if (!port || !port.isOpen) {
      if (port) this.handlePortClosed(port, false);
      return;
    }

    await new Promise<void>((resolve, reject) => {
      port.close((err) => {
        if (err) {
          reject(err);
        } else {
          this.handlePortClosed(port);
          resolve();
        }
      });
    });
  }

  /**
   * Feeds a received chunk to `'data'` listeners, the line parser and pending `readLine()` calls.
   */
  private handleData(data: Buffer): void {
    // Emit raw data event for consumers interested in raw buffers
    this.emit('data', data);

    const text = this.decoder.write(data);
    if (text.length === 0) return;

    // Line events: always track lines so a listener attached later never starts mid-line
    this.lineBuffer += text;
    const lines = this.lineBuffer.split(this.lineDelimiter);
    // Retain incomplete trailing snippet back in buffer for next chunk
    this.lineBuffer = lines.pop() ?? '';
    if (this.lineBuffer.length > MAX_LINE_BUFFER) {
      // Unterminated stream (e.g. binary data): drop it rather than grow without bound
      this.lineBuffer = '';
    }
    // Emit completed line strings (strip trailing carriage return '\r' if present)
    for (const line of lines) {
      this.emit('line', line.replace(/\r$/, ''));
    }

    // readLine(): only buffer text while someone is waiting for it
    if (this.lineWaiters.length > 0) {
      this.readLineBuffer += text;
      this.serviceLineWaiters();
    }
  }

  /** Resolves pending `readLine()` calls, in order, from text already received. */
  private serviceLineWaiters(): void {
    while (this.lineWaiters.length > 0) {
      const waiter = this.lineWaiters[0];
      const idx = this.readLineBuffer.indexOf(waiter.delimiter);
      if (idx === -1) {
        if (this.readLineBuffer.length > MAX_LINE_BUFFER) {
          this.readLineBuffer = this.readLineBuffer.slice(-MAX_LINE_BUFFER);
        }
        return;
      }
      const line = this.readLineBuffer.slice(0, idx).replace(/\r$/, '');
      // Keep anything after the delimiter for the next readLine() call
      this.readLineBuffer = this.readLineBuffer.slice(idx + waiter.delimiter.length);
      this.lineWaiters.shift();
      if (waiter.timer) clearTimeout(waiter.timer);
      if (this.lineWaiters.length === 0) {
        // Nobody is reading now, so later text is not buffered. Keep only complete lines:
        // a partial one would otherwise be joined to unrelated text by the next call.
        const lastDelim = this.readLineBuffer.lastIndexOf(waiter.delimiter);
        this.readLineBuffer =
          lastDelim === -1 ? '' : this.readLineBuffer.slice(0, lastDelim + waiter.delimiter.length);
      }
      waiter.resolve(line);
    }
  }

  /** Rejects every pending `readLine()` call. */
  private rejectLineWaiters(err: Error): void {
    const waiters = this.lineWaiters;
    this.lineWaiters = [];
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }

  /** Clears all buffered receive state. */
  private resetRxState(): void {
    this.decoder = new StringDecoder('utf8');
    this.lineBuffer = '';
    this.readLineBuffer = '';
  }

  /**
   * Releases state tied to `port` once it has closed. Idempotent, and ignores ports
   * that are no longer the active one.
   */
  private handlePortClosed(port: SerialPort, emitClose = true): void {
    if (this.port !== port) return;
    this.port = null;
    port.removeAllListeners();
    port.on('error', () => undefined); // a late error from a released port must not crash the process
    this.resetRxState();
    this.rejectLineWaiters(new Error(`Serial port ${this.config.path} closed.`));
    if (emitClose) this.emit('close');
  }

  /**
   * Writes data (string, Buffer, or Uint8Array) to the serial port.
   * 
   * Options allow enforcing write buffer draining and operation timeout enforcement.
   * Note: a timeout rejects the Promise but cannot cancel bytes already handed to the OS.
   * 
   * @param data - Payload to send to serial device.
   * @param options - Optional writing options (encoding, drain flag, timeoutMs).
   * @returns Promise resolving to total number of bytes written.
   * 
   * @example
   * ```typescript
   * await uart.write('AT+RST\r\n', { drain: true, timeoutMs: 2000 });
   * ```
   */
  public write(
    data: string | Buffer | Uint8Array,
    options?: WriteOptions
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const port = this.port;
      // Check if port is open before attempting write operation
      if (!port || !port.isOpen) {
        reject(new Error(`Cannot write: Serial port ${this.config.path} is not open.`));
        return;
      }

      const encoding = options?.encoding ?? 'utf8';
      const shouldDrain = options?.drain ?? true;
      const timeoutMs = options?.timeoutMs;

      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = (err: Error | null, bytes = 0) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) reject(err);
        else resolve(bytes);
      };

      // Setup write timeout timer if specified
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          finish(new Error(`Write operation timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      }

      // Standardize input payload to Buffer format
      const payload = typeof data === 'string' ? Buffer.from(data, encoding) : Buffer.from(data);
      const bytesToWrite = payload.length;

      // Initiate serial port write
      port.write(payload, (err) => {
        if (err) {
          finish(err);
          return;
        }
        if (settled) return; // timed out already: skip the drain

        // If drain option is enabled, wait until transmission finishes physically
        if (shouldDrain && port.isOpen) {
          port.drain((drainErr) => finish(drainErr ?? null, bytesToWrite));
        } else {
          finish(null, bytesToWrite);
        }
      });
    });
  }

  /**
   * Reads next incoming data chunk asynchronously with configurable timeout.
   * 
   * Suspends execution until new data arrives, the timeout expires, an error occurs,
   * or the port closes. A `timeoutMs` of 0 waits without a time limit.
   * 
   * @param options - Timeout in milliseconds OR ReadOptions configuration object.
   * @returns Promise resolving to Buffer (if encoding is omitted) or string (if encoding is specified).
   * 
   * @example
   * ```typescript
   * const chunk = await uart.read({ timeoutMs: 3000, encoding: 'utf8' });
   * ```
   */
  public read(options?: ReadOptions | number): Promise<Buffer | string> {
    // Normalize options parameter when passed as number vs object
    const opts: ReadOptions = typeof options === 'number' ? { timeoutMs: options } : options ?? {};
    const timeoutMs = opts.timeoutMs ?? 5000;

    return new Promise((resolve, reject) => {
      if (!this.isOpen()) {
        reject(new Error(`Cannot read: Serial port ${this.config.path} is not open.`));
        return;
      }

      let timer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this.removeListener('data', onData);
        this.removeListener('error', onError);
        this.removeListener('close', onClose);
      };

      // Callback invoked when data arrives on port
      const onData = (data: Buffer) => {
        cleanup();
        resolve(opts.encoding ? data.toString(opts.encoding) : data);
      };

      // Callback invoked if port encounters error while waiting for data
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };

      // Callback invoked if the port closes while waiting for data
      const onClose = () => {
        cleanup();
        reject(new Error(`Cannot read: Serial port ${this.config.path} closed.`));
      };

      // Start timeout watchdog
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`Read timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      }

      this.on('data', onData);
      this.on('error', onError);
      this.on('close', onClose);
    });
  }

  /**
   * Reads a single line of text terminated by `delimiter` asynchronously.
   * 
   * Complete lines received after the delimiter are kept for the next `readLine()` call,
   * so several lines arriving in one chunk are each returned in turn. Concurrent calls
   * are served in call order. Text that arrives while no `readLine()` is pending is
   * not buffered (use the `'line'` event for that).
   * 
   * @param delimiter - End-of-line delimiter (defaults to the configured line delimiter, '\n').
   * @param timeoutMs - Maximum duration to wait for line completion in milliseconds (default: 5000ms; 0 waits without a limit).
   * @returns Promise resolving to decoded line string (excluding trailing carriage return).
   * 
   * @example
   * ```typescript
   * const line = await uart.readLine('\n', 3000);
   * console.log('Response line:', line);
   * ```
   */
  public readLine(delimiter?: string, timeoutMs: number = 5000): Promise<string> {
    const lineDelim = delimiter ?? this.lineDelimiter;

    return new Promise((resolve, reject) => {
      if (!this.isOpen()) {
        reject(new Error(`Cannot readLine: Serial port ${this.config.path} is not open.`));
        return;
      }
      if (lineDelim.length === 0) {
        reject(new Error('readLine delimiter must not be empty.'));
        return;
      }

      const waiter: LineWaiter = { delimiter: lineDelim, resolve, reject, timer: null };

      // Start line read timeout timer
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const idx = this.lineWaiters.indexOf(waiter);
          if (idx !== -1) this.lineWaiters.splice(idx, 1);
          if (this.lineWaiters.length === 0) this.readLineBuffer = '';
          reject(new Error(`readLine timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
      }

      this.lineWaiters.push(waiter);
      // A line may already be waiting from a previous chunk
      this.serviceLineWaiters();
    });
  }

  /**
   * Flushes both receive and transmit hardware buffers on the serial device.
   * Discards unread incoming data and unsent outgoing data.
   * 
   * @returns Promise resolving when flush operation completes.
   */
  public flush(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.isOpen() || !this.port) {
        reject(new Error(`Cannot flush: Serial port ${this.config.path} is not open.`));
        return;
      }
      this.port.flush((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  /**
   * Waits until all pending transmit data has been physically sent out the serial port interface.
   * 
   * @returns Promise resolving when transmit buffer is drained.
   */
  public drain(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.isOpen() || !this.port) {
        reject(new Error(`Cannot drain: Serial port ${this.config.path} is not open.`));
        return;
      }
      this.port.drain((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
}
