import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { MockBinding } from '@serialport/binding-mock';
import { analyzeFramingSample, detectFraming } from '../../src/FramingDetector';

// Varied router-style console text
const TEXT = Buffer.from(
  'U-Boot 2019.04 (Mar 03 2024)\r\nDRAM: 128 MiB\r\nLoading kernel from 0x9f050000...\r\n' +
  'Starting kernel ...\r\n[    0.000000] Linux version 5.4.143 (gcc 8.4.0) #0\r\n' +
  'Press the [f] key and hit [enter] to enter failsafe mode\r\nwlan0: link becomes ready\r\n'
);

const popcount = (b: number) => b.toString(2).split('').filter((c) => c === '1').length;

/** What an 8N1 receiver reads from a device sending `text` with the given framing. */
const as8N1Sees = {
  '7E1': (t: Buffer) => Buffer.from(t.map((b) => b | ((popcount(b) & 1) << 7))),
  '7O1': (t: Buffer) => Buffer.from(t.map((b) => b | ((~popcount(b) & 1) << 7))),
  '7N1': (t: Buffer) => Buffer.from(t.map((b) => b | 0x80)), // stop bit sampled as bit 7
  // 8-bit parity: bytes whose parity bit is 0 hit a framing error and are dropped
  '8E1': (t: Buffer) => Buffer.from(t.filter((b) => popcount(b) % 2 === 1)),
  '8O1': (t: Buffer) => Buffer.from(t.filter((b) => popcount(b) % 2 === 0)),
};

describe('analyzeFramingSample', () => {
  it('detects plain 8N1 text', () => {
    const r = analyzeFramingSample(TEXT);
    assert.deepStrictEqual([r.detected, r.dataBits, r.parity, r.confidence], [true, 8, 'none', 'high']);
    assert.ok(r.notes.some((n) => n.includes('7N2')));
  });

  for (const [name, dataBits, parity] of [['7E1', 7, 'even'], ['7O1', 7, 'odd'], ['7N1', 7, 'none']] as const) {
    it(`detects ${name} with high confidence`, () => {
      const r = analyzeFramingSample(as8N1Sees[name](TEXT));
      assert.deepStrictEqual([r.dataBits, r.parity, r.confidence], [dataBits, parity, 'high'], r.reason);
      assert.ok(r.sample.startsWith('U-Boot'), `preview should be decoded: ${r.sample}`);
    });
  }

  for (const [name, parity] of [['8E1', 'even'], ['8O1', 'odd']] as const) {
    it(`detects ${name} from dropped bytes, with medium confidence before confirmation`, () => {
      const r = analyzeFramingSample(as8N1Sees[name](TEXT));
      assert.deepStrictEqual([r.dataBits, r.parity, r.confidence], [8, parity, 'medium'], r.reason);
    });
  }

  it('tolerates a few corrupted bytes', () => {
    const noisy = Buffer.from(as8N1Sees['7E1'](TEXT));
    noisy[10] ^= 0x80;
    noisy[50] ^= 0x80;
    const r = analyzeFramingSample(noisy);
    assert.deepStrictEqual([r.dataBits, r.parity], [7, 'even']);
  });

  it('reports 8-bit binary data as 8N1 with low confidence', () => {
    const binary = Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 73 + 41) % 256));
    const r = analyzeFramingSample(binary);
    assert.deepStrictEqual([r.dataBits, r.parity, r.confidence], [8, 'none', 'low']);
    assert.ok(r.notes.some((n) => n.includes('baud rate')));
  });

  it('does not trust a parity pattern from repetitive data', () => {
    const r = analyzeFramingSample(Buffer.from('A'.repeat(100))); // 0x41: even 1-bit count, every byte
    assert.strictEqual(r.confidence, 'low');
    assert.ok(r.notes.some((n) => n.includes('distinct byte values')));
  });

  it('does not trust a 7N1 pattern from a few repeating high-bit bytes', () => {
    const r = analyzeFramingSample(Buffer.from(Array.from({ length: 120 }, (_, i) => [0xf0, 0xf8, 0xfc, 0xfe, 0xe0, 0xc0][i % 6])));
    assert.deepStrictEqual([r.dataBits, r.parity, r.confidence], [7, 'none', 'low']);
  });

  it('refuses to conclude from too few bytes', () => {
    const r = analyzeFramingSample(TEXT.subarray(0, 10));
    assert.strictEqual(r.detected, false);
    assert.match(r.reason, /Only 10 bytes received/);
  });
});

