/**
 * @file FramingDetector.ts
 * @description Detects data bits and parity (7E1, 7O1, 7N1, 8N1, 8E1, 8O1) from the
 * bit statistics of data captured at 8N1.
 *
 * Why this works:
 * - 7-bit frames with parity are as long as 8N1 frames, so an 8N1 receiver reads them
 *   without errors and the parity bit lands in bit 7. If bit 7 always equals the even
 *   (odd) parity of bits 0-6, every byte has an even (odd) number of 1-bits: 7E1 (7O1).
 * - 8-bit frames with parity are one bit longer than 8N1. An 8N1 receiver sees the parity
 *   bit where it expects the stop bit; when that bit is 0 it is a framing error, and the
 *   Linux serialport driver discards the byte (IGNPAR). Only bytes whose parity bit is 1
 *   survive, so for 8E1 every received byte has an odd number of 1-bits, and for 8O1 an
 *   even number. Normal 8N1 data is a mix. (How framing errors are reported depends on the
 *   OS and adapter driver, so these two results get "medium" confidence until confirmed.)
 * - 7N1 frames are shorter: the receiver samples the stop bit (1) as bit 7.
 *
 * Stop bits cannot be detected from the receive side; 1 stop bit also receives
 * 2-stop-bit data, so it is always reported as 1.
 */

import { captureSample } from './capture';
import {
  DataBits,
  FramingConfidence,
  FramingDetectionOptions,
  FramingEvidence,
  FramingResult,
  Parity,
} from './types';

/** A fraction at or beyond these bounds counts as "always" / "never". */
const ALWAYS = 0.95;
const NEVER = 0.05;
/** Below this many distinct byte values, parity patterns may be coincidence. */
const MIN_DISTINCT = 8;
/** Below this, the data is not text, so content-based conclusions are weak. */
const MIN_READABLE = 0.6;

function popcount(byte: number): number {
  let n = 0;
  for (let b = byte; b; b &= b - 1) n++;
  return n;
}

function isPrintable(c: number): boolean {
  return (c >= 0x20 && c <= 0x7e) || c === 9 || c === 10 || c === 13;
}

/** Computes bit statistics of a buffer captured at 8N1. */
export function framingEvidence(buffer: Buffer): FramingEvidence {
  const n = buffer.length;
  if (n === 0) {
    return { bytes: 0, distinctBytes: 0, msbSetRatio: 0, evenPopcountRatio: 0, readableRatio7: 0, readableRatio8: 0 };
  }
  let msbSet = 0;
  let evenPop = 0;
  let readable7 = 0;
  let readable8 = 0;
  const seen = new Set<number>();
  for (const byte of buffer) {
    seen.add(byte);
    if (byte & 0x80) msbSet++;
    if (popcount(byte) % 2 === 0) evenPop++;
    if (isPrintable(byte & 0x7f)) readable7++;
    if (isPrintable(byte)) readable8++;
  }
  return {
    bytes: n,
    distinctBytes: seen.size,
    msbSetRatio: msbSet / n,
    evenPopcountRatio: evenPop / n,
    readableRatio7: readable7 / n,
    readableRatio8: readable8 / n,
  };
}

/** Formats framing as e.g. "8N1", "7E1". */
export function framingLabel(dataBits: DataBits, parity: Parity, stopBits = 1): string {
  return `${dataBits}${parity[0].toUpperCase()}${stopBits}`;
}

/** Readability of the data as it decodes with the given number of data bits. */
function readableFor(evidence: FramingEvidence, dataBits: DataBits): number {
  return dataBits === 7 ? evidence.readableRatio7 : evidence.readableRatio8;
}

