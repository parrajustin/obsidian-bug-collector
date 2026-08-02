/**
 * End-to-end test for the Bug Collector, driving a REAL Obsidian AppImage
 * through puppeteer-core (headless under Xvfb in Docker).
 *
 * The flow, in one sentence: a FAKE plugin registers with the collector and
 * emits logs + spans + metrics into a couple of groups, the E2E runs the
 * `Create Bug Report` command, asserts the modal's contents (description box,
 * plugin dropdown, group dropdown with several entries, screenshot preview),
 * submits it, and then unpacks the produced `.tar.gz` and compares its
 * contents against a GOLDEN package.
 *
 * Modelled on obsidian-hanzi-practice/tests/e2e_runner.ts — including its
 * hard-won gotchas: obsidian.json lives at <user-data-dir>/obsidian.json,
 * plugins are enabled through the API rather than the trust modal, and the
 * workspace page is found by polling for layoutReady rather than by URL.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as cp from 'child_process';
import * as zlib from 'zlib';
import * as net from 'net';
import puppeteer, {type Page} from 'puppeteer-core';
import {PNG} from 'pngjs';
import pixelmatch from 'pixelmatch';

const DEBUG_PORT = 9227; // distinct from hanzi's 9225/9226
const REPO = path.join(__dirname, '..');
const LOG_PATH = path.join(REPO, 'e2e-run.log');
const DUMPS_DIR = path.join(REPO, 'dumps');
const GOLDEN_DIR = path.join(REPO, 'tests', '__goldens__');
const GOLDEN_PACKAGE = path.join(GOLDEN_DIR, 'expected-package.json');
const FAKE_PLUGIN_ID = 'fake-telemetry-plugin';

try {
  fs.writeFileSync(LOG_PATH, '');
} catch (e) {}
function log(...args: any[]) {
  const line = args
    .map(a => (typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ');
  console.log(line);
  try {
    fs.appendFileSync(LOG_PATH, line + '\n');
  } catch (e) {}
}

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
  log(`  ok: ${message}`);
}

const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

let dumpCount = 0;
async function dump(page: Page, label: string) {
  dumpCount++;
  const base = path.join(
    DUMPS_DIR,
    `${String(dumpCount).padStart(2, '0')}-${label}`,
  );
  try {
    await page.screenshot({path: `${base}.png` as `${string}.png`});
    fs.writeFileSync(`${base}.html`, await page.content());
  } catch (e: any) {
    log('dump failed:', e.message);
  }
}

/**
 * Screenshot + golden comparison. Visual diffs are ADVISORY (fonts/GPU/DPI
 * vary between environments); the functional assertions decide pass/fail.
 * E2E_STRICT_VISUAL=1 makes them fatal.
 */
async function takeAndCompareScreenshot(page: Page, name: string) {
  await dump(page, name);
  const shotPath = path.join(REPO, `${name}.png`);
  await page.screenshot({path: shotPath as `${string}.png`});
  const goldenPath = path.join(GOLDEN_DIR, `${name}.png`);
  if (!fs.existsSync(goldenPath)) {
    log(`Golden for ${name} not found, saving new golden.`);
    fs.mkdirSync(GOLDEN_DIR, {recursive: true});
    fs.copyFileSync(shotPath, goldenPath);
    return;
  }
  const actual = PNG.sync.read(fs.readFileSync(shotPath));
  const golden = PNG.sync.read(fs.readFileSync(goldenPath));
  const strict = process.env.E2E_STRICT_VISUAL === '1';
  if (actual.width !== golden.width || actual.height !== golden.height) {
    const msg = `[visual] size mismatch for ${name}: expected ${golden.width}x${golden.height}, got ${actual.width}x${actual.height}`;
    if (strict) throw new Error(msg);
    log('WARN', msg);
    return;
  }
  const diff = new PNG({width: actual.width, height: actual.height});
  const differing = pixelmatch(
    actual.data,
    golden.data,
    diff.data,
    actual.width,
    actual.height,
    {threshold: 0.1},
  );
  if (differing > 500) {
    const diffPath = path.join(REPO, `${name}-diff.png`);
    fs.writeFileSync(diffPath, PNG.sync.write(diff));
    const msg = `[visual] ${name}: ${differing} pixels differ vs golden. Diff saved to ${diffPath}`;
    if (strict) throw new Error(msg);
    log('WARN', msg);
  } else {
    log(`[visual] ${name} matches golden (${differing} px diff).`);
  }
}

