/**
 * @file capture.ts
 * @description Opens a serial port with given settings, records incoming bytes for a
 * time window, and always closes the port before resolving. Shared by the baud rate
 * analyzer and the framing detector.
 */

import { SerialPort } from 'serialport';
import { DataBits, Parity, StopBits } from './types';

/** Settings for one capture. */
export interface CaptureParams {
  path: string;
  baudRate: number;
  dataBits: DataBits;
  stopBits: StopBits;
  parity: Parity;
  /** Maximum time for the whole capture, covering port opening and sampling. */
  testTimeoutMs: number;
  /** Sampling window, started once the port is open. */
  sampleTimeoutMs: number;
  /** Stop early once this many bytes have arrived. Defaults to 4096. */
  maxBytes?: number;
  /** Called with the running byte count as data arrives. */
  onBytes?: (count: number) => void;
  /** Custom serialport binding (e.g. `@serialport/binding-mock`). */
  binding?: any;
}

/**
 * Captures incoming bytes with the given settings.
 *
 * Resolves with whatever arrived (possibly empty). Never rejects: failures to open
 * resolve with an empty buffer. The returned Promise never resolves while the port is
 * still open, so a following capture can always lock the device.
 *
 * The port is opened with `hupcl: false` so DTR is not dropped on close, which would
 * reset boards that reboot on DTR (Arduino, many ESP32 adapters).
 */
export function captureSample(params: CaptureParams): Promise<Buffer> {
  const maxBytes = params.maxBytes ?? 4096;

  return new Promise((resolve) => {
    const port = new SerialPort({
      path: params.path,
      baudRate: params.baudRate,
      dataBits: params.dataBits,
      stopBits: params.stopBits,
      parity: params.parity,
      hupcl: false,
      ...(params.binding ? { binding: params.binding } : {}),
      autoOpen: false,
    });

    const chunks: Buffer[] = [];
    let byteCount = 0;
    let isFinalized = false;
    let isResolved = false;
    let openPending = true;
    let sampleTimer: NodeJS.Timeout | null = null;
    let openGraceTimer: NodeJS.Timeout | null = null;

    const collected = () => Buffer.concat(chunks).subarray(0, maxBytes);

    const done = (result: Buffer) => {
      if (isResolved) return;
      isResolved = true;
      if (openGraceTimer) clearTimeout(openGraceTimer);
      resolve(result);
    };

    const onData = (data: Buffer) => {
      chunks.push(data);
      byteCount += data.length;
      params.onBytes?.(Math.min(byteCount, maxBytes));
      if (byteCount >= maxBytes) finalize();
    };

    // Serial errors end the capture early. This listener stays attached for the
    // port's lifetime so a late error can never go unhandled.
    const onError = () => finalize();

    // Close the port (if open) and resolve with what was collected
    const finalize = () => {
      if (isFinalized) return;
      isFinalized = true;

      clearTimeout(overallTimer);
      if (sampleTimer) clearTimeout(sampleTimer);
      port.removeListener('data', onData);

      if (openPending) {
        // open() has not called back yet. Wait for it, so the port can be closed before
        // the next capture tries to lock the device; give up after a grace period.
        openGraceTimer = setTimeout(() => done(Buffer.alloc(0)), params.testTimeoutMs);
        return;
      }
      if (port.isOpen) {
        port.close(() => done(collected()));
      } else {
        done(collected());
      }
    };

    // Overall limit covering open + sampling, so a hanging open cannot stall the caller
    const overallTimer = setTimeout(finalize, params.testTimeoutMs);

    port.on('data', onData);
    port.on('error', onError);

    port.open((err) => {
      openPending = false;
      if (err) {
        finalize();
        done(Buffer.alloc(0));
        return;
      }
      if (isFinalized) {
        // Timed out while opening: release the device, then report nothing captured
        port.close(() => done(Buffer.alloc(0)));
        return;
      }
      // The sample window starts now that the port is actually open
      sampleTimer = setTimeout(finalize, params.sampleTimeoutMs);
    });
  });
}