/** Decodes bytes for a preview: 7-bit framings ignore bit 7. */
function preview(buffer: Buffer, dataBits: DataBits): string {
  const bytes = dataBits === 7 ? Buffer.from(buffer.map((b) => b & 0x7f)) : buffer;
  return bytes.toString(dataBits === 7 ? 'latin1' : 'utf8').slice(0, 200);
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/**
 * Infers data bits and parity from bytes captured at 8N1. Pure function: no I/O.
 *
 * @param buffer - Bytes received with an 8N1 configuration at the correct baud rate.
 * @param minBytes - Minimum bytes needed to draw a conclusion (default 32).
 */
export function analyzeFramingSample(buffer: Buffer, minBytes = 32): FramingResult {
  const evidence = framingEvidence(buffer);
  const base = { stopBits: 1 as const, evidence, notes: [] as string[] };

  if (evidence.bytes < minBytes) {
    return {
      ...base,
      detected: false,
      dataBits: 8,
      parity: 'none',
      confidence: 'low',
      reason: `Only ${evidence.bytes} byte${evidence.bytes === 1 ? '' : 's'} received; need at least ${minBytes}. Make the device send data during detection.`,
      sample: preview(buffer, 8),
    };
  }

  const { msbSetRatio: msb, evenPopcountRatio: even } = evidence;
  let dataBits: DataBits = 8;
  let parity: Parity = 'none';
  let confidence: FramingConfidence;
  let reason: string;
  const notes: string[] = [];

  if (msb >= ALWAYS) {
    dataBits = 7;
    parity = 'none';
    confidence = 'high';
    reason = `Bit 7 was set in ${pct(msb)} of bytes: the receiver is sampling the stop bit there, so the device sends 7 data bits with no parity (7N1 also reads 7-bit mark parity).`;
  } else if (msb <= NEVER) {
    if (even >= ALWAYS) {
      parity = 'odd';
      confidence = 'medium';
      reason = `Every received byte (${pct(even)}) has an even number of 1-bits: 8N1 discarded the bytes whose odd-parity bit was 0, which points to 8O1.`;
    } else if (even <= NEVER) {
      parity = 'even';
      confidence = 'medium';
      reason = `Every received byte (${pct(1 - even)}) has an odd number of 1-bits: 8N1 discarded the bytes whose even-parity bit was 0, which points to 8E1.`;
    } else {
      confidence = 'high';
      reason = `Bit 7 is never set and the bytes have no parity pattern: 7-bit text sent as 8N1.`;
      notes.push('7N2 and 7-bit space parity send exactly the same signal as this; 8N1 reads all of them correctly.');
    }
  } else if (even >= ALWAYS) {
    dataBits = 7;
    parity = 'even';
    confidence = 'high';
    reason = `Bit 7 equals the even parity of bits 0-6 in ${pct(even)} of bytes: the device sends 7E1.`;
  } else if (even <= NEVER) {
    dataBits = 7;
    parity = 'odd';
    confidence = 'high';
    reason = `Bit 7 equals the odd parity of bits 0-6 in ${pct(1 - even)} of bytes: the device sends 7O1.`;
  } else {
    confidence = 'medium';
    reason = `8-bit data (bit 7 set in ${pct(msb)} of bytes) with no parity pattern: 8N1.`;
    notes.push('Parity on 8-bit data can only be seen through dropped bytes; none were evident.');
  }

  // Any conclusion other than plain 8N1 rests on a bit pattern; with little variety it may be coincidence
  const plain8N1 = dataBits === 8 && parity === 'none';
  if (!plain8N1 && evidence.distinctBytes < MIN_DISTINCT) {
    confidence = 'low';
    notes.push(`Only ${evidence.distinctBytes} distinct byte values were received, so the bit pattern may be coincidence. Capture more varied output.`);
  }
  const readable = readableFor(evidence, dataBits);
  if (readable < MIN_READABLE) {
    confidence = 'low';
    notes.push(`Only ${pct(readable)} of bytes are printable text. If the device should send text, check the baud rate first.`);
  }

  return { ...base, detected: true, dataBits, parity, confidence, reason, notes, sample: preview(buffer, dataBits) };
}

/**
 * Detects the data bits and parity of a device by listening to it.
 *
 * Captures at 8N1 and analyzes the bit statistics (see file header), then, unless the
 * answer is 8N1 or `confirm` is false, re-captures with the detected settings to confirm.
 * The device must be sending data during both captures, and the baud rate must be right.
 *
 * @example
 * ```typescript
 * const framing = await detectFraming('/dev/ttyUSB0', { baudRate: 115200 });
 * console.log(framing.dataBits, framing.parity, framing.confidence, framing.reason);
 * ```
 */
export async function detectFraming(path: string, options: FramingDetectionOptions): Promise<FramingResult> {
  const sampleTimeoutMs = options.sampleTimeoutMs ?? 3000;
  const testTimeoutMs = options.testTimeoutMs ?? sampleTimeoutMs + 2000;
  const maxBytes = options.maxBytes ?? 2048;
  const minBytes = options.minBytes ?? 32;
  const common = { path, baudRate: options.baudRate, stopBits: 1 as const, sampleTimeoutMs, testTimeoutMs, maxBytes, binding: options.binding };

  // 1) Capture at 8N1 and infer framing from bit statistics
  options.onProgress?.({ stage: 'capture', framing: '8N1', bytes: 0 });
  const primary = await captureSample({
    ...common,
    dataBits: 8,
    parity: 'none',
    onBytes: (bytes) => options.onProgress?.({ stage: 'capture', framing: '8N1', bytes }),
  });
  const result = analyzeFramingSample(primary, minBytes);

  const isPlain8N1 = result.dataBits === 8 && result.parity === 'none';
  if (!result.detected || isPlain8N1 || options.confirm === false) return result;

  // 2) Confirm by capturing with the detected settings
  const framing = framingLabel(result.dataBits, result.parity);
  options.onProgress?.({ stage: 'confirm', framing, bytes: 0 });
  const check = await captureSample({
    ...common,
    dataBits: result.dataBits,
    parity: result.parity,
    onBytes: (bytes) => options.onProgress?.({ stage: 'confirm', framing, bytes }),
  });

  if (check.length < Math.min(minBytes, 8)) {
    result.notes.push(`No data arrived while confirming ${framing}; keep the device sending to confirm.`);
    return result;
  }

  const ev = framingEvidence(check);
  // With the right settings the text is clean, and for 8-bit parity the byte filtering seen
  // at 8N1 disappears (the parity bit is consumed, so 1-bit counts are mixed again)
  const readable = readableFor(ev, result.dataBits);
  const filteringGone = result.dataBits === 7 || (ev.evenPopcountRatio > 0.15 && ev.evenPopcountRatio < 0.85);
  const confirmed = readable >= 0.9 && filteringGone;
  result.confirmation = { bytes: ev.bytes, readableRatio: readable, evenPopcountRatio: ev.evenPopcountRatio, confirmed };
  result.sample = preview(check, result.dataBits);

  if (confirmed) {
    if (result.confidence === 'medium') result.confidence = 'high';
    result.notes.push(`Confirmed: ${framing} received ${ev.bytes} bytes of clean text (${pct(readable)} printable).`);
  } else {
    if (result.confidence === 'high') result.confidence = 'medium';
    result.notes.push(`Not confirmed: ${framing} received ${ev.bytes} bytes, ${pct(readable)} printable${filteringGone ? '' : ', and the 1-bit pattern did not change'}.`);
  }
  return result;
}
