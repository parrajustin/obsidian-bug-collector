import {format} from 'logform';
import {LEVEL, MESSAGE} from 'triple-beam';
import {BrowserConsole} from '../src/telemetry/browser_transport';
import {
  CollectorTransport,
  LogEmit,
} from '../src/telemetry/collector_transport';
import {Logger} from '../src/telemetry/winston/logger';
import {
  ExtendedTransformableinfo,
  TransportStream,
} from '../src/telemetry/winston/transport';

class CaptureTransport extends TransportStream {
  public entries: ExtendedTransformableinfo[] = [];
  public override log = (info: ExtendedTransformableinfo) => {
    this.entries.push(info);
  };
}

describe('winston-style Logger', () => {
  it('writes to every transport with level + message symbols set', () => {
    const capture = new CaptureTransport({});
    const logger = new Logger({transports: [capture]});
    logger.info('hello', {step: 1});

    expect(capture.entries).toHaveLength(1);
    const info = capture.entries[0]!;
    expect(info.level).toBe('info');
    expect(info.message).toBe('hello');
    expect(info['step']).toBe(1);
    expect(info[LEVEL]).toBe('info');
    expect(info[MESSAGE]).toBe('hello');
  });

  it('merges defaultMeta into every entry', () => {
    const capture = new CaptureTransport({});
    const logger = new Logger({
      transports: [capture],
      defaultMeta: {env: 'test', version: '1.0.0'},
    });
    logger.warn('careful');
    expect(capture.entries[0]!['env']).toBe('test');
    expect(capture.entries[0]!['version']).toBe('1.0.0');
  });

  it('drops entries below the logger level threshold', () => {
    const capture = new CaptureTransport({});
    const logger = new Logger({transports: [capture], level: 'info'});
    logger.debug('too quiet');
    logger.silly('way too quiet');
    logger.error('loud');
    logger.critical('very loud');
    expect(capture.entries.map(entry => entry.level)).toEqual([
      'error',
      'critical',
    ]);
  });

  it('drops entries below a TRANSPORT-level threshold', () => {
    const capture = new CaptureTransport({level: 'error'});
    const logger = new Logger({transports: [capture]});
    logger.info('quiet');
    logger.critical('loud');
    expect(capture.entries.map(entry => entry.level)).toEqual(['critical']);
  });

  it('applies logform formats and restores the level symbol', () => {
    const capture = new CaptureTransport({});
    const tagger = format(info => {
      info['tag'] = 'x';
      return info;
    });
    const logger = new Logger({transports: [capture], format: tagger()});
    logger.info('formatted');
    expect(capture.entries[0]!['tag']).toBe('x');
    expect(capture.entries[0]![LEVEL]).toBe('info');
  });

  it('surfaces format failures through onError instead of throwing', () => {
    const capture = new CaptureTransport({});
    const errors: string[] = [];
    const exploding = format(() => {
      throw new Error('bad format');
    });
    const logger = new Logger({
      transports: [capture],
      format: exploding(),
      onError: message => void errors.push(message),
    });
    logger.info('doomed');
    expect(capture.entries).toHaveLength(0);
    expect(errors).toHaveLength(1);
  });

  it('silent mode writes nothing', () => {
    const capture = new CaptureTransport({});
    const logger = new Logger({transports: [capture], silent: true});
    logger.critical('into the void');
    expect(capture.entries).toHaveLength(0);
  });
});

describe('BrowserConsole', () => {
  it('routes levels onto the matching console methods', () => {
    const calls: Record<string, unknown[]> = {
      debug: [],
      error: [],
      info: [],
      warn: [],
    };
    const consoleTransport = new BrowserConsole({
      outputInterface: {
        debug: (...args) => void calls['debug']!.push(args[0]),
        error: (...args) => void calls['error']!.push(args[0]),
        info: (...args) => void calls['info']!.push(args[0]),
        warn: (...args) => void calls['warn']!.push(args[0]),
      },
    });
    const logger = new Logger({transports: [consoleTransport]});
    logger.critical('c');
    logger.error('e');
    logger.warn('w');
    logger.info('i');
    logger.debug('d');
    logger.silly('s');
    expect(calls['error']).toEqual(['c', 'e']);
    expect(calls['warn']).toEqual(['w']);
    expect(calls['info']).toEqual(['i']);
    expect(calls['debug']).toEqual(['d', 's']);
  });
});

describe('CollectorTransport', () => {
  function makeSinkLogger(level?: 'critical' | 'error' | 'warn' | 'info') {
    const emitted: LogEmit[] = [];
    const transport = new CollectorTransport({
      pluginId: 'my-plugin',
      sink: {emitLog: emit => void emitted.push(emit)},
      level,
    });
    return {emitted, logger: new Logger({transports: [transport]})};
  }

  it('emits plugin id, level, message and meta as data', () => {
    const {emitted, logger} = makeSinkLogger();
    logger.error('sync failed', {code: 500, retry: true});
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toEqual({
      pluginId: 'my-plugin',
      level: 'error',
      message: 'sync failed',
      data: {code: 500, retry: true},
    });
  });

  it('omits data when there is no meta', () => {
    const {emitted, logger} = makeSinkLogger();
    logger.info('plain');
    expect(emitted[0]!.data).toBeUndefined();
    expect(emitted[0]!.traceId).toBeUndefined();
  });

  it('respects its level threshold', () => {
    const {emitted, logger} = makeSinkLogger('error');
    logger.info('quiet');
    logger.critical('loud');
    expect(emitted.map(emit => emit.level)).toEqual(['critical']);
  });
});
