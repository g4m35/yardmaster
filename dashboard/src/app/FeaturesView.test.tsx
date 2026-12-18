import { expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';
import { scorecard } from '@/test/fixtures';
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
