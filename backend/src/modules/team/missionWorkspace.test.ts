import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { WorktreeSandbox } from '../agent-runtime/runtime/sandbox/worktreeSandbox';
import type { Sandbox } from '../agent-runtime/runtime/sandbox/sandbox';
import { certainFixes, missingFiles, testsAgree, unreadableFiles } from './missionWorkspace';

let dir: string;
let sandbox: Sandbox;
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-files-'));
  await fs.writeFile(path.join(dir, 'readme.md'), '# hi\n');
  for (const a of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x']]) execFileSync('git', a, { cwd: dir });
  sandbox = await WorktreeSandbox.create({ repoPath: dir, ref: 'HEAD' });
});
afterAll(async () => {
  await sandbox.dispose();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('what a step has to deliver', () => {
  it('is not done while nothing was written and the planned file is missing', async () => {
    expect(await testsAgree(sandbox, undefined, true, ['lib/a.js'])).toMatchObject({ passed: false, feedback: expect.stringContaining('lib/a.js does not exist') });
    expect(await testsAgree(sandbox, undefined, true, ['readme.md'])).toMatchObject({ passed: true });
    expect(missingFiles(['a.js', 'src', 'src/*.js', 'b.js'], ['b.js'])).toEqual(['a.js']);
  });

  it('drops an import that repeats another word for word, and nothing else', async () => {
    await sandbox.writeFile('m.js', "import test from 'node:test';\nexport const x = 1;\nimport test from 'node:test';\n");
    expect(await testsAgree(sandbox, undefined, true, ['m.js'])).toMatchObject({ passed: true, feedback: expect.stringContaining('removed a repeated import from m.js') });
    expect(await sandbox.readFile('m.js')).toBe("import test from 'node:test';\nexport const x = 1;\n");
    const other = "import a from 'x';\nimport a from 'y';\nimport b from 'z';\nimport b from 'z';\n"; // still broken without the repeat
    await sandbox.writeFile('m.js', other);
    expect(await testsAgree(sandbox, undefined, true, ['m.js'])).toMatchObject({ passed: false });
    expect(await sandbox.readFile('m.js')).toBe(other);
    await sandbox.writeFile('m.js', 'export {};\n');
  });

  it('is not done while a file cannot be read, and says where', async () => {
    const files = {
      'good.js': "import fs from 'node:fs';\nexport const x = fs;\n", 'top.mjs': 'export const y = await 1;\n', 'old.js': "const a = require('fs');\nmodule.exports = { a };\n", 'ok.json': '{"a":1}',
      'twice.js': "import a from 'node:fs';\n\nimport a from 'node:os';\n", 'open.cjs': 'function f() {\n', 'self.js': "import Cart from './self.js';\n\nexport { Cart };\n", 'bad.json': '{a:1}',
    };
    for (const [f, c] of Object.entries(files)) await sandbox.writeFile(f, c);
    const bad = await unreadableFiles(sandbox, [...Object.keys(files), 'readme.md']);
    expect(bad.map((b) => b.split(' ')[0])).toEqual(['twice.js', 'open.cjs', 'self.js', 'bad.json']);
    expect(bad[0]).toContain("twice.js cannot be read: SyntaxError: Identifier 'a' has already been declared");
    expect(await testsAgree(sandbox, undefined, true, ['good.js'])).toMatchObject({ passed: false, feedback: expect.stringContaining('twice.js cannot be read') });
  });
});

it('names the exact import when only the file ending is missing', () => {
  const files = ['wordcount.js', '__tests__/wordcount.test.js'];
  const from = (p: string) => `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '${p}' imported from `;
  expect(certainFixes(`${from('C:\\tmp\\x\\wordcount')}C:\\tmp\\x\\__tests__\\wordcount.test.js\n`, files)).toEqual(["__tests__/wordcount.test.js must import '../wordcount.js', with the file ending. ES modules do not add it."]);
  expect(certainFixes(`${from('/tmp/x/other')}/tmp/x/wordcount.js\n`, files)).toEqual([]);
});

it('knows that "node test" was meant to be "node --test", unless there is a file named test', async () => {
  const own = await WorktreeSandbox.create({ repoPath: dir, ref: 'HEAD' });
  try {
    await own.writeFile('package.json', '{ "scripts": { "test": "node test" } }');
    await own.writeFile('a.test.js', "require('node:test')('a', () => {});\n");
    const real = await testsAgree(own, undefined, false);
    expect(real).toMatchObject({ passed: false, feedback: expect.stringContaining('must be exactly "node --test"') });
    const said = "> node test\n\nError: Cannot find module '/tmp/x/test'\n";
    expect(certainFixes(said, ['a.test.js'])).toHaveLength(1);
    expect(certainFixes(said, ['test.js'])).toEqual([]);
    expect(certainFixes(said.replace('node test', 'node --test'), ['a.test.js'])).toEqual([]);
    await own.writeFile('package.json', '{ "scripts": { "test": "node --test" } }');
    expect(await testsAgree(own, undefined, false)).toMatchObject({ passed: true });
  } finally { await own.dispose(); }
});