function reapTestObsidian() {
  // pkill is blocked for the harness shell but not for this node process.
  try {
    cp.execSync('pkill -9 -f squashfs-root/obsidian');
  } catch (e) {}
}

function portInUse(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.createConnection({port, host: '127.0.0.1'});
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
    setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 500);
  });
}

async function killLingeringObsidian() {
  reapTestObsidian();
  for (let i = 0; i < 20 && (await portInUse(DEBUG_PORT)); i++) {
    await delay(500);
  }
}

// --- the golden PACKAGE ---------------------------------------------------
// A bug report archive contains timestamps, ids and hashes that legitimately
// change every run, so the golden is a NORMALIZED view of it: the member
// list, plus the structural facts we care about (which plugin, which group,
// which log messages, which span and metric names).
interface PackageSummary {
  members: string[];
  plugin: string | null;
  groupName: string | null;
  groupPluginId: string | null;
  description: string;
  logMessages: string[];
  logLevels: string[];
  spanNames: string[];
  metricNames: string[];
  baggageKeys: string[];
  hasScreenshotBefore: boolean;
  counts: {logs: number; spans: number; metrics: number};
}

/** Unpack a .tar.gz into {member -> bytes} with a tiny ustar reader. */
function untarGz(archive: Buffer): Map<string, Buffer> {
  const tar = zlib.gunzipSync(archive);
  const members = new Map<string, Buffer>();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(b => b === 0)) break;
    const rawName = header.subarray(0, 100);
    const nameEnd = rawName.indexOf(0);
    const name = rawName
      .subarray(0, nameEnd === -1 ? rawName.length : nameEnd)
      .toString('utf8');
    const size = parseInt(
      header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim(),
      8,
    );
    const start = offset + 512;
    members.set(name, tar.subarray(start, start + size));
    offset = start + Math.ceil(size / 512) * 512;
  }
  return members;
}

function summarizePackage(archive: Buffer): PackageSummary {
  const members = untarGz(archive);
  const json = (name: string) =>
    JSON.parse(members.get(name)!.toString('utf8'));
  const manifest = json('report.json');
  const logs = json('logs.json') as Array<{
    message: string;
    level: string;
    baggage?: Record<string, unknown>;
  }>;
  const spans = json('spans.json') as Array<{name: string}>;
  const metrics = json('metrics.json') as Array<{name: string}>;
  const baggageKeys = new Set<string>();
  for (const entry of logs) {
    for (const key of Object.keys(entry.baggage ?? {})) baggageKeys.add(key);
  }
  return {
    members: [...members.keys()].sort(),
    plugin: manifest.plugin,
    groupName: manifest.group?.name ?? null,
    groupPluginId: manifest.group?.pluginId ?? null,
    description: manifest.description,
    logMessages: logs.map(l => l.message).sort(),
    logLevels: [...new Set(logs.map(l => l.level))].sort(),
    spanNames: spans.map(s => s.name).sort(),
    metricNames: metrics.map(m => m.name).sort(),
    baggageKeys: [...baggageKeys].sort(),
    hasScreenshotBefore: members.has('screenshots/before.png'),
    counts: manifest.counts,
  };
}

