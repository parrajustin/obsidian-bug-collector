import {requestUrl} from 'obsidian';
import {BugReport} from '../src/collector';
import {uploadBugReport} from '../src/uploader';

const REPORT: BugReport = {
  id: 'abc-0',
  createdTs: Date.UTC(2026, 0, 15, 12, 0, 0),
  description: 'it broke',
  group: null,
  plugin: null,
  logs: [],
  spans: [],
  metrics: [],
  malformedLines: 0,
  unreadableFiles: [],
};

const URL = 'https://example.com/bug-reports';

describe('uploadBugReport', () => {
  it('POSTs the report as JSON and succeeds on a 2xx status', async () => {
    (requestUrl as jest.Mock).mockResolvedValue({status: 201});
    const result = await uploadBugReport(URL, REPORT);
    expect(result.ok).toBe(true);
    expect(requestUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        url: URL,
        method: 'POST',
        contentType: 'application/json',
        body: JSON.stringify(REPORT),
      }),
    );
  });

  it('fails on a non-2xx status', async () => {
    (requestUrl as jest.Mock).mockResolvedValue({status: 500});
    const result = await uploadBugReport(URL, REPORT);
    expect(result.err).toBe(true);
  });

  it('fails when the request itself rejects', async () => {
    (requestUrl as jest.Mock).mockRejectedValue(new Error('offline'));
    const result = await uploadBugReport(URL, REPORT);
    expect(result.err).toBe(true);
  });
});
