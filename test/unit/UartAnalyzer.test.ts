import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { MockBinding } from '@serialport/binding-mock';
import { UartAnalyzer, analyzeUart } from '../../src/UartAnalyzer';

describe('UartAnalyzer class', () => {
  const MOCK_PATH = '/dev/ttyMOCK_ANALYZER';

  beforeEach(() => {
    MockBinding.reset();
    MockBinding.createPort(MOCK_PATH, { echo: false, record: true });
  });

  it('runs analysis across parameter combinations and ranks candidates', async () => {
    const analyzer = new UartAnalyzer();
    const result = await analyzer.analyze(MOCK_PATH, {
      baudRates: [9600, 115200],
      dataBitsList: [8],
      stopBitsList: [1],
      parityList: ['none'],
      testTimeoutMs: 150,
      sampleTimeoutMs: 100,
      binding: MockBinding,
    });

    assert.strictEqual(result.path, MOCK_PATH);
    assert.ok(Array.isArray(result.candidates));
    assert.ok(result.notes.length > 0);
  });

  it('handles empty port gracefully during analysis', async () => {
    const result = await analyzeUart(MOCK_PATH, {
      baudRates: [115200, 9600],
      dataBitsList: [8],
      stopBitsList: [1],
      parityList: ['none'],
      testTimeoutMs: 100,
      sampleTimeoutMs: 50,
      binding: MockBinding,
    });

    assert.strictEqual(result.path, MOCK_PATH);
    assert.ok(result.notes.some((n) => n.includes('No readable data') || n.includes('Completed')));
  });

  it('formats progress bar string correctly', () => {
    const analyzer = new UartAnalyzer();
    const formatted = analyzer.formatProgressBar({
      current: 5,
      total: 10,
      percentage: 50,
      currentConfig: { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none' },
    }, 20);

    assert.ok(formatted.includes('[██████████░░░░░░░░░░]'));
    assert.ok(formatted.includes('50.0%'));
    assert.ok(formatted.includes('(5/10)'));
    assert.ok(formatted.includes('115200 8N1'));
  });

  it('invokes onProgress callback and renders progress bar to custom stream', async () => {
    const analyzer = new UartAnalyzer();
    const progressLog: Array<{ current: number; total: number }> = [];
    let streamOutput = '';

    const mockStream = {
      write(chunk: string) {
        streamOutput += chunk;
        return true;
      },
    } as any;

    await analyzer.analyze(MOCK_PATH, {
      baudRates: [9600, 115200],
      dataBitsList: [8],
      stopBitsList: [1],
      parityList: ['none'],
      testTimeoutMs: 100,
      sampleTimeoutMs: 50,
      binding: MockBinding,
      showProgressBar: true,
      progressStream: mockStream,
      onProgress: (p) => {
        progressLog.push({ current: p.current, total: p.total });
      },
    });

    assert.strictEqual(progressLog.length, 3); // step 1, step 2, final
    assert.strictEqual(progressLog[0].total, 2);
    assert.ok(streamOutput.includes('100.0%'));
    assert.ok(streamOutput.includes('Testing:'));
  });

  describe('with a scripted device', () => {
    const SCRIPT_PATH = '/dev/ttyMOCK_SCRIPTED';
    const TEXT = 'boot: sensor ready\r\ntemp=21.5 hum=40\r\n';

    /**
     * Wraps MockBinding so each open can be delayed and can emit data depending on the
     * framing being tested. Records the options every open was called with.
     */
    function scriptedBinding(opts: {
      openDelayMs?: number;
      dataDelayMs?: number;
      respond: (o: { baudRate: number; parity?: string }) => Buffer | null;
    }) {
      const opened: any[] = [];
      const binding = {
        ...MockBinding,
        list: () => MockBinding.list(),
        async open(o: any) {
          opened.push(o);
          if (opts.openDelayMs) await new Promise((r) => setTimeout(r, opts.openDelayMs));
          const port = await MockBinding.open(o);
          const data = opts.respond(o);
          if (data) {
            setTimeout(() => {
              if (port.isOpen) port.emitData(data);
            }, opts.dataDelayMs ?? 5);
          }
          return port;
        },
      };
      return { binding, opened };
    }

    beforeEach(() => {
      MockBinding.createPort(SCRIPT_PATH, { echo: false, record: false });
    });

    it('finds the baud rate that produces readable text', async () => {
      const { binding } = scriptedBinding({
        respond: (o) => (o.baudRate === 115200 ? Buffer.from(TEXT) : Buffer.from([0xf0, 0x8c, 0x13, 0xfe, 0x99])),
      });
      const result = await analyzeUart(SCRIPT_PATH, {
        baudRates: [9600, 115200],
        dataBitsList: [8],
        parityList: ['none'],
        testTimeoutMs: 300,
        sampleTimeoutMs: 50,
        binding,
      });
      assert.strictEqual(result.best?.baudRate, 115200);
      assert.ok(result.best!.score > 0.7, `score ${result.best!.score}`);
      assert.ok(result.best!.sample.includes('sensor ready'));
    });

    it('does not let a few stray bytes trigger an early exit', async () => {
      const { binding } = scriptedBinding({
        // Wrong baud rate yields a lone "\n": a perfect raw score on one byte
        respond: (o) => (o.baudRate === 115200 ? Buffer.from(TEXT) : Buffer.from('\n')),
      });
      const result = await analyzeUart(SCRIPT_PATH, {
        baudRates: [9600, 115200],
        dataBitsList: [8],
        parityList: ['none'],
        testTimeoutMs: 300,
        sampleTimeoutMs: 50,
        binding,
      });
      assert.strictEqual(result.best?.baudRate, 115200);
      const stray = result.candidates.find((c) => c.baudRate === 9600);
      assert.ok(stray && stray.score < 0.1, `stray score ${stray?.score}`);
    });

    it('opens every test port with hupcl disabled so DTR-reset boards are not rebooted', async () => {
      const { binding, opened } = scriptedBinding({ respond: () => null });
      await analyzeUart(SCRIPT_PATH, {
        baudRates: [9600, 115200],
        dataBitsList: [8],
        parityList: ['none'],
        testTimeoutMs: 100,
        sampleTimeoutMs: 20,
        binding,
      });
      assert.strictEqual(opened.length, 2);
      assert.ok(opened.every((o) => o.hupcl === false));
    });

    it('starts the sample window only after the port has opened', async () => {
      const { binding } = scriptedBinding({
        openDelayMs: 80,
        dataDelayMs: 10,
        respond: () => Buffer.from(TEXT),
      });
      const result = await analyzeUart(SCRIPT_PATH, {
        baudRates: [115200],
        dataBitsList: [8],
        parityList: ['none'],
        testTimeoutMs: 500,
        sampleTimeoutMs: 50, // shorter than the open delay
        binding,
      });
      assert.strictEqual(result.best?.baudRate, 115200);
    });

    it('releases the device when a test times out while opening', async () => {
      const { binding, opened } = scriptedBinding({ openDelayMs: 80, respond: () => null });
      await analyzeUart(SCRIPT_PATH, {
        baudRates: [9600, 19200, 115200],
        dataBitsList: [8],
        parityList: ['none'],
        testTimeoutMs: 30, // fires before every open completes
        sampleTimeoutMs: 20,
        binding,
      });
      assert.strictEqual(opened.length, 3);

      // Nothing may be left holding the lock
      const port = await MockBinding.open({ path: SCRIPT_PATH, baudRate: 9600 });
      await port.close();
    });

    describe('framing-aware scoring (probing at 8N1)', () => {
      const LOG = Buffer.from(
        'RaxWscStatus = 3 RaixWscStatus = 3\r\ni=12, one click\r\ngoahead: Start to monitor WSC Status...\r\n' +
        '+********* LED In Progress\r\nwlan0: link up, channel 6\r\n'
      );
      const pop = (b: number) => b.toString(2).split('1').length - 1;
      const as8N1 = {
        '7E1': (t: Buffer) => Buffer.from(t.map((b) => b | ((pop(b) & 1) << 7))),
        '7O1': (t: Buffer) => Buffer.from(t.map((b) => b | ((~pop(b) & 1) << 7))),
      };
      let seed = 11;
      const garbage = (n: number) => Buffer.from(Array.from({ length: n }, () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 256));
      const sweep = (respond: (o: { baudRate: number }) => Buffer | null) => {
        const { binding } = scriptedBinding({ respond });
        return analyzeUart(SCRIPT_PATH, {
          baudRates: [9600, 38400, 57600, 230400],
          dataBitsList: [8],
          parityList: ['none'],
          testTimeoutMs: 300,
          sampleTimeoutMs: 50,
          earlyExitScore: 0.99,
          binding,
        });
      };

      for (const [name, parity] of [['7E1', 'even'], ['7O1', 'odd']] as const) {
        it(`finds a ${name} device at the right baud rate and hints its framing`, async () => {
          const result = await sweep((o) => (o.baudRate === 57600 ? as8N1[name](LOG) : garbage(120)));
          assert.strictEqual(result.best?.baudRate, 57600);
          assert.ok(result.best!.score > 0.7, `score ${result.best!.score}`);
          assert.deepStrictEqual(result.best!.framingHint, { dataBits: 7, parity, confidence: 'high' });
          assert.ok(result.best!.sample.startsWith('RaxWscStatus'), 'sample is decoded on 7 bits');
          const runnerUp = result.candidates[1];
          assert.ok(runnerUp.score < 0.5 && !runnerUp.framingHint, `garbage must not be boosted: ${runnerUp.score}`);
        });
      }

      it('gives plain 8N1 text no framing hint', async () => {
        const result = await sweep((o) => (o.baudRate === 57600 ? LOG : garbage(120)));
        assert.strictEqual(result.best?.baudRate, 57600);
        assert.strictEqual(result.best!.framingHint, undefined);
      });

      it('does not boost repetitive high-bit garbage (typical of a wrong baud rate)', async () => {
        const highBits = Buffer.from(Array.from({ length: 200 }, (_, i) => [0xf0, 0xf8, 0xfc, 0xfe, 0xe0, 0xc0][i % 6]));
        const result = await sweep((o) => (o.baudRate === 230400 ? highBits : null));
        const c = result.candidates.find((x) => x.baudRate === 230400);
        assert.ok(c && c.score < 0.4, `score ${c?.score}`);
        assert.strictEqual(c!.framingHint, undefined);
      });
    });

    it('labels framing with the real parity letter', async () => {
      const { binding } = scriptedBinding({ respond: () => Buffer.from(TEXT) });
      const result = await analyzeUart(SCRIPT_PATH, {
        baudRates: [115200],
        dataBitsList: [7],
        parityList: ['even'],
        earlyExitScore: 0.5,
        testTimeoutMs: 300,
        sampleTimeoutMs: 50,
        binding,
      });
      assert.ok(result.notes.some((n) => n.includes('7E1')), result.notes.join('\n'));
    });
  });

  it('tests only 1 stop bit by default', async () => {
    let total = 0;
    await analyzeUart(MOCK_PATH, {
      baudRates: [9600],
      testTimeoutMs: 20,
      sampleTimeoutMs: 10,
      binding: MockBinding,
      onProgress: (p) => {
        total = p.total;
      },
    });
    assert.strictEqual(total, 6); // 1 baud x 2 data bits x 1 stop bit x 3 parities
  });
});
