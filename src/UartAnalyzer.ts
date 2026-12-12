/**
 * @file UartAnalyzer.ts
 * @description Automated UART baud rate, framing, and parity detection tool.
 * 
 * Sequentially sweeps through parameter permutations (baud rate, data bits, stop bits, parity),
 * samples incoming bytes, and computes heuristic metrics (printable ASCII ratio, line breaks, Shannon entropy)
 * to accurately identify active serial port configurations without manual guessing.
 */

import { SerialPort } from 'serialport';
import {
  AnalysisOptions,
  AnalysisProgress,
  DataBits,
  Parity,
  StopBits,
  UartAnalysisResult,
  UartCandidate,
} from './types';
import { calculateAsciiStats, calculateEntropy, COMMON_BAUD_RATES } from './utils';

/**
 * `UartAnalyzer` automates serial communication configuration discovery.
 * 
 * Useful when connecting to unknown hardware devices (microcontrollers, industrial sensors, routers)
 * where baud rate or framing settings are unspecified or unknown.
 */
export class UartAnalyzer {
  /**
   * Formats an `AnalysisProgress` object into a visual progress bar string.
   * 
   * @param progress - Current analysis progress details.
   * @param width - Width of the progress bar in characters (default: 30).
   * @returns Formatted progress bar string (e.g. "[██████░░░░] 60.0% (6/10) | Testing: 115200 8N1").
   */
  public formatProgressBar(progress: AnalysisProgress, width = 30): string {
    const { current, total, percentage, currentConfig, bestCandidate } = progress;
    const safeTotal = Math.max(1, total);
    const filledLength = Math.min(width, Math.round((Math.min(current, safeTotal) / safeTotal) * width));
    const emptyLength = Math.max(0, width - filledLength);
    const filledBar = '█'.repeat(filledLength);
    const emptyBar = '░'.repeat(emptyLength);

    const configStr = `${currentConfig.baudRate} ${formatFraming(currentConfig)}`;

    let bestStr = '';
    if (bestCandidate) {
      bestStr = ` | Best: ${bestCandidate.baudRate} ${formatFraming(bestCandidate)} (${bestCandidate.score.toFixed(2)})`;
    }

    return `[${filledBar}${emptyBar}] ${percentage.toFixed(1)}% (${current}/${total}) | Testing: ${configStr}${bestStr}`;
  }

  /**
   * Renders the progress bar to the specified output stream using ANSI line clearing.
   * 
   * @param progress - Progress information to render.
   * @param stream - Output stream (default: `process.stdout`).
   * @param isFinal - Whether this is the final progress update (appends a newline if true).
   * @param width - Width of the progress bar in characters.
   */
  private renderProgressBar(
    progress: AnalysisProgress,
    stream: NodeJS.WritableStream = process.stdout,
    isFinal = false,
    width = 30
  ): void {
    const barText = this.formatProgressBar(progress, width);
    stream.write(`\r${barText}\x1b[K${isFinal ? '\n' : ''}`);
  }

