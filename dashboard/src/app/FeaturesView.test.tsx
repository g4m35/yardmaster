import { expect, test, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { featuresOf } from '@/lib/features';
import { board, defaults, fakeHub, feature, featureAnswers, featureList, now, piece, scorecard, settle } from '@/test/fixtures';
import { renderApp } from '@/test/render';
import { CostTile } from './FeaturesView';

test('only estimates from finished pieces mark their average, with waste scoped to all work', () => {
  const card = scorecard({ estimated: true, costPerFinishedEstimated: false });
  const view = render(<CostTile card={card} />);
  expect(screen.getByRole('heading').textContent).toBe('Cost per finished feature');
  expect(screen.getByText('$1.25')).toBeTruthy();
  expect(screen.queryByText('estimated')).toBeNull();
  expect(screen.getByText(/Attempts and reviews of finished pieces/)).toBeTruthy();
  expect(screen.getByText(/All work .*\$0\.80 \(16%\)/)).toBeTruthy();
  view.rerender(<CostTile card={{ ...card, costPerFinishedEstimated: true }} />);
  expect(screen.getByText('estimated')).toBeTruthy();
});

test('incomplete history, no finished features, and measured zero have distinct presentations', () => {
  const card = scorecard({ costPerFinished: null, costPerFinishedEstimated: false });
  const view = render(<CostTile card={card} />);
  expect(screen.getByText('Unknown')).toBeTruthy();
  expect(screen.getByText(/lack a full cost history/)).toBeTruthy();
  expect(screen.getByText(/All work .*\$0\.80 \(16%\)/)).toBeTruthy();
  expect(screen.queryByText('$1.25')).toBeNull();
  view.rerender(<CostTile card={{ ...card, firstTry: { rate: null, sample: 0 } }} />);
  expect(screen.getByText('Not enough finished work yet')).toBeTruthy();
  expect(screen.getByText(/All work .*\$0\.80 \(16%\)/)).toBeTruthy();
  expect(screen.queryByText(/lack a full cost history/)).toBeNull();
  view.rerender(<CostTile card={{ ...card, costPerFinished: 0, thrownAway: { usd: 0, share: null } }} />);
  expect(screen.getByText('$0')).toBeTruthy();
  expect(screen.queryByText(/Nothing spent/)).toBeNull();
});

test('an older hub reports all spend per finish, including estimates', () => {
  render(<CostTile card={scorecard({ estimated: true })} />);
  expect(screen.getByRole('heading').textContent).toBe('All spend per finished feature');
  expect(screen.getByText('estimated')).toBeTruthy();
  expect(screen.queryByText(/Attempts and reviews/)).toBeNull();
});

test('an approval makes the next read ask for the scorecard, which is otherwise read once a minute', async () => {
  location.hash = '#/work';
  const waiting = board({ attention: [{ id: 't-ready', title: 'Approval fixture', status: 'ready', kind: 'approval', why: 'Waiting for your approval to merge.' }] });
  const hub = fakeHub(featureAnswers({}, (method, params) => method === 'board.status' ? waiting : defaults(method, params)));
  const view = renderApp();
  try {
    const features = featuresOf(view.store);
    const asked = () => hub.calls.filter((c) => c.method === 'features.scorecard').length;
    await screen.findByRole('button', { name: 'Approve and merge' });
    await features.read();
    const before = asked();
    await features.read();
    expect(asked()).toBe(before);
    await userEvent.click(screen.getByRole('button', { name: 'Approve and merge' }));
    await features.read();
    expect(asked()).toBe(before + 1);
  } finally { view.unmount(); vi.unstubAllGlobals(); }
});

test('an approval in a feature does not promise to add work that is still on another computer', async () => {
  const waiting = 'Remote access is off, so the finished work is still on box.';
  const promise = 'Approving adds this finished work to your project.';
  let away = true;
  const asks = () => board({ attention: [{ id: 't-ready', title: 'Approval fixture', status: 'ready', kind: 'approval', why: 'Waiting for your approval to merge.', waiting: away ? waiting : null }] });
  const pieces = [piece('t-ready', { stage: 'ready', wait: 'approval', waitingSince: now })];
  fakeHub(featureAnswers({ list: featureList([feature('one', { stage: 'ready', pieces })]) }, (method, params) => method === 'board.status' ? asks() : defaults(method, params)));
  location.hash = '#/overview/feature/one';
  const view = renderApp();
  const panel = await screen.findByRole('dialog');
  expect(await within(panel).findByText(waiting)).toBeTruthy();
  expect(within(panel).queryByText(promise)).toBeNull();
  away = false;
  await act(async () => { await view.store.refresh(); await settle(); });
  expect(await within(panel).findByText(promise)).toBeTruthy();
  expect(within(panel).queryByText(waiting)).toBeNull();
  view.unmount();
});
