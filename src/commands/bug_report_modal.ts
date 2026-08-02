import {App, Modal, Notice} from 'obsidian';
import {None, Optional, Some} from 'standard-ts-lib/src/optional';
import {BugCollector} from '../collector';
import {LogGroup} from '../group_registry';
import {CaptureScreenshot, Screenshot} from '../packaging/screenshot';
import {BugCollectorSettings} from '../settings';
import {uploadBugReport} from '../uploader';

/** Dropdown value meaning "no group — just the recent logs". */
const NO_GROUP_VALUE = '';
/** Plugin-dropdown value meaning "do not scope to a plugin". */
const ALL_PLUGINS_VALUE = '';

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
  private pluginSelectEl!: HTMLSelectElement;
  private groupSelectEl!: HTMLSelectElement;
  private submitEl!: HTMLButtonElement;
  private errorEl!: HTMLElement;

  constructor(
    app: App,
    private readonly collector: BugCollector,
    private readonly settings: BugCollectorSettings,
    /** Screenshot taken before this modal opened (desktop only). */
    private readonly screenshotBefore: Optional<Screenshot> = None,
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

    // Which plugin the report is about. Choosing one scopes every signal to
    // it — logs, spans AND metrics — so a report never carries another
    // plugin's telemetry.
    this.pluginSelectEl = contentEl.createEl('select', {
      cls: 'bug-report-plugin',
    });
    this.addOption(this.pluginSelectEl, ALL_PLUGINS_VALUE, 'All plugins');
    for (const plugin of this.collector.getRegisteredPlugins()) {
      this.addOption(
        this.pluginSelectEl,
        plugin.pluginId,
        `${plugin.pluginId} (v${plugin.pluginVersion})`,
      );
    }
    this.pluginSelectEl.addEventListener('change', () => this.renderGroups());

    this.groupSelectEl = contentEl.createEl('select', {
      cls: 'bug-report-group',
    });
    this.renderGroups();

    // Show what was captured, so the user can see exactly what they are
    // about to attach (and notice if it contains something private).
    this.renderScreenshotPreview(contentEl);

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

  /**
   * Preview of the screenshot captured before this modal opened. Rendered as
   * a data URL (no vault write, no network) so the user sees precisely what
   * will be attached. On mobile — or when capture failed — an explanatory
   * note takes its place rather than a silently missing element.
   */
  private renderScreenshotPreview(contentEl: HTMLElement): void {
    const wrapper = contentEl.createDiv({cls: 'bug-report-screenshot'});
    if (!this.screenshotBefore.some) {
      wrapper.createDiv({
        cls: 'bug-report-screenshot-missing',
        text: 'No screenshot attached (unavailable on this platform).',
      });
      return;
    }
    const screenshot = this.screenshotBefore.safeValue();
    wrapper.createDiv({
      cls: 'bug-report-screenshot-label',
      text: 'Screenshot attached to this report:',
    });
    const image = wrapper.createEl('img', {cls: 'bug-report-screenshot-image'});
    image.alt = 'Screen captured when the bug report was started';
    image.src = `data:image/png;base64,${base64(screenshot.png)}`;
  }

  /** The plugin currently selected, or None for "All plugins". */
  private selectedPlugin(): Optional<string> {
    const value = this.pluginSelectEl.value;
    return value === ALL_PLUGINS_VALUE ? None : Some(value);
  }

  /**
   * (Re)build the group list for the selected plugin. With a plugin chosen
   * only its groups are offered, and the catch-all becomes "everything from
   * that plugin" instead of everything from everyone.
   */
  private renderGroups(): void {
    this.groupSelectEl.empty();
    const plugin = this.selectedPlugin();
    this.addOption(
      this.groupSelectEl,
      NO_GROUP_VALUE,
      plugin.some
        ? `Everything from ${plugin.safeValue()} (last hour)`
        : 'Recent logs (last hour, all plugins)',
    );
    const groups = this.collector
      .getGroups()
      .filter(group => !plugin.some || group.pluginId === plugin.safeValue());
    for (const group of groups) {
      this.addOption(this.groupSelectEl, group.id, groupLabel(group));
    }
  }

  private addOption(
    select: HTMLSelectElement,
    value: string,
    label: string,
  ): void {
    const option = select.createEl('option');
    option.value = value;
    option.text = label;
  }

  private updateSubmit(): void {
    this.submitEl.disabled = this.descriptionEl.value.trim() === '';
  }

  /** Inline error + Notice. Only valid while the modal is still open. */
  private showError(message: string): void {
    this.errorEl.setText(message);
    this.errorEl.style.display = '';
    new Notice(message);
  }

  /**
   * Failures that happen AFTER the modal closed (saving and uploading run
   * post-close, so the "after" screenshot is not of our own modal). The
   * inline error element is detached by then, so a Notice is the only
   * surface that can still reach the user.
   */
  private reportAfterClose(message: string): void {
    new Notice(message);
  }

  private async submit(): Promise<void> {
    const description = this.descriptionEl.value.trim();
    if (description === '') return;
    const groupId =
      this.groupSelectEl.value === NO_GROUP_VALUE
        ? null
        : this.groupSelectEl.value;
    const plugin = this.selectedPlugin();
    this.submitEl.disabled = true;

    const report = await this.collector.buildBugReport(
      description,
      groupId,
      plugin.some ? plugin.safeValue() : undefined,
    );
    if (report.err) {
      this.showError(`Failed to build bug report: ${report.val.message}`);
      this.updateSubmit();
      return;
    }

    // Close FIRST, then capture: the second screenshot is meant to show the
    // app without this modal covering it. A rejected build above leaves the
    // modal open instead, so the user can retry.
    this.close();
    const screenshots = await this.collectScreenshots();

    const saved = await this.collector.saveBugReport(
      report.safeUnwrap(),
      screenshots,
    );
    if (saved.err) {
      this.reportAfterClose(`Failed to save bug report: ${saved.val.message}`);
      return;
    }
    const bundle = saved.safeUnwrap();

    if (this.settings.serverUrl !== '') {
      const uploaded = await uploadBugReport(
        this.settings.serverUrl,
        report.safeUnwrap(),
      );
      if (uploaded.err) {
        // The archive is safe on disk; the failed upload must not lose it.
        this.reportAfterClose(
          `Bug report saved to ${bundle.path} but the upload ` +
            `failed: ${uploaded.val.message}`,
        );
        return;
      }
      new Notice(`Bug report saved to ${bundle.path} and uploaded`);
      return;
    }
    new Notice(`Bug report saved to ${bundle.path}`);
  }

  /**
   * The before/after pair: "before" was taken by the command before this
   * modal opened (the screen showing the bug), "after" is taken once the
   * modal is gone. Both are best-effort — desktop only, never fatal.
   */
  private async collectScreenshots(): Promise<Screenshot[]> {
    const screenshots: Screenshot[] = [];
    if (this.screenshotBefore.some) {
      screenshots.push(this.screenshotBefore.safeValue());
    }
    const after = await CaptureScreenshot('after', Date.now());
    if (after.some) screenshots.push(after.safeValue());
    return screenshots;
  }
}

function groupLabel(group: LogGroup): string {
  const nesting = group.parentId === null ? '' : '↳ ';
  const state = group.endTs === null ? 'active' : 'ended';
  const started = new Date(group.startTs).toISOString();
  return `${nesting}${group.pluginId}: ${group.name} (${state}, ${started})`;
}

/**
 * Base64 without Node's Buffer (mobile has no Node): chunked so a large PNG
 * cannot blow the argument limit of String.fromCharCode.
 */
function base64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}
