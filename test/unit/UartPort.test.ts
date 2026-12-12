import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { MockBinding } from '@serialport/binding-mock';
import { UartPort } from '../../src/UartPort';

describe('UartPort class', () => {
  const MOCK_PATH = '/dev/ttyMOCK_PORT';

  beforeEach(() => {
    MockBinding.reset();
    MockBinding.createPort(MOCK_PATH, { echo: false, record: true });
  });

  it('opens and closes serial port connection correctly', async () => {
    const uart = new UartPort({
      path: MOCK_PATH,
      baudRate: 115200,
      binding: MockBinding,
    });

    assert.strictEqual(uart.isOpen(), false);
    await uart.open();
    assert.strictEqual(uart.isOpen(), true);

    await uart.close();
    assert.strictEqual(uart.isOpen(), false);
  });

  it('prevents writing on closed port', async () => {
    const uart = new UartPort({
      path: MOCK_PATH,
      binding: MockBinding,
    });

    await assert.rejects(async () => {
      await uart.write('test payload');
    }, /not open/);
  });

  it('writes data and resolves bytes written', async () => {
    const uart = new UartPort({
      path: MOCK_PATH,
      binding: MockBinding,
    });

    await uart.open();
    const bytesWritten = await uart.write('HELLO UART', { drain: false });
    assert.strictEqual(bytesWritten, 10);
    await uart.close();
  });

  it('emits data events when serial port receives data', async () => {
    const uart = new UartPort({
      path: MOCK_PATH,
      binding: MockBinding,
    });

    await uart.open();
    const portInstance = uart.getUnderlyingPort();
    assert.ok(portInstance);

    const receivedPromise = new Promise<Buffer>((resolve) => {
      uart.on('data', (buf) => resolve(buf));
    });

    // Simulate incoming data via mock port binding
    (portInstance?.port as any).emitData(Buffer.from('SERIAL DATA PKT'));

    const received = await receivedPromise;
    assert.strictEqual(received.toString('utf8'), 'SERIAL DATA PKT');

    await uart.close();
  });

  it('emits line events when complete line is received', async () => {
    const uart = new UartPort({
      path: MOCK_PATH,
      binding: MockBinding,
    });

    await uart.open();
    const portInstance = uart.getUnderlyingPort();

    const lines: string[] = [];
    uart.on('line', (l) => lines.push(l));

    (portInstance?.port as any).emitData(Buffer.from('FIRST LINE\nSECOND '));
    (portInstance?.port as any).emitData(Buffer.from('LINE\n'));

    // Wait briefly for event loop
    await new Promise((r) => setTimeout(r, 50));

    assert.deepStrictEqual(lines, ['FIRST LINE', 'SECOND LINE']);

    await uart.close();
  });

  it('reads a line using readLine() helper', async () => {
    const uart = new UartPort({
      path: MOCK_PATH,
      binding: MockBinding,
    });

    await uart.open();
    const portInstance = uart.getUnderlyingPort();

    const readLinePromise = uart.readLine('\n', 2000);
    (portInstance?.port as any).emitData(Buffer.from('COMMAND OK\n'));

    const line = await readLinePromise;
    assert.strictEqual(line, 'COMMAND OK');

    await uart.close();
  });

  it('shares one in-flight open between autoOpen and an explicit open()', async () => {
    const uart = new UartPort({ path: MOCK_PATH, binding: MockBinding, autoOpen: true });
    const errors: Error[] = [];
    uart.on('error', (e) => errors.push(e));

    const [a, b] = [uart.open(), uart.open()];
    await Promise.all([a, b]);
    assert.strictEqual(uart.isOpen(), true);
    assert.deepStrictEqual(errors, []); // a second SerialPort would fail with "Port is locked"

    await uart.close();
    assert.strictEqual(uart.isOpen(), false);
    // The device was released and can be opened again
    await uart.open();
    await uart.close();
  });

  it('close() waits for an in-progress open', async () => {
    const uart = new UartPort({ path: MOCK_PATH, binding: MockBinding });
    const opening = uart.open();
    await uart.close();
    await opening;
    assert.strictEqual(uart.isOpen(), false);
  });

  it('decodes multi-byte UTF-8 characters split across chunks', async () => {
    const uart = new UartPort({ path: MOCK_PATH, binding: MockBinding });
    await uart.open();
    const lines: string[] = [];
    uart.on('line', (l) => lines.push(l));

    const mock = uart.getUnderlyingPort()?.port as any;
    mock.emitData(Buffer.from([0x41, 0xe2, 0x82])); // "A" + first two bytes of "€"
    await new Promise((r) => setTimeout(r, 20)); // deliver as a separate chunk
    mock.emitData(Buffer.from([0xac, 0x0a])); // last byte of "€" + "\n"
    await new Promise((r) => setTimeout(r, 20));

    assert.deepStrictEqual(lines, ['A€']);
    await uart.close();
  });

  it('does not start mid-line when a line listener is attached late', async () => {
    const uart = new UartPort({ path: MOCK_PATH, binding: MockBinding });
    await uart.open();
    const mock = uart.getUnderlyingPort()?.port as any;

    mock.emitData(Buffer.from('PAR'));
    await new Promise((r) => setTimeout(r, 20));

    const lines: string[] = [];
    uart.on('line', (l) => lines.push(l));
    mock.emitData(Buffer.from('TIAL\r\nNEXT\n'));
    await new Promise((r) => setTimeout(r, 20));

    assert.deepStrictEqual(lines, ['PARTIAL', 'NEXT']);
    await uart.close();
  });

  it('keeps lines after the delimiter for the next readLine()', async () => {
    const uart = new UartPort({ path: MOCK_PATH, binding: MockBinding });
    await uart.open();
    const mock = uart.getUnderlyingPort()?.port as any;

    const first = uart.readLine('\n', 1000);
    mock.emitData(Buffer.from('+GMR: v1.0\r\nOK\r\n'));
    assert.strictEqual(await first, '+GMR: v1.0');
    assert.strictEqual(await uart.readLine('\n', 100), 'OK');

    await uart.close();
  });

  it('serves concurrent readLine() calls in order', async () => {
    const uart = new UartPort({ path: MOCK_PATH, binding: MockBinding });
    await uart.open();
    const mock = uart.getUnderlyingPort()?.port as any;

    const a = uart.readLine('\n', 1000);
    const b = uart.readLine('\n', 1000);
    mock.emitData(Buffer.from('ONE\nTW'));
    mock.emitData(Buffer.from('O\n'));

    assert.deepStrictEqual(await Promise.all([a, b]), ['ONE', 'TWO']);
    await uart.close();
  });

  it('does not join a partial leftover line to later unrelated text', async () => {
    const uart = new UartPort({ path: MOCK_PATH, binding: MockBinding });
    await uart.open();
    const mock = uart.getUnderlyingPort()?.port as any;

    const first = uart.readLine('\n', 1000);
    mock.emitData(Buffer.from('ONE\nHALF-'));
    assert.strictEqual(await first, 'ONE');

    // Arrives while nobody is reading, so it is not buffered for readLine()
    mock.emitData(Buffer.from('REST\n'));
    await new Promise((r) => setTimeout(r, 20));

    const second = uart.readLine('\n', 1000);
    mock.emitData(Buffer.from('FRESH\n'));
    assert.strictEqual(await second, 'FRESH');

    await uart.close();
  });

  it('rejects pending readLine() and untimed read() when the port closes', async () => {
    const uart = new UartPort({ path: MOCK_PATH, binding: MockBinding });
    await uart.open();

    const line = uart.readLine('\n', 0);
    const chunk = uart.read(0);
    await uart.close();

    await assert.rejects(line, /closed/);
    await assert.rejects(chunk, /closed/);
  });

  it('rejects a write that exceeds timeoutMs', async () => {
    const uart = new UartPort({ path: MOCK_PATH, binding: MockBinding });
    await uart.open();
    const mock = uart.getUnderlyingPort()?.port as any;
    mock.write = () => new Promise(() => undefined); // write never completes

    await assert.rejects(uart.write('STUCK', { timeoutMs: 50 }), /timed out after 50ms/);

    mock.write = async () => undefined;
    await uart.close();
  });
});
