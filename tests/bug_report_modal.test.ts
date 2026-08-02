import {App, requestUrl} from 'obsidian';
import {noticeMessages} from './__mocks__/obsidian';
import {FakeClock} from 'standard-ts-lib/src/clock';
import {BugCollector} from '../src/collector';
import {BugReportModal} from '../src/commands/bug_report_modal';
import {BugCollectorSettings, SETTINGS_SCHEMA} from '../src/settings';
import {installFakeVault, FakeVault} from './fake_vault';
import {None, Some} from 'standard-ts-lib/src/optional';

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);

/** Unpack a .tar.gz into {member name -> text}, using node's zlib. */
function readArchive(archive: Uint8Array): Map<string, string> {
  const {gunzipSync} = require('zlib');
  const tar = new Uint8Array(gunzipSync(Buffer.from(archive)));
  const members = new Map<string, string>();
  const decoder = new TextDecoder();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.slice(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const nameBytes = header.slice(0, 100);
    const nameEnd = nameBytes.indexOf(0);
    const name = decoder.decode(
      nameEnd === -1 ? nameBytes : nameBytes.slice(0, nameEnd),
    );
    const sizeText = decoder
      .decode(header.slice(124, 136))
      .replace(/\0.*$/, '');
    const size = parseInt(sizeText.trim(), 8);
    const start = offset + 512;
    members.set(name, decoder.decode(tar.slice(start, start + size)));
    offset = start + Math.ceil(size / 512) * 512;
  }
  return members;
}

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

  function openModal(screenshot?: {
    label: string;
    png: Uint8Array;
    capturedTs: number;
  }): BugReportModal {
    const modal = new BugReportModal(
      app,
      collector,
      settings,
      screenshot === undefined ? None : Some(screenshot),
    );
    modal.open();
    return modal;
  }

  it('previews the captured screenshot so the user sees what is attached', () => {
    const modal = openModal({
      label: 'before',
      // A 1x1 PNG's first bytes; enough to prove the data URL is built.
      png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      capturedTs: T0,
    });
    const image = modal.contentEl.querySelector(
      '.bug-report-screenshot-image',
    ) as HTMLImageElement;
    expect(image).not.toBeNull();
    expect(image.src).toBe('data:image/png;base64,iVBORw==');
    expect(
      modal.contentEl.querySelector('.bug-report-screenshot-label')
        ?.textContent,
    ).toContain('Screenshot attached');
  });

  it('explains when no screenshot could be captured', () => {
    const modal = openModal();
    expect(
      modal.contentEl.querySelector('.bug-report-screenshot-missing')
        ?.textContent,
    ).toContain('No screenshot attached');
    expect(
      modal.contentEl.querySelector('.bug-report-screenshot-image'),
    ).toBeNull();
  });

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

  it('offers every registered plugin, and filters the groups to it', () => {
    collector.register({pluginId: 'sync-plugin', pluginVersion: '3.0.0'});
    collector.register({pluginId: 'other-plugin', pluginVersion: '1.0.0'});
    const modal = openModal();
    const pluginSelect = modal.contentEl.querySelector(
      '.bug-report-plugin',
    ) as HTMLSelectElement;
    expect(Array.from(pluginSelect.options).map(o => o.text)).toEqual([
      'All plugins',
      'other-plugin (v1.0.0)',
      'sync-plugin (v3.0.0)',
    ]);

    // Selecting a plugin narrows the group list to that plugin's groups and
    // turns the catch-all into a per-plugin option.
    pluginSelect.value = 'sync-plugin';
    pluginSelect.dispatchEvent(new Event('change'));
    const labels = Array.from(elements(modal).group.options).map(o => o.text);
    expect(labels[0]).toBe('Everything from sync-plugin (last hour)');
    expect(labels.every(l => !l.includes('other-plugin'))).toBe(true);

    pluginSelect.value = 'other-plugin';
    pluginSelect.dispatchEvent(new Event('change'));
    // other-plugin has no groups, so only its catch-all remains.
    expect(elements(modal).group.options).toHaveLength(1);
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
    // Reports are now .tar.gz archives — verify the real members, unpacked
    // with node's zlib (an implementation independent of our writer).
    expect(reportPath).toMatch(/\.tar\.gz$/);
    const members = readArchive(vault.files.get(reportPath!)!);
    const manifest = JSON.parse(members.get('report.json')!);
    expect(manifest.description).toBe('sync dies every time');
    expect(manifest.group.id).toBe(cycleId);
    expect(manifest.plugin).toBe('sync-plugin');
    const logs = JSON.parse(members.get('logs.json')!);
    expect(
      logs.some((log: {message: string}) => log.message === 'sync exploded'),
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
    // The archive is on disk even though the upload failed.
    expect(reportPath).toBeDefined();
    // Saving/uploading happen AFTER the modal closes (so the "after"
    // screenshot is not of our own modal), so the failure surfaces as a
    // Notice rather than an inline error in a closed modal.
    expect(closed).toHaveBeenCalled();
    expect(
      noticeMessages.some(
        message => message.includes('upload') && message.includes('failed'),
      ),
    ).toBe(true);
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