function comparePackageToGolden(summary: PackageSummary) {
  const regen = process.env.E2E_REGEN_GOLDENS === '1';
  if (regen || !fs.existsSync(GOLDEN_PACKAGE)) {
    fs.mkdirSync(GOLDEN_DIR, {recursive: true});
    fs.writeFileSync(GOLDEN_PACKAGE, JSON.stringify(summary, null, 2) + '\n');
    log(`Golden package written to ${GOLDEN_PACKAGE}`);
    return;
  }
  const golden = JSON.parse(fs.readFileSync(GOLDEN_PACKAGE, 'utf8'));
  const actual = JSON.stringify(summary, null, 2);
  const expected = JSON.stringify(golden, null, 2);
  if (actual !== expected) {
    const actualPath = path.join(REPO, 'actual-package.json');
    fs.writeFileSync(actualPath, actual + '\n');
    throw new Error(
      'Packaged bug report does not match the golden package.\n' +
        `  expected: ${GOLDEN_PACKAGE}\n  actual:   ${actualPath}\n` +
        `--- expected ---\n${expected}\n--- actual ---\n${actual}`,
    );
  }
  log('  ok: packaged bug report matches the golden package');
}

async function run() {
  await killLingeringObsidian();
  fs.rmSync(DUMPS_DIR, {recursive: true, force: true});
  fs.mkdirSync(DUMPS_DIR, {recursive: true});

  const vaultPath = path.join(REPO, 'test_vault');
  const profilePath = '/tmp/obsidian-bug-collector-profile';
  if (fs.existsSync(vaultPath)) {
    // Wipe CONTENTS, not the dir: it is a bind mount under docker (EBUSY).
    for (const name of fs.readdirSync(vaultPath)) {
      fs.rmSync(path.join(vaultPath, name), {recursive: true, force: true});
    }
  }
  fs.rmSync(profilePath, {recursive: true, force: true});

  // --- install the plugin under test + the fake telemetry plugin ---
  const pluginsDir = path.join(vaultPath, '.obsidian', 'plugins');
  const collectorDir = path.join(pluginsDir, 'bug-collector');
  const fakeDir = path.join(pluginsDir, FAKE_PLUGIN_ID);
  fs.mkdirSync(collectorDir, {recursive: true});
  fs.mkdirSync(fakeDir, {recursive: true});
  for (const file of ['main.js', 'manifest.json', 'styles.css']) {
    fs.copyFileSync(path.join(REPO, file), path.join(collectorDir, file));
  }
  for (const file of ['main.js', 'manifest.json']) {
    fs.copyFileSync(
      path.join(__dirname, 'e2e', 'fake_plugin', file),
      path.join(fakeDir, file),
    );
  }
  fs.writeFileSync(
    path.join(vaultPath, '.obsidian', 'app.json'),
    JSON.stringify({safeMode: false}),
  );

  // Obsidian's vault registry lives at <user-data-dir>/obsidian.json.
  fs.mkdirSync(profilePath, {recursive: true});
  fs.writeFileSync(
    path.join(profilePath, 'obsidian.json'),
    JSON.stringify(
      {
        vaults: {
          'bug-collector-e2e': {path: vaultPath, ts: Date.now(), open: true},
        },
      },
      null,
      2,
    ),
  );

  log('Starting Obsidian...');
  const child = cp.spawn(
    path.join(REPO, 'squashfs-root', 'obsidian'),
    [
      vaultPath,
      `--user-data-dir=${profilePath}`,
      `--remote-debugging-port=${DEBUG_PORT}`,
      '--remote-allow-origins=*',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--ozone-platform=x11',
    ],
    {detached: true, stdio: 'pipe'},
  );
  child.stdout.on('data', d => log('OBSIDIAN:', d.toString().trim()));
  child.stderr.on('data', d => log('OBSIDIAN ERR:', d.toString().trim()));
  child.unref();
  await delay(10000);

  log('Connecting Puppeteer...');
  let browser: any = null;
  for (let i = 0; i < 30 && !browser; i++) {
    try {
      browser = await puppeteer.connect({
        browserURL: `http://127.0.0.1:${DEBUG_PORT}`,
        defaultViewport: null,
      });
    } catch (e: any) {
      await delay(2000);
    }
  }
  if (!browser) {
    throw new Error(`Could not connect to Obsidian on port ${DEBUG_PORT}`);
  }

  const findWorkspacePage = async (timeoutMs: number): Promise<Page | null> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (const target of browser.targets()) {
        if (target.type() !== 'page') continue;
        let candidate: Page | null = null;
        try {
          candidate = await target.page();
        } catch (e) {
          continue;
        }
        if (!candidate) continue;
        try {
          const ready = await candidate.evaluate(() => {
            const w = window as any;
            return !!(w.app && w.app.workspace && w.app.workspace.layoutReady);
          });
          if (ready) return candidate;
        } catch (e) {}
      }
      await delay(2000);
    }
    return null;
  };

  const page = await findWorkspacePage(60000);
  if (!page) throw new Error('No loaded Obsidian workspace page found');
  page.on('console', (m: any) => log('PAGE LOG:', m.text()));
  page.on('pageerror', (e: any) => log('PAGE ERROR:', e.toString()));
  log('Connected to loaded Obsidian workspace.');

  // ---------------------------------------------------------------- STEP 1
  log('\nSTEP 1: enable both plugins deterministically (API, not the modal)');
  await page.evaluate(async (fakeId: string) => {
    const app = (window as any).app;
    await app.plugins.setEnable(true);
    await app.plugins.enablePluginAndSave('bug-collector');
    await app.plugins.enablePluginAndSave(fakeId);
  }, FAKE_PLUGIN_ID);
  await delay(3000);

  const enabled = await page.evaluate((fakeId: string) => {
    const app = (window as any).app;
    return {
      collector: !!app.plugins.plugins['bug-collector'],
      fake: !!app.plugins.plugins[fakeId],
      api: typeof (window as any).bugCollector?.register === 'function',
      apiVersion: (window as any).bugCollector?.apiVersion,
      fakeState: (window as any).fakePluginState,
    };
  }, FAKE_PLUGIN_ID);
  log('  plugin state:', enabled);
  assert(enabled.collector, 'bug-collector plugin is loaded');
  assert(enabled.fake, 'fake telemetry plugin is loaded');
  assert(enabled.api, 'window.bugCollector.register is exposed');
  assert(enabled.apiVersion === 3, 'the global API reports apiVersion 3');
  assert(
    enabled.fakeState?.registered === true,
    'the fake plugin registered with the collector',
  );
  await takeAndCompareScreenshot(page, 'step1-plugins-enabled');

  // ---------------------------------------------------------------- STEP 2
  log('\nSTEP 2: the fake plugin produced groups, logs, spans and metrics');
  // Metrics export on an interval; force a flush through the API instead of
  // waiting for it.
  await page.evaluate(async () => {
    const collector = (window as any).app.plugins.plugins['bug-collector']
      .collector;
    await collector.flush();
  });
  const groups = await page.evaluate(() => {
    const collector = (window as any).app.plugins.plugins['bug-collector']
      .collector;
    return collector.getGroups().map((g: any) => ({
      name: g.name,
      pluginId: g.pluginId,
      ended: g.endTs !== null,
    }));
  });
  log('  groups:', groups);
  const fakeGroups = groups.filter((g: any) => g.pluginId === FAKE_PLUGIN_ID);
  assert(
    fakeGroups.length >= 3,
    `the fake plugin has several groups to choose from (got ${fakeGroups.length})`,
  );
  assert(
    fakeGroups.some((g: any) => g.name === 'upload cycle'),
    'the "upload cycle" sub-group exists',
  );
  assert(
    fakeGroups.some((g: any) => g.name === 'cleanup cycle'),
    'the "cleanup cycle" sub-group exists',
  );

  // ---------------------------------------------------------------- STEP 3
  log('\nSTEP 3: run the Create Bug Report command; inspect the modal');
  // Obsidian may pop its own modal (auto-update notice). Close anything open
  // first so the golden captures OUR modal, not Obsidian's.
  const dismissed = await page.evaluate(() => {
    const open = Array.from(document.querySelectorAll('.modal-container'));
    for (const el of open) {
      const close = el.querySelector(
        '.modal-close-button',
      ) as HTMLElement | null;
      if (close) close.click();
      else el.remove();
    }
    return open.length;
  });
  if (dismissed > 0)
    log(`  dismissed ${dismissed} pre-existing Obsidian modal(s)`);
  await page.evaluate(() => {
    (window as any).app.commands.executeCommandById(
      'bug-collector:create-bug-report',
    );
  });
  // Poll for OUR modal rather than sleeping: the screenshot capture runs
  // before it opens, and Obsidian may have its own modal up (e.g. the
  // auto-update notice), so `.modal-container` alone is not ours.
  await page.waitForSelector('.bug-report-description', {timeout: 30000});
  await delay(500); // let the preview image decode

  const modal = await page.evaluate(() => {
    // Scope to the container that actually holds our modal.
    const el = document
      .querySelector('.bug-report-description')!
      .closest('.modal-container');
    if (!el) return null;
    const options = (selector: string) =>
      Array.from(el.querySelectorAll(`${selector} option`)).map(
        o => (o as HTMLOptionElement).text,
      );
    const image = el.querySelector(
      '.bug-report-screenshot-image',
    ) as HTMLImageElement | null;
    return {
      hasDescription: !!el.querySelector('.bug-report-description'),
      descriptionPlaceholder: (
        el.querySelector('.bug-report-description') as HTMLTextAreaElement
      )?.placeholder,
      pluginOptions: options('.bug-report-plugin'),
      groupOptions: options('.bug-report-group'),
      screenshotSrcPrefix: image?.src.slice(0, 22) ?? null,
      screenshotMissingNote:
        el.querySelector('.bug-report-screenshot-missing')?.textContent ?? null,
      submitDisabled: (
        el.querySelector('.bug-report-submit') as HTMLButtonElement
      )?.disabled,
    };
  });
  log('  modal:', modal);
  assert(modal !== null, 'the bug report modal opened');
  assert(modal!.hasDescription, 'the modal shows a description textbox');
  assert(
    (modal!.descriptionPlaceholder ?? '').includes('Explain the bug'),
    'the description box prompts for an explanation',
  );
  assert(
    modal!.pluginOptions.some(o => o.startsWith(FAKE_PLUGIN_ID)),
    'the plugin dropdown lists the fake plugin',
  );
  assert(
    modal!.groupOptions.length >= 3,
    `the group dropdown offers several groups (got ${modal!.groupOptions.length})`,
  );
  assert(
    modal!.groupOptions.some(o => o.includes('upload cycle')),
    'the group dropdown includes the "upload cycle" group',
  );
  assert(modal!.submitDisabled === true, 'submit starts disabled');
  // The screenshot preview: either a real PNG data URL, or the explicit
  // "unavailable" note (Electron may not expose a capture bridge).
  const hasPreview = modal!.screenshotSrcPrefix === 'data:image/png;base64,';
  log(
    hasPreview
      ? '  screenshot preview: PNG data URL present'
      : `  screenshot preview: unavailable -> "${modal!.screenshotMissingNote}"`,
  );
  assert(
    hasPreview || (modal!.screenshotMissingNote ?? '').length > 0,
    'the modal either previews the screenshot or explains its absence',
  );
  await takeAndCompareScreenshot(page, 'step3-bug-report-modal');

  // ---------------------------------------------------------------- STEP 4
  log('\nSTEP 4: scope to the fake plugin and its "upload cycle" group');
  await page.evaluate((fakeId: string) => {
    const el = document
      .querySelector('.bug-report-description')!
      .closest('.modal-container')!;
    const pluginSelect = el.querySelector(
      '.bug-report-plugin',
    ) as HTMLSelectElement;
    pluginSelect.value = fakeId;
    pluginSelect.dispatchEvent(new Event('change'));
    const groupSelect = el.querySelector(
      '.bug-report-group',
    ) as HTMLSelectElement;
    const uploadOption = Array.from(groupSelect.options).find(o =>
      o.text.includes('upload cycle'),
    )!;
    groupSelect.value = uploadOption.value;
    const description = el.querySelector(
      '.bug-report-description',
    ) as HTMLTextAreaElement;
    description.value = 'Uploads fail with a 500 every time';
    description.dispatchEvent(new Event('input'));
  }, FAKE_PLUGIN_ID);
  await delay(300);

  const scoped = await page.evaluate(() => {
    const el = document
      .querySelector('.bug-report-description')!
      .closest('.modal-container')!;
    return {
      groupOptions: Array.from(
        el.querySelectorAll('.bug-report-group option'),
      ).map(o => (o as HTMLOptionElement).text),
      submitDisabled: (
        el.querySelector('.bug-report-submit') as HTMLButtonElement
      ).disabled,
    };
  });
  assert(
    scoped.groupOptions[0]!.includes(`Everything from ${FAKE_PLUGIN_ID}`),
    'choosing a plugin turns the catch-all into a per-plugin option',
  );
  assert(
    scoped.groupOptions.every(o => !o.includes('bug-collector:')),
    'the group list no longer offers another plugin groups',
  );
  assert(!scoped.submitDisabled, 'submit enables once a description is typed');
  await takeAndCompareScreenshot(page, 'step4-modal-scoped-to-plugin');

  // ---------------------------------------------------------------- STEP 5
  log('\nSTEP 5: submit and wait for the archive to be written');
  await page.evaluate(() => {
    (document.querySelector('.bug-report-submit') as HTMLButtonElement).click();
  });
  const reportsDir = path.join(vaultPath, 'bug-collector', 'reports');
  let archivePath = '';
  for (let i = 0; i < 40 && archivePath === ''; i++) {
    await delay(500);
    if (fs.existsSync(reportsDir)) {
      const found = fs
        .readdirSync(reportsDir)
        .filter(f => f.endsWith('.tar.gz'));
      if (found.length > 0) archivePath = path.join(reportsDir, found[0]!);
    }
  }
  assert(archivePath !== '', 'a .tar.gz bug report was written to the vault');
  log('  archive:', path.basename(archivePath));
  assert(
    /^bug-report-\d{8}T\d{6}Z-[0-9a-f]{12}\.tar\.gz$/.test(
      path.basename(archivePath),
    ),
    'the archive is named bug-report-<timestamp>-<hash>.tar.gz',
  );
  await delay(1000);
  await takeAndCompareScreenshot(page, 'step5-after-submit');

  // ---------------------------------------------------------------- STEP 6
  log('\nSTEP 6: unpack the archive and compare against the golden package');
  const summary = summarizePackage(fs.readFileSync(archivePath));
  log('  package summary:', summary);
  assert(
    summary.members.includes('report.json') &&
      summary.members.includes('logs.json') &&
      summary.members.includes('spans.json') &&
      summary.members.includes('metrics.json'),
    'the archive contains report/logs/spans/metrics members',
  );
  assert(
    summary.plugin === FAKE_PLUGIN_ID,
    'the report is scoped to the fake plugin',
  );
  assert(
    summary.logMessages.includes('upload failed'),
    'the failing log line is in the package',
  );
  assert(
    summary.spanNames.includes('upload-file'),
    'the span emitted inside the group is in the package',
  );
  assert(
    summary.metricNames.includes('fake.files_uploaded'),
    'the counter metric is in the package',
  );
  assert(
    summary.baggageKeys.includes('plugin.id') &&
      summary.baggageKeys.includes('plugin.version'),
    'records carry the registered baggage',
  );
  comparePackageToGolden(summary);

  await browser.disconnect();
  reapTestObsidian();
  return true;
}

run()
  .then(ok => {
    log(`\nRESULT: ${ok ? 'PASS' : 'FAIL'}`);
    reapTestObsidian();
    process.exit(ok ? 0 : 1);
  })
  .catch(async (err: any) => {
    log('\nE2E ERROR:', err?.stack || String(err));
    log('RESULT: FAIL');
    reapTestObsidian();
    process.exit(1);
  });
