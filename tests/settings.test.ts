import {App, Plugin} from 'obsidian';
import {Plugin as MockPlugin} from './__mocks__/obsidian';
import {
  BugCollectorSettings,
  BugCollectorSettingTab,
  SETTINGS_SCHEMA,
} from '../src/settings';

describe('SETTINGS_SCHEMA', () => {
  it('defaults to 14-day retention with uploads and OTLP disabled', () => {
    const defaults = SETTINGS_SCHEMA.getDefault();
    expect(defaults.ok).toBe(true);
    expect(defaults.unwrapOr(null)).toEqual({
      version: 1,
      logFolderPath: 'bug-collector',
      retentionDays: 14,
      serverUrl: '',
      flushIntervalSeconds: 5,
      otlpEndpoint: '',
    });
  });

  it('migrates v0 settings by adding a disabled OTLP endpoint', () => {
    const result = SETTINGS_SCHEMA.updateSchema({
      version: 0,
      logFolderPath: 'debug',
      retentionDays: 7,
      serverUrl: 'https://example.com',
      flushIntervalSeconds: 10,
    });
    expect(result.ok).toBe(true);
    expect(result.unwrapOr(null)).toEqual({
      version: 1,
      logFolderPath: 'debug',
      retentionDays: 7,
      serverUrl: 'https://example.com',
      flushIntervalSeconds: 10,
      otlpEndpoint: '',
    });
  });

  it('accepts a valid v1 settings object', () => {
    const result = SETTINGS_SCHEMA.updateSchema({
      version: 1,
      logFolderPath: 'debug',
      retentionDays: 7,
      serverUrl: '',
      flushIntervalSeconds: 10,
      otlpEndpoint: 'http://localhost:4318',
    });
    expect(result.ok).toBe(true);
    expect(result.unwrapOr(null)?.otlpEndpoint).toBe('http://localhost:4318');
  });

  it('rejects null and malformed data (main falls back to defaults)', () => {
    expect(SETTINGS_SCHEMA.updateSchema(null).err).toBe(true);
    expect(SETTINGS_SCHEMA.updateSchema({version: 1, nonsense: true}).err).toBe(
      true,
    );
  });
});

describe('BugCollectorSettingTab', () => {
  function makeTab() {
    const plugin = new MockPlugin() as unknown as Plugin;
    const settings = SETTINGS_SCHEMA.getDefault().unsafeUnwrap();
    const saved: BugCollectorSettings[] = [];
    const tab = new BugCollectorSettingTab(
      new App(),
      plugin,
      settings,
      async value => void saved.push({...value}),
    );
    tab.display();
    return {tab, settings, saved};
  }

  function setInput(tab: BugCollectorSettingTab, cls: string, value: string) {
    const input = tab.containerEl.querySelector(`.${cls}`) as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }

  it('renders one input per setting with the current values', () => {
    const {tab} = makeTab();
    const folder = tab.containerEl.querySelector(
      '.bug-log-folder',
    ) as HTMLInputElement;
    const retention = tab.containerEl.querySelector(
      '.bug-retention-days',
    ) as HTMLInputElement;
    expect(folder.value).toBe('bug-collector');
    expect(retention.value).toBe('14');
    expect(tab.containerEl.querySelector('.bug-server-url')).not.toBeNull();
    expect(tab.containerEl.querySelector('.bug-otlp-url')).not.toBeNull();
    expect(tab.containerEl.querySelector('.bug-flush-interval')).not.toBeNull();
  });

  it('persists edited values', () => {
    const {tab, settings, saved} = makeTab();
    setInput(tab, 'bug-log-folder', 'debug-logs');
    setInput(tab, 'bug-server-url', ' https://example.com/bugs ');
    setInput(tab, 'bug-otlp-url', ' http://localhost:4318 ');
    setInput(tab, 'bug-retention-days', '30');
    setInput(tab, 'bug-flush-interval', '2');
    expect(settings.logFolderPath).toBe('debug-logs');
    expect(settings.serverUrl).toBe('https://example.com/bugs');
    expect(settings.otlpEndpoint).toBe('http://localhost:4318');
    expect(settings.retentionDays).toBe(30);
    expect(settings.flushIntervalSeconds).toBe(2);
    expect(saved.length).toBeGreaterThanOrEqual(5);
  });

  it('ignores junk numeric input instead of persisting it', () => {
    const {tab, settings} = makeTab();
    setInput(tab, 'bug-retention-days', 'lots');
    setInput(tab, 'bug-retention-days', '-3');
    setInput(tab, 'bug-flush-interval', '0');
    expect(settings.retentionDays).toBe(14);
    expect(settings.flushIntervalSeconds).toBe(5);
  });
});