describe('detectFraming', () => {
  const PATH = '/dev/ttyMOCK_FRAMING';

  /** Mock device sending TEXT with `framing`; what each open receives depends on its settings. */
  function deviceBinding(framing: keyof typeof as8N1Sees | '8N1', opts: { confirmGarbage?: boolean } = {}) {
    const opened: string[] = [];
    const binding = {
      ...MockBinding,
      list: () => MockBinding.list(),
      async open(o: any) {
        const label = `${o.dataBits}${o.parity[0].toUpperCase()}1`;
        opened.push(label);
        const port = await MockBinding.open(o);
        let data: Buffer;
        if (label === '8N1') data = framing === '8N1' ? TEXT : as8N1Sees[framing](TEXT);
        else if (label === framing) data = opts.confirmGarbage ? Buffer.from([0xff, 0x00, 0x13, 0x88, 0xfe, 0x01, 0x92, 0x7f, 0x00, 0xaa]) : (o.dataBits === 7 ? Buffer.from(TEXT.map((b) => b & 0x7f)) : TEXT);
        else data = Buffer.alloc(0);
        if (data.length) setTimeout(() => port.isOpen && port.emitData(data), 5);
        return port;
      },
    };
    return { binding, opened };
  }

  beforeEach(() => {
    MockBinding.reset();
    MockBinding.createPort(PATH, { echo: false, record: false });
  });

  const fast = { baudRate: 115200, sampleTimeoutMs: 60, testTimeoutMs: 500 };

  it('detects 7E1 and confirms it with a second capture', async () => {
    const { binding, opened } = deviceBinding('7E1');
    const progress: string[] = [];
    const r = await detectFraming(PATH, { ...fast, binding, onProgress: (p) => progress.push(`${p.stage}:${p.framing}`) });
    assert.deepStrictEqual(opened, ['8N1', '7E1']);
    assert.deepStrictEqual([r.dataBits, r.parity, r.confidence, r.confirmation?.confirmed], [7, 'even', 'high', true]);
    assert.ok(progress.includes('capture:8N1') && progress.includes('confirm:7E1'));
  });

  it('upgrades 8E1 to high confidence once confirmed', async () => {
    const { binding } = deviceBinding('8E1');
    const r = await detectFraming(PATH, { ...fast, binding });
    assert.deepStrictEqual([r.dataBits, r.parity, r.confidence, r.confirmation?.confirmed], [8, 'even', 'high', true]);
  });

  it('downgrades when the confirmation capture is not clean', async () => {
    const { binding } = deviceBinding('7O1', { confirmGarbage: true });
    const r = await detectFraming(PATH, { ...fast, binding });
    assert.deepStrictEqual([r.parity, r.confidence, r.confirmation?.confirmed], ['odd', 'medium', false]);
  });

  it('skips confirmation for plain 8N1', async () => {
    const { binding, opened } = deviceBinding('8N1');
    const r = await detectFraming(PATH, { ...fast, binding });
    assert.deepStrictEqual(opened, ['8N1']);
    assert.deepStrictEqual([r.dataBits, r.parity], [8, 'none']);
  });

  it('reports not detected when the device is silent', async () => {
    const r = await detectFraming(PATH, { ...fast, binding: MockBinding });
    assert.strictEqual(r.detected, false);
  });
});
