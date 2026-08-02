import {App, Modal, Notice} from 'obsidian';
import {BugCollector} from '../collector';
import {LogGroup} from '../group_registry';
import {BugCollectorSettings} from '../settings';
import {uploadBugReport} from '../uploader';

/** Dropdown value meaning "no group — just the recent logs". */
const NO_GROUP_VALUE = '';

/**
 * The "Create Bug Report" modal: a description textbox plus a dropdown of
 * the current (and recently ended) debug groups. Submitting composes the
 * report from the chosen group's logs, saves it into the reports folder, and
 * uploads it to the configured server (if any).
 *
 * This modal is a top-level caller: StatusErrors surface here as Notices and
 * an inline error line instead of bubbling further.
 */
export class BugReportModal extends Modal {
  /** The in-flight submit, exposed so tests can await completion. */
  submitPromise: Promise<void> | null = null;

  private descriptionEl!: HTMLTextAreaElement;
  private groupSelectEl!: HTMLSelectElement;
  private submitEl!: HTMLButtonElement;
  private errorEl!: HTMLElement;

  constructor(
    app: App,
    private readonly collector: BugCollector,
    private readonly settings: BugCollectorSettings,
  ) {
    super(app);
  }

  override onOpen(): void {
    const {contentEl} = this;
    contentEl.empty();
    contentEl.createEl('h3', {text: 'Create bug report'});

    this.descriptionEl = contentEl.createEl('textarea', {
      cls: 'bug-report-description',
    });
    this.descriptionEl.placeholder = 'Explain the bug: what happened?';
    this.descriptionEl.addEventListener('input', () => this.updateSubmit());

    this.groupSelectEl = contentEl.createEl('select', {
      cls: 'bug-report-group',
    });
    this.addGroupOption(NO_GROUP_VALUE, 'Recent logs (last hour, all plugins)');
    for (const group of this.collector.getGroups()) {
      this.addGroupOption(group.id, groupLabel(group));
    }

    this.errorEl = contentEl.createDiv({cls: 'bug-report-error'});
    this.errorEl.style.display = 'none';

    this.submitEl = contentEl.createEl('button', {
      cls: 'bug-report-submit',
      text: 'Create report',
    });
    this.submitEl.classList.add('mod-cta');
    this.submitEl.disabled = true;
    this.submitEl.addEventListener('click', () => {
      this.submitPromise = this.submit();
    });
  }

  override onClose(): void {
    this.contentEl.empty();
  }

  private addGroupOption(value: string, label: string): void {
    const option = this.groupSelectEl.createEl('option');
    option.value = value;
    option.text = label;
  }

  private updateSubmit(): void {
    this.submitEl.disabled = this.descriptionEl.value.trim() === '';
  }

  private showError(message: string): void {
    this.errorEl.setText(message);
    this.errorEl.style.display = '';
    new Notice(message);
  }

  private async submit(): Promise<void> {
    const description = this.descriptionEl.value.trim();
    if (description === '') return;
    const groupId =
      this.groupSelectEl.value === NO_GROUP_VALUE
        ? null
        : this.groupSelectEl.value;
    this.submitEl.disabled = true;

    const report = await this.collector.buildBugReport(description, groupId);
    if (report.err) {
      this.showError(`Failed to build bug report: ${report.val.message}`);
      this.updateSubmit();
      return;
    }
    const saved = await this.collector.saveBugReport(report.safeUnwrap());
    if (saved.err) {
      this.showError(`Failed to save bug report: ${saved.val.message}`);
      this.updateSubmit();
      return;
    }

    if (this.settings.serverUrl !== '') {
      const uploaded = await uploadBugReport(
        this.settings.serverUrl,
        report.safeUnwrap(),
      );
      if (uploaded.err) {
        // The report is safe on disk; the failed upload must not lose it.
        this.showError(
          `Bug report saved to ${saved.safeUnwrap()} but the upload ` +
            `failed: ${uploaded.val.message}`,
        );
        this.updateSubmit();
        return;
      }
      new Notice(`Bug report saved to ${saved.safeUnwrap()} and uploaded`);
    } else {
      new Notice(`Bug report saved to ${saved.safeUnwrap()}`);
    }
    this.close();
  }
}

function groupLabel(group: LogGroup): string {
  const nesting = group.parentId === null ? '' : '↳ ';
  const state = group.endTs === null ? 'active' : 'ended';
  const started = new Date(group.startTs).toISOString();
  return `${nesting}${group.pluginId}: ${group.name} (${state}, ${started})`;
}
