/**
 * @file UartAnalyzer.ts
 * @description Automated UART baud rate, framing, and parity detection tool.
 * 
 * Sequentially sweeps through parameter permutations (baud rate, data bits, stop bits, parity),
 * samples incoming bytes, and computes heuristic metrics (printable ASCII ratio, line breaks, Shannon entropy)
 * to accurately identify active serial port configurations without manual guessing.
 */

import { captureSample } from './capture';
import { analyzeFramingSample, framingEvidence } from './FramingDetector';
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
   * Helper method testing a single parameter permutation: captures a sample with
   * those settings and scores it. Resolves `null` if nothing arrived.
   */
  private async testCombination(params: {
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
    const sample = await captureSample(params);
    return scoreSample(sample, params);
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

  // Framing-aware scoring: 7-bit devices (7E1, 7O1, 7N1) read at 8 data bits put a parity or stop
  // bit into bit 7, which would make good text look half unprintable. If bit 7 follows such a
  // pattern, judge the text on the low 7 bits. Wrong-baud garbage has no pattern, so it gets no boost.
  const sevenBit = params.dataBits === 8 && hasSevenBitSignature(buffer);
  const scored = sevenBit ? Buffer.from(buffer.map((b) => b & 0x7f)) : buffer;

  // Calculate ASCII readability and entropy metrics
  const { readableRatio, lineBreakRatio, sampleText } = calculateAsciiStats(scored);
  const entropy = calculateEntropy(scored);

  // Entropy score component (lower entropy produces higher score, max entropy = 8.0)
  const entropyScore = 1 - Math.min(1, entropy / 8);

  const rawScore =
    readableRatio * 0.6 +
    Math.min(1, lineBreakRatio * 5) * 0.25 +
    entropyScore * 0.15;
  const confidence = Math.min(1, buffer.length / params.minSampleBytes);

  // Report the framing the bits point to, if it is not what was captured with
  let framingHint: UartCandidate['framingHint'];
  if (params.dataBits === 8 && params.parity === 'none') {
    const framing = analyzeFramingSample(buffer, params.minSampleBytes);
    const plain = framing.dataBits === 8 && framing.parity === 'none';
    if (framing.detected && !plain && framing.confidence !== 'low') {
      framingHint = { dataBits: framing.dataBits, parity: framing.parity, confidence: framing.confidence };
    }
  }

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
    ...(framingHint ? { framingHint } : {}),
  };
}

/**
 * True if bit 7 of the bytes behaves like a 7-bit frame's parity or stop bit: always set (7N1),
 * or set in a mix of bytes but always matching even or odd parity of bits 0-6 (7E1 / 7O1).
 * Requires some variety, so short repetitive patterns (typical of wrong baud rates) don't qualify.
 */
function hasSevenBitSignature(buffer: Buffer): boolean {
  const ev = framingEvidence(buffer);
  if (ev.distinctBytes < 12) return false;
  if (ev.msbSetRatio >= 0.95) return true;
  const bit7Mixed = ev.msbSetRatio > 0.05 && ev.msbSetRatio < 0.95;
  return bit7Mixed && (ev.evenPopcountRatio >= 0.95 || ev.evenPopcountRatio <= 0.05);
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
