import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, cp, rm, access } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/bash';
const available = spawnSync(bash, ['--version'], { windowsHide: true }).status === 0;
const posix = value => process.platform === 'win32' ? value.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`) : value;

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'warmer-installer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['config.example.json', 'urls.example.txt', 'compose.yaml', 'install.sh']) {
    try { await cp(path.join(root, name), path.join(dir, name)); }
    catch (error) { if (name !== 'install.sh' || error.code !== 'ENOENT') throw error; }
  }
  await mkdir(path.join(dir, 'src'));
  await writeFile(path.join(dir, 'src', 'cli.mjs'), '// checkout marker');
  const bin = path.join(dir, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'uname'), '#!/usr/bin/env bash\nprintf "Linux\\n"\n', { mode: 0o755 });
  await writeFile(path.join(bin, 'docker'), '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$INSTALLER_TEST_LOG"\nif [[ "${INSTALLER_DOCKER_FAIL:-}" == "1" && "$1" == "info" ]]; then exit 1; fi\n', { mode: 0o755 });
  return { dir, bin };
}

function run(fixture, args = [], extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'));
  const result = spawnSync(bash, ['-c', 'export PATH="$1:$PATH"; shift; exec bash "$@"', 'installer-test', posix(fixture.bin), posix(path.join(fixture.dir, 'install.sh')), ...args], {
    cwd: fixture.dir, windowsHide: true, encoding: 'utf8', timeout: 15000,
    env: {
      ...env, PATH: `${fixture.bin}${path.delimiter}${process.env.PATH ?? process.env.Path}`,
      HLS_WARMER_NONINTERACTIVE: '1', INSTALLER_TEST_LOG: posix(path.join(fixture.dir, 'docker.log')),
      ...extra,
    },
  });
  return result;
}

test('installer prepares configuration without overwriting existing URL or history data', { skip: !available }, async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.dir, 'config.json'), '{"urlFile":"./urls.txt","maxBytesPerSecond":1234}\n');
  await writeFile(path.join(f.dir, 'urls.txt'), 'https://cdn.test/old.m3u8\n');
  await mkdir(path.join(f.dir, 'downloads'));
  await writeFile(path.join(f.dir, 'downloads', 'history.log'), 'keep-history\n');
  const result = run(f, ['--no-start']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(path.join(f.dir, 'config.json'), 'utf8'), '{"urlFile":"./urls.txt","maxBytesPerSecond":1234}\n');
  assert.equal(await readFile(path.join(f.dir, 'urls.txt'), 'utf8'), 'https://cdn.test/old.m3u8\n');
  assert.equal(await readFile(path.join(f.dir, 'downloads', 'history.log'), 'utf8'), 'keep-history\n');
});

test('installer imports a batch, configures total speed, validates and starts Docker', { skip: !available }, async (t) => {
  const f = await fixture(t);
  const result = run(f, [], { HLS_WARMER_URLS: 'https://cdn.test/a.m3u8\nhttps://cdn.test/b.m3u8', HLS_WARMER_SPEED_MIB: '2.5' });
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(await readFile(path.join(f.dir, 'config.json'), 'utf8'));
  assert.equal(config.maxBytesPerSecond, 2621440);
  assert.match(await readFile(path.join(f.dir, 'urls.txt'), 'utf8'), /a\.m3u8\nhttps:\/\/cdn.test\/b\.m3u8/);
  const commands = await readFile(path.join(f.dir, 'docker.log'), 'utf8');
  assert.match(commands, /compose run --rm --build warmer node src\/cli\.mjs --ui --check/);
  assert.match(commands, /compose up -d --build/);
});

test('installer starts the web UI with an empty queue and generates a password', { skip: !available }, async (t) => {
  const f = await fixture(t);
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /已启动/);
  const commands = await readFile(path.join(f.dir, 'docker.log'), 'utf8');
  assert.ok(commands.includes('compose up'));
  assert.match(await readFile(path.join(f.dir, '.env'), 'utf8'), /WARMER_UI_PASSWORD=[a-f0-9]{48}/);
});

test('installer refuses invalid speed and an unavailable Docker daemon', { skip: !available }, async (t) => {
  const a = await fixture(t);
  const invalid = run(a, [], { HLS_WARMER_SPEED_MIB: 'not-a-number' });
  assert.notEqual(invalid.status, 0);
  const b = await fixture(t);
  const denied = run(b, [], { INSTALLER_DOCKER_FAIL: '1', HLS_WARMER_URLS: 'https://cdn.test/a.m3u8' });
  assert.notEqual(denied.status, 0);
  assert.ok(!(await readFile(path.join(b.dir, 'docker.log'), 'utf8')).includes('compose up'));
});

test('installer refuses to start a fresh Docker volume over existing Node download history', { skip: !available }, async (t) => {
  const f = await fixture(t);
  await mkdir(path.join(f.dir, 'downloads'));
  await writeFile(path.join(f.dir, 'downloads', 'history.log'), 'previous-success-records\n');
  const result = run(f);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /历史|迁移/);
  assert.ok(!(await readFile(path.join(f.dir, 'docker.log'), 'utf8')).includes('compose up'));
  assert.equal(await readFile(path.join(f.dir, 'downloads', 'history.log'), 'utf8'), 'previous-success-records\n');
});

test('installer rejects an existing short password and does not report a running service', { skip: !available }, async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.dir, '.env'), 'WARMER_UI_PASSWORD=short\n');
  const result = run(f);
  assert.notEqual(result.status, 0);
  assert.ok(!result.stdout.includes('已启动'));
});