  /**
   * Analyzes a target serial device path by performing a parameter sweep.
   * 
   * Iterates through combinations of baud rate, data bits, stop bits, and parity.
   * Ranks candidates based on a weighted scoring algorithm:
   * - **Printable ASCII Ratio (60%)**: Measures proportion of readable characters.
   * - **Line Break Frequency (25%)**: Checks presence of protocol line terminations (`\r`, `\n`).
   * - **Low Shannon Entropy (15%)**: Distinguishes structured text from random garbage or framing errors.
   * 
   * @param path - Serial device path (e.g. '/dev/ttyUSB0', 'COM4').
   * @param options - Analysis parameters (baud rate lists, test durations, early exit threshold, progress options).
   * @returns Promise resolving to `UartAnalysisResult` containing ranked candidates and top match.
   * 
   * @example
   * ```typescript
   * const analyzer = new UartAnalyzer();
   * const result = await analyzer.analyze('/dev/ttyUSB0', { testTimeoutMs: 800, showProgressBar: true });
   * console.log('Best match:', result.best);
   * ```
   */
  public async analyze(
    path: string,
    options?: AnalysisOptions
  ): Promise<UartAnalysisResult> {
    // Extract user options or assign standard defaults
    const baudRates = options?.baudRates ?? COMMON_BAUD_RATES;
    const dataBitsList: DataBits[] = options?.dataBitsList ?? [8, 7];
    // Stop bits are rarely distinguishable from the receive side, so only 1 is tested by default
    const stopBitsList: StopBits[] = options?.stopBitsList ?? [1];
    const parityList: Parity[] = options?.parityList ?? ['none', 'even', 'odd'];

    const testTimeoutMs = options?.testTimeoutMs ?? 1000;
    const sampleTimeoutMs = options?.sampleTimeoutMs ?? 600;
    const earlyExitScore = options?.earlyExitScore ?? 0.85;
    const minSampleBytes = Math.max(1, options?.minSampleBytes ?? 16);

    const showProgressBar = options?.showProgressBar ?? false;
    const progressStream = options?.progressStream ?? process.stdout;

    const totalCombinations =
      baudRates.length * dataBitsList.length * stopBitsList.length * parityList.length;

    let currentStep = 0;
    let bestCandidate: UartCandidate | undefined;
    const candidates: UartCandidate[] = [];
    const notes: string[] = [];

    const updateProgress = (
      config: { baudRate: number; dataBits: DataBits; stopBits: StopBits; parity: Parity },
      isFinal = false
    ) => {
      const percentage = totalCombinations > 0
        ? isFinal
          ? 100
          : (currentStep / totalCombinations) * 100
        : 100;

      const progress: AnalysisProgress = {
        current: currentStep,
        total: totalCombinations,
        percentage,
        currentConfig: config,
        bestCandidate,
      };

      if (options?.onProgress) {
        try {
          options.onProgress(progress);
        } catch {
          // Ignore callback error
        }
      }

      if (showProgressBar) {
        this.renderProgressBar(progress, progressStream, isFinal);
      }
    };

    if (totalCombinations === 0) {
      notes.push('No parameter combinations configured for analysis.');
      updateProgress({ baudRate: 0, dataBits: 8, stopBits: 1, parity: 'none' }, true);
      return { path, candidates: [], notes };
    }

    // Begin nested parameter sweep loops
    for (const baudRate of baudRates) {
      for (const dataBits of dataBitsList) {
        for (const stopBits of stopBitsList) {
          for (const parity of parityList) {
            currentStep++;
            const currentConfig = { baudRate, dataBits, stopBits, parity };

            updateProgress(currentConfig, false);

            try {
              // Test individual configuration combination
              const candidate = await this.testCombination({
                path,
                baudRate,
                dataBits,
                stopBits,
                parity,
                testTimeoutMs,
                sampleTimeoutMs,
                minSampleBytes,
                binding: options?.binding,
              });

              // If candidate produced readable data (score > 0), record it
              if (candidate && candidate.score > 0) {
                candidates.push(candidate);
                if (!bestCandidate || candidate.score > bestCandidate.score) {
                  bestCandidate = candidate;
                }

                // Check if score satisfies early exit criteria (avoids scanning remaining slow rates)
                if (candidate.score >= earlyExitScore) {
                  const sorted = candidates.sort((a, b) => b.score - a.score);
                  notes.push(
                    `Early exit triggered: found strong candidate (${candidate.baudRate} baud, ${formatFraming(candidate)}, parity: ${candidate.parity}) with score ${candidate.score.toFixed(2)}.`
                  );
                  updateProgress(currentConfig, true);
                  return {
                    path,
                    candidates: sorted,
                    best: sorted[0],
                    notes,
                  };
                }
              }
            } catch {
              // Ignore individual combination failures (e.g., unsupported baud rates by OS driver)
            }
          }
        }
      }
    }

    // Sort all accumulated candidates in descending order by calculated score
    const sorted = candidates.sort((a, b) => b.score - a.score);
    if (sorted.length === 0) {
      notes.push('No readable data detected for any tested UART combination.');
    } else {
      notes.push(`Completed analysis of ${sorted.length} successful parameter combinations.`);
      const top = sorted[0];
      notes.push(
        `Top candidate: ${top.baudRate} baud, ${top.dataBits} dataBits, ${top.stopBits} stopBits, ${top.parity} parity (Score: ${top.score.toFixed(2)})`
      );
    }

    const lastConfig = {
      baudRate: baudRates[baudRates.length - 1],
      dataBits: dataBitsList[dataBitsList.length - 1],
      stopBits: stopBitsList[stopBitsList.length - 1],
      parity: parityList[parityList.length - 1],
    };
    updateProgress(lastConfig, true);

    return {
      path,
      candidates: sorted,
      best: sorted[0],
      notes,
    };
  }

