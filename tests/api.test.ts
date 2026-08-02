import {
  BUG_COLLECTOR_API_VERSION,
  BugCollectorApiImpl,
  getBugCollectorApi,
  registerPluginTelemetry,
} from '../src/api';
import type {PluginTelemetryApi} from '../src/api';

describe('BugCollectorApiImpl & helper functions', () => {
  afterEach(() => {
    delete window.bugCollector;
  });

  it('exposes apiVersion and forwards register calls to host', () => {
    const dummyTelemetry = {pluginId: 'test-plugin'} as PluginTelemetryApi;
    const mockHost = {
      register: jest.fn().mockReturnValue(dummyTelemetry),
    };
    const api = new BugCollectorApiImpl(mockHost);

    expect(api.apiVersion).toBe(BUG_COLLECTOR_API_VERSION);
    const result = api.register({
      pluginId: 'test-plugin',
      pluginVersion: '1.0.0',
    });
    expect(mockHost.register).toHaveBeenCalledWith({
      pluginId: 'test-plugin',
      pluginVersion: '1.0.0',
    });
    expect(result).toBe(dummyTelemetry);
  });

  it('getBugCollectorApi and registerPluginTelemetry return Optional', () => {
    expect(getBugCollectorApi().none).toBe(true);
    expect(
      registerPluginTelemetry({pluginId: 'p1', pluginVersion: '1.0.0'}).none,
    ).toBe(true);

    const dummyTelemetry = {pluginId: 'p1'} as PluginTelemetryApi;
    const mockApi = {
      apiVersion: BUG_COLLECTOR_API_VERSION,
      register: jest.fn().mockReturnValue(dummyTelemetry),
    };
    window.bugCollector = mockApi;

    const apiOpt = getBugCollectorApi();
    expect(apiOpt.some).toBe(true);
    if (!apiOpt.some) throw new Error('expected Some');
    expect(apiOpt.safeValue()).toBe(mockApi);

    const handleOpt = registerPluginTelemetry({
      pluginId: 'p1',
      pluginVersion: '1.0.0',
    });
    expect(mockApi.register).toHaveBeenCalledWith({
      pluginId: 'p1',
      pluginVersion: '1.0.0',
    });
    expect(handleOpt.some).toBe(true);
    if (!handleOpt.some) throw new Error('expected Some');
    expect(handleOpt.safeValue()).toBe(dummyTelemetry);
  });
});
