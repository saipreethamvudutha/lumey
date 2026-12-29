import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentState, Mission } from '@/api/crew';
import { Lumey, STATE_LABEL } from './Lumey';
import { hereIn, linksFor, placesFor } from './MissionStage';
import { numberLines, placeOf, splitDiff } from './DiffView';

const CHARACTERS = ['bloop', 'byte', 'glitch', 'mochi', 'quark', 'bonk', 'zip', 'pip', 'dotty', 'miso'];
const draw = (character: string, state: AgentState) => renderToStaticMarkup(<Lumey character={character} color="#5b8def" name="Bee" state={state} />).replace(/id="[^"]*"|url\([^)]*\)/g, '');

describe('the characters', () => {
  it('look different from one another', () => {
    expect(new Set(CHARACTERS.map((c) => draw(c, 'idle'))).size).toBe(CHARACTERS.length);
  });
  it('look different in every state, and say the state in words', () => {
    const states = Object.keys(STATE_LABEL) as AgentState[];
    for (const c of CHARACTERS) expect(new Set(states.map((s) => draw(c, s).replace(/aria-label="[^"]*"|data-state="[^"]*"/g, ''))).size).toBe(states.length);
    expect(draw('byte', 'blocked')).toContain('aria-label="Bee: Needs help"');
  });
  it('hold a tool only while a tool is running', () => {
    for (const c of CHARACTERS) { expect(draw(c, 'working')).toContain('lm-tool'); expect(draw(c, 'thinking')).not.toContain('lm-tool'); }
  });
  it('draw something for a character this version does not know', () => {
    expect(draw('from-the-future', 'idle')).toContain('<svg');
  });
});

const step = (key: string, agentId: string, status: string, runStatus: string | null, dependsOn: string[] = [], kind = 'WORK') => ({ key, agentId, status, kind, dependsOn, runs: runStatus ? [{ status: runStatus }] : [] });
const mission = (...steps: ReturnType<typeof step>[]) => ({ status: 'RUNNING', steps }) as unknown as Mission;

describe('lines between agents', () => {
  it('exist only for runs that are live now', () => {
    expect(linksFor(mission(step('a', 'x', 'DONE', 'AWAITING_REVIEW'), step('b', 'y', 'PENDING', null, ['a'])), 'lead')).toEqual([]);
    expect(linksFor(mission(step('a', 'x', 'RUNNING', 'AWAITING_INPUT')), 'lead')).toEqual([]);
    expect(linksFor(mission(step('a', 'x', 'RUNNING', 'QUEUED')), 'lead')).toEqual([]);
  });
  it('run from the lead and from whoever made the work being used', () => {
    expect(linksFor(mission(step('a', 'x', 'DONE', 'AWAITING_REVIEW'), step('b', 'y', 'RUNNING', 'RUNNING', ['a'])), 'lead')).toEqual([{ from: 'lead', to: 'y' }, { from: 'x', to: 'y' }]);
  });
  it('never connect an agent to itself', () => {
    expect(linksFor(mission(step('a', 'lead', 'DONE', 'AWAITING_REVIEW'), step('b', 'lead', 'RUNNING', 'RUNNING', ['a'])), 'lead')).toEqual([]);
  });
  it('shows work for another mission as nothing happening here', () => {
    const agent = (state: string, missionId: string) => ({ activity: { state, missionId, headline: 'Writing a file', since: null, with: [] } }) as never;
    expect(hereIn('m1', agent('working', 'm1')).activity.headline).toBe('Writing a file');
    expect(hereIn('m1', agent('working', 'm2')).activity).toMatchObject({ state: 'idle', headline: 'Busy with other work' });
    expect(hereIn('m1', agent('blocked', 'm2')).activity).toMatchObject({ state: 'idle', headline: 'Ready' });
  });
  it('have a place for everyone', () => {
    const p = placesFor(['a', 'b', 'c'], 'b');
    expect([...p.keys()].sort()).toEqual(['a', 'b', 'c']);
    expect(new Set([...p.values()].map((v) => `${v.x},${v.y}`)).size).toBe(3);
  });
});

describe('splitDiff', () => {
  it('names new, changed, deleted and binary files', () => {
    const text = 'diff --git a/new.js b/new.js\nnew file mode 100644\n--- /dev/null\n+++ b/new.js\n@@ -0,0 +1 @@\n+diff --git is text here\n'
      + 'diff --git a/gone.js b/gone.js\ndeleted file mode 100644\n--- a/gone.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n'
      + 'diff --git a/pic.png b/pic.png\nBinary files a/pic.png and b/pic.png differ\n';
    expect(splitDiff(text)).toEqual([
      { path: 'new.js', lines: ['@@ -0,0 +1 @@', '+diff --git is text here'] },
      { path: 'gone.js', lines: ['@@ -1 +0,0 @@', '-x'] },
      { path: 'pic.png', lines: ['(no text changes to show)'] },
    ]);
  });
});

describe('comments on lines', () => {
  const lines = numberLines(['@@ -3,3 +3,4 @@ function a() {', ' same', '-old', '+new', '+more', ' last', '\\ No newline at end of file', '@@ -20 +21 @@', '-x', '+y']);
  it('numbers both sides, across hunks', () => {
    expect(lines.map((l) => [l.before, l.after])).toEqual([[null, null], [3, 3], [4, null], [null, 4], [null, 5], [5, 6], [null, null], [null, null], [20, null], [null, 21]]);
  });
  it('puts a comment under its line, on the right side, or nowhere when the line is gone', () => {
    expect(placeOf({ oldSide: false, line: 9, nowLine: 5 }, lines)).toBe(4);
    expect(placeOf({ oldSide: true, line: 4, nowLine: null }, lines)).toBe(2);
    expect(placeOf({ oldSide: false, line: 4, nowLine: null }, lines)).toBe(-1);
    expect(placeOf({ oldSide: false, line: 50, nowLine: 50 }, lines)).toBe(-1);
  });
  it('shows a file that only looks like a hunk as text', () => {
    expect(numberLines(['(no text changes to show)'])).toEqual([{ text: '(no text changes to show)', before: null, after: null }]);
  });
});