  /**
   * Helper method testing a single parameter permutation.
   * Opens port, collects incoming data for the sample window, closes the port and scores the result.
   *
   * `testTimeoutMs` bounds the whole test (opening plus sampling); the `sampleTimeoutMs`
   * window starts only once the port is open. The returned Promise never resolves while
   * the port is still open, so the next combination can always lock the device.
   */
  private testCombination(params: {
    path: string;
    baudRate: number;
    dataBits: DataBits;
    stopBits: StopBits;
    parity: Parity;
    testTimeoutMs: number;
    sampleTimeoutMs: number;
    minSampleBytes: number;
    binding?: any;
  }): Promise<UartCandidate | null> {
    return new Promise((resolve) => {
      // Create temporary SerialPort instance for test iteration.
      // hupcl: false keeps DTR asserted on close, so boards that reset on DTR
      // (Arduino, many ESP32 adapters) are not rebooted by every combination.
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

      let bufferAcc = Buffer.alloc(0);
      let isFinalized = false;
      let isResolved = false;
      let openPending = true;
      let sampleTimer: NodeJS.Timeout | null = null;
      let openGraceTimer: NodeJS.Timeout | null = null;

      const done = (candidate: UartCandidate | null) => {
        if (isResolved) return;
        isResolved = true;
        if (openGraceTimer) clearTimeout(openGraceTimer);
        resolve(candidate);
      };

      // Listener to accumulate incoming binary bytes
      const onData = (data: Buffer) => {
        bufferAcc = Buffer.concat([bufferAcc, data]);
        // Cap sample buffer size to latest 4096 bytes to avoid memory bloat
        if (bufferAcc.length > 4096) {
          bufferAcc = bufferAcc.subarray(bufferAcc.length - 4096);
        }
      };

      // Serial errors end the sample early. This listener stays attached for the
      // port's lifetime so a late error can never go unhandled.
      const onError = () => finalize();

      // Close the port (if open) and score whatever was collected
      const finalize = () => {
        if (isFinalized) return;
        isFinalized = true;

        clearTimeout(overallTimer);
        if (sampleTimer) clearTimeout(sampleTimer);
        port.removeListener('data', onData);

        if (openPending) {
          // open() has not called back yet. Wait for it, so the port can be closed before
          // the next combination tries to lock the device; give up after a grace period.
          openGraceTimer = setTimeout(() => done(null), params.testTimeoutMs);
          return;
        }
        if (port.isOpen) {
          port.close(() => done(scoreSample(bufferAcc, params)));
        } else {
          done(scoreSample(bufferAcc, params));
        }
      };

      // Overall limit covering open + sampling, so a hanging open cannot stall the sweep
      const overallTimer = setTimeout(finalize, params.testTimeoutMs);

      port.on('data', onData);
      port.on('error', onError);

      // Open serial port for sampling
      port.open((err) => {
        openPending = false;
        if (err) {
          finalize();
          done(null);
          return;
        }
        if (isFinalized) {
          // Timed out while opening: release the device, then report no candidate
          port.close(() => done(null));
          return;
        }
        // The sample window starts now that the port is actually open
        sampleTimer = setTimeout(finalize, params.sampleTimeoutMs);
      });
    });
  }
}

/** Formats framing as e.g. "8N1", "7E1", "8O2". */
function formatFraming(config: { dataBits: DataBits; stopBits: StopBits; parity: Parity }): string {
  return `${config.dataBits}${config.parity[0].toUpperCase()}${config.stopBits}`;
}

/**
 * Scores a captured sample for one parameter combination, or returns `null` if nothing arrived.
 *
 * Weighted scoring formula:
 * - 60% weight on printable ASCII byte ratio
 * - 25% weight on presence of line breaks (\r, \n)
 * - 15% weight on low Shannon entropy (predictable structure vs random noise)
 *
 * The result is then scaled by `min(1, bytes / minSampleBytes)`: a handful of bytes (typical
 * of a wrong baud rate) is weak evidence and must not win or trigger an early exit.
 */
function scoreSample(
  buffer: Buffer,
  params: { baudRate: number; dataBits: DataBits; stopBits: StopBits; parity: Parity; minSampleBytes: number }
): UartCandidate | null {
  // If no data was received during sample window, candidate is invalid
  if (buffer.length === 0) return null;

  // Calculate ASCII readability and entropy metrics
  const { readableRatio, lineBreakRatio, sampleText } = calculateAsciiStats(buffer);
  const entropy = calculateEntropy(buffer);

  // Entropy score component (lower entropy produces higher score, max entropy = 8.0)
  const entropyScore = 1 - Math.min(1, entropy / 8);

  const rawScore =
    readableRatio * 0.6 +
    Math.min(1, lineBreakRatio * 5) * 0.25 +
    entropyScore * 0.15;
  const confidence = Math.min(1, buffer.length / params.minSampleBytes);

  return {
    baudRate: params.baudRate,
    dataBits: params.dataBits,
    stopBits: params.stopBits,
    parity: params.parity,
    readableRatio,
    lineBreakRatio,
    entropy,
    score: rawScore * confidence,
    sample: sampleText,
  };
}

/**
 * Standalone convenience function to run automated UART analysis on a serial port path.
 * 
 * @param path - Serial port path to analyze.
 * @param options - Optional analysis configuration options.
 * @returns Promise resolving to analysis results.
 * 
 * @example
 * ```typescript
 * import { analyzeUart } from '@dhaval/uart.js';
 * const result = await analyzeUart('/dev/ttyUSB0');
 * ```
 */
export async function analyzeUart(
  path: string,
  options?: AnalysisOptions
): Promise<UartAnalysisResult> {
  const analyzer = new UartAnalyzer();
  return analyzer.analyze(path, options);
}
