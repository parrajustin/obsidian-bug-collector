import {App, requestUrl} from 'obsidian';
import {noticeMessages} from './__mocks__/obsidian';
import {FakeClock} from 'standard-ts-lib/src/clock';
import {BugCollector} from '../src/collector';
import {BugReportModal} from '../src/commands/bug_report_modal';
import {BugCollectorSettings, SETTINGS_SCHEMA} from '../src/settings';
import {installFakeVault, FakeVault} from './fake_vault';

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);

describe('BugReportModal', () => {
  let app: App;
  let vault: FakeVault;
  let collector: BugCollector;
  let settings: BugCollectorSettings;
  let cycleId: string;

  beforeEach(() => {
    noticeMessages.length = 0;
    app = new App();
    vault = installFakeVault(app);
    collector = new BugCollector(
      app,
      {logFolderPath: 'bug-collector'},
      new FakeClock(T0),
    );
    settings = SETTINGS_SCHEMA.getDefault().unsafeUnwrap();

    const logger = collector.getLogger('sync-plugin');
    logger.start();
    cycleId = logger.startGroup('cycle');
    logger.error('sync exploded');
  });

  function openModal(): BugReportModal {
    const modal = new BugReportModal(app, collector, settings);
    modal.open();
    return modal;
  }

  function elements(modal: BugReportModal) {
    return {
      description: modal.contentEl.querySelector(
        '.bug-report-description',
      ) as HTMLTextAreaElement,
      group: modal.contentEl.querySelector(
        '.bug-report-group',
      ) as HTMLSelectElement,
      submit: modal.contentEl.querySelector(
        '.bug-report-submit',
      ) as HTMLButtonElement,
      error: modal.contentEl.querySelector('.bug-report-error') as HTMLElement,
    };
  }

  function describeBug(modal: BugReportModal, text: string) {
    const {description} = elements(modal);
    description.value = text;
    description.dispatchEvent(new Event('input'));
  }

  it('lists the no-group option plus every known group', () => {
    const modal = openModal();
    const {group} = elements(modal);
    const labels = Array.from(group.options).map(option => option.text);
    // "recent logs" + session + cycle.
    expect(labels).toHaveLength(3);
    expect(labels[0]).toContain('Recent logs');
    expect(labels.some(label => label.includes('cycle'))).toBe(true);
    // Sub-groups are visually nested.
    expect(labels.find(label => label.includes('cycle'))).toContain('↳');
  });

  it('keeps submit disabled until a description is entered', () => {
    const modal = openModal();
    expect(elements(modal).submit.disabled).toBe(true);
    describeBug(modal, 'something broke');
    expect(elements(modal).submit.disabled).toBe(false);
    describeBug(modal, '   ');
    expect(elements(modal).submit.disabled).toBe(true);
  });

  it('saves a report for the selected group without uploading when no server is set', async () => {
    const modal = openModal();
    const closed = jest.spyOn(modal, 'close');
    describeBug(modal, 'sync dies every time');
    elements(modal).group.value = cycleId;
    elements(modal).submit.click();
    await modal.submitPromise;

    const reportPath = [...vault.files.keys()].find(path =>
      path.startsWith('bug-collector/reports/'),
    );
    expect(reportPath).toBeDefined();
    const report = JSON.parse(vault.readText(reportPath!));
    expect(report.description).toBe('sync dies every time');
    expect(report.group.id).toBe(cycleId);
    expect(
      report.logs.some(
        (log: {message: string}) => log.message === 'sync exploded',
      ),
    ).toBe(true);
    expect(requestUrl).not.toHaveBeenCalled();
    expect(noticeMessages.some(message => message.includes('saved'))).toBe(
      true,
    );
    expect(closed).toHaveBeenCalled();
  });

  it('uploads the report when a server URL is configured', async () => {
    settings.serverUrl = 'https://example.com/bugs';
    (requestUrl as jest.Mock).mockResolvedValue({status: 200});
    const modal = openModal();
    describeBug(modal, 'upload me');
    elements(modal).submit.click();
    await modal.submitPromise;

    expect(requestUrl).toHaveBeenCalledWith(
      expect.objectContaining({url: 'https://example.com/bugs'}),
    );
    expect(noticeMessages.some(m => m.includes('uploaded'))).toBe(true);
  });

  it('keeps the local report and shows the error when the upload fails', async () => {
    settings.serverUrl = 'https://example.com/bugs';
    (requestUrl as jest.Mock).mockResolvedValue({status: 503});
    const modal = openModal();
    const closed = jest.spyOn(modal, 'close');
    describeBug(modal, 'flaky server');
    elements(modal).submit.click();
    await modal.submitPromise;

    const reportPath = [...vault.files.keys()].find(path =>
      path.startsWith('bug-collector/reports/'),
    );
    expect(reportPath).toBeDefined();
    const {error, submit} = elements(modal);
    expect(error.style.display).not.toBe('none');
    expect(error.textContent).toContain('upload');
    expect(submit.disabled).toBe(false);
    expect(closed).not.toHaveBeenCalled();
  });

  it('surfaces report-build failures inline', async () => {
    (app.vault.createBinary as jest.Mock).mockImplementation(async () => {
      throw new Error('disk full');
    });
    const modal = openModal();
    describeBug(modal, 'doomed');
    elements(modal).submit.click();
    await modal.submitPromise;

    const {error} = elements(modal);
    expect(error.style.display).not.toBe('none');
    expect(noticeMessages.some(m => m.includes('Failed'))).toBe(true);
  });
});
