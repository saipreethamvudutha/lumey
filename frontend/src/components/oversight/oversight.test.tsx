import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CardMove, Digest } from '@/api/oversight';
import { SIDEBAR_NAV, getDefaultRoute } from '@/lib/constants';
import { Report } from '@/pages/AwayPage';
import { MoveList } from './parts';

const move: CardMove = {
  id: 'm', taskId: 't', fromStatus: 'IN_PROGRESS', toStatus: 'TODO', changedAt: new Date().toISOString(), task: { id: 't', title: 'Fix login', taskNumber: 4, projectId: 'p', projectName: 'Shop' },
  actor: { id: 'a', name: 'Byte', type: 'AGENT', character: 'byte', color: '#5b8def' }, overseer: { id: 'k', name: 'Kim' }, source: 'AGENT_TOOL', reason: 'The design is missing', runId: 'r', missionId: null,
};
const show = (el: React.ReactElement) => render(<MemoryRouter>{el}</MemoryRouter>);

describe('MoveList', () => {
  it('says who moved what, why, and who oversees them', () => {
    show(<MoveList moves={[move]} />);
    expect(screen.getByRole('listitem')).toHaveTextContent(/Byte moved Fix login.*“The design is missing”.*by its own choice.*overseen by Kim/);
  });
  it('does not name an agent the server hid', () => {
    show(<MoveList moves={[{ ...move, actor: null, reason: null, source: null, overseer: null }]} />);
    expect(screen.getByRole('listitem')).toHaveTextContent('Someone moved');
    expect(screen.queryByText(/Byte/)).toBeNull();
  });
});

describe('the report', () => {
  const quiet: Digest = { since: '', until: '', lastLooked: null, capped: false, totals: { runs: 0, delivered: 0, failed: 0, stillGoing: 0, tokens: 0, files: 0, moves: 0, waiting: 0 }, agents: [], moves: [], missions: [], waiting: [] };
  it('claims nothing when nothing happened', () => {
    show(<Report d={quiet} />);
    expect(screen.getByText(/A quiet time/)).toBeInTheDocument();
  });
  it('shows the counts, the work, its files and its failures', () => {
    const work = { id: 'r', status: 'FAILED' as const, summary: null, error: 'Tests did not pass', totalTokens: 1200, startedAt: null, endedAt: null, createdAt: new Date().toISOString(), autonomous: true, model: 'm', task: { id: 't', title: 'Fix login', taskNumber: 4, projectId: 'p', project: { name: 'Shop' } }, mission: null, files: ['login.ts'], commits: [], pullRequests: [] };
    const counts = { runs: 1, delivered: 0, failed: 1, stillGoing: 0, tokens: 1200, files: 1 };
    show(<Report d={{ ...quiet, totals: { ...counts, moves: 1, waiting: 0 }, moves: [move], agents: [{ ...counts, id: 'a', name: 'Byte', character: 'byte', color: '#000', title: 'Engineer', work: [work] }] }} />);
    expect(screen.getByText('Tests did not pass')).toBeInTheDocument();
    expect(screen.getByText('login.ts')).toBeInTheDocument();
    expect(screen.getByText(/started by itself/)).toBeInTheDocument();
  });
});

describe('getting around', () => {
  it('lands engineers and product managers on their own page', () => {
    expect(getDefaultRoute('ENGINEER', ['project.view_assigned'])).toBe('/eng/dashboard');
    expect(getDefaultRoute('PRODUCT_MANAGER', ['project.view_assigned'])).toBe('/pm/dashboard');
  });
  it('gives everyone on the staff a way to their agents and what waits for them', () => {
    for (const menu of [SIDEBAR_NAV.admin, SIDEBAR_NAV.pm, SIDEBAR_NAV.engineer]) expect(menu.map((i) => i.path)).toEqual(expect.arrayContaining(['/my-agents', '/away', '/moves', '/agent-inbox', '/skills']));
  });
});
