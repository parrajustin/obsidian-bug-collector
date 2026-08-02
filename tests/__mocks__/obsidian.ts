export class App {
  workspace = new Workspace();
  vault = new Vault();
}

export class Vault {
  adapter = new Adapter();
  readBinary = jest.fn();
  modifyBinary = jest.fn();
  createBinary = jest.fn();
  trash = jest.fn();
  getAbstractFileByPath = jest.fn().mockReturnValue(null);
  read = jest.fn().mockResolvedValue('');
  modify = jest.fn().mockResolvedValue(undefined);
  create = jest.fn().mockResolvedValue(undefined);
}

export class Adapter {
  readBinary = jest.fn();
  writeBinary = jest.fn();
  mkdir = jest.fn().mockResolvedValue(undefined);
  list = jest.fn();
  trashSystem = jest.fn();
  trashLocal = jest.fn();
}

export class Workspace {
  getLeavesOfType = jest.fn().mockReturnValue([]);
  getRightLeaf = jest.fn().mockReturnValue(new WorkspaceLeaf());
  revealLeaf = jest.fn();
  detachLeavesOfType = jest.fn();
}

export class WorkspaceLeaf {
  setViewState = jest.fn();
}

export class Plugin {
  app = new App();
  addSettingTab = jest.fn();
  addCommand = jest.fn();
  registerView = jest.fn();
  registerInterval = jest.fn();
  loadData = jest.fn().mockResolvedValue(null);
  saveData = jest.fn().mockResolvedValue(null);
}

export class PluginSettingTab {
  containerEl = document.createElement('div');
  constructor(
    public app: App,
    public plugin: Plugin,
  ) {}
  display() {}
  hide() {}
}

export class TFile {
  path = '';
}

export function normalizePath(path: string): string {
  return path;
}

/**
 * Platform flags. Tests default to MOBILE (isDesktop false) so the
 * screenshot path is skipped unless a test opts in by flipping this.
 */
export const Platform = {
  isDesktop: false,
  isMobile: true,
};

export class TextComponent {
  inputEl = document.createElement('input');
  setPlaceholder() {
    return this;
  }
  setValue(value: string) {
    this.inputEl.value = value;
    return this;
  }
  onChange(cb: (value: string) => unknown) {
    this.inputEl.addEventListener('input', () => void cb(this.inputEl.value));
    return this;
  }
}

export class ButtonComponent {
  buttonEl = document.createElement('button');
  setButtonText(text: string) {
    this.buttonEl.textContent = text;
    return this;
  }
  setCta() {
    this.buttonEl.classList.add('mod-cta');
    return this;
  }
  setDisabled(disabled: boolean) {
    this.buttonEl.disabled = disabled;
    return this;
  }
  onClick(cb: () => unknown) {
    this.buttonEl.addEventListener('click', () => void cb());
    return this;
  }
}

export class Setting {
  settingEl: HTMLElement;
  constructor(public containerEl: HTMLElement) {
    this.settingEl = document.createElement('div');
    containerEl.appendChild(this.settingEl);
  }
  setName() {
    return this;
  }
  setDesc() {
    return this;
  }
  setHeading() {
    return this;
  }
  addText(cb: (component: TextComponent) => unknown) {
    const component = new TextComponent();
    this.settingEl.appendChild(component.inputEl);
    cb(component);
    return this;
  }
  addButton(cb: (component: ButtonComponent) => unknown) {
    const component = new ButtonComponent();
    this.settingEl.appendChild(component.buttonEl);
    cb(component);
    return this;
  }
}

export class Modal {
  contentEl = document.createElement('div');
  constructor(public app: App) {}
  open() {
    this.onOpen();
  }
  close() {
    this.onClose();
  }
  onOpen() {}
  onClose() {}
}

/** Every Notice text shown since the last `noticeMessages.length = 0`. */
export const noticeMessages: string[] = [];

export class Notice {
  constructor(public message: string) {
    noticeMessages.push(message);
  }
}

/** Tests set per-case implementations/return values on this. */
export const requestUrl = jest.fn();
