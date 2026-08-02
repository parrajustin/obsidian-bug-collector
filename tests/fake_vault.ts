import {App, TFile} from 'obsidian';

/**
 * Wires the jest-mocked obsidian App to an in-memory Map-backed filesystem,
 * so FileUtil (OBSIDIAN mode) and adapter.list behave like a real vault:
 * read/create/modify/trash binary files plus folder listing.
 */
export interface FakeVault {
  files: Map<string, Uint8Array>;
  readText(path: string): string;
  writeText(path: string, content: string): void;
}

export function installFakeVault(app: App): FakeVault {
  const files = new Map<string, Uint8Array>();
  const tfiles = new Map<string, TFile>();
  const vault = app.vault as any;

  const getTFile = (path: string): TFile => {
    let file = tfiles.get(path);
    if (!file) {
      file = new TFile();
      file.path = path;
      tfiles.set(path, file);
    }
    return file;
  };

  vault.getAbstractFileByPath.mockImplementation((path: string) =>
    files.has(path) ? getTFile(path) : null,
  );
  vault.readBinary.mockImplementation(async (file: TFile) => {
    const data = files.get(file.path);
    if (!data) throw new Error(`No such file: ${file.path}`);
    return data.buffer.slice(
      data.byteOffset,
      data.byteOffset + data.byteLength,
    );
  });
  vault.createBinary.mockImplementation(
    async (path: string, data: ArrayBuffer) => {
      files.set(path, new Uint8Array(data));
    },
  );
  vault.modifyBinary.mockImplementation(
    async (file: TFile, data: ArrayBuffer) => {
      files.set(file.path, new Uint8Array(data));
    },
  );
  vault.trash.mockImplementation(async (file: TFile) => {
    files.delete(file.path);
    tfiles.delete(file.path);
  });
  vault.adapter.mkdir.mockResolvedValue(undefined);
  vault.adapter.list.mockImplementation(async (folder: string) => {
    const contained = [...files.keys()].filter(path =>
      path.startsWith(`${folder}/`),
    );
    if (contained.length === 0) {
      throw new Error(`Folder does not exist: ${folder}`);
    }
    return {files: contained, folders: []};
  });

  return {
    files,
    readText: path => new TextDecoder().decode(files.get(path)),
    writeText: (path, content) =>
      void files.set(path, new TextEncoder().encode(content)),
  };
}
