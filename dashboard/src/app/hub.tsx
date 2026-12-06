import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { featuresOf, type FeaturesState } from '@/lib/features';
import { portfolioOf, type PortfolioState } from '@/lib/portfolio';
import type { HubState, HubStore } from '@/lib/store';

export const HubContext = createContext<HubStore | null>(null);

export function useStore(): HubStore {
  const store = useContext(HubContext);
  if (!store) throw new Error('useStore needs a HubContext provider');
  return store;
}

/** Reads one part of the hub state; the component renders again only when that part changes. */
export function useHub<T>(select: (state: HubState) => T): T {
  const store = useStore();
  return useSyncExternalStore(store.subscribe, () => select(store.getState()));
}

/** Reads one part of the Features view's data, shared by every surface that names features. */
export function useFeatures<T>(select: (state: FeaturesState) => T): T {
  const features = featuresOf(useStore());
  return useSyncExternalStore(features.subscribe, () => select(features.getState()));
}

/** Reads one part of the Projects data, shared by the Projects view, its panel and the home screen. */
export function usePortfolio<T>(select: (state: PortfolioState) => T): T {
  const portfolio = portfolioOf(useStore());
  return useSyncExternalStore(portfolio.subscribe, () => select(portfolio.getState()));
}

/** A clock for elapsed times and ages, so they keep counting between hub events. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function useMedia(query: string): boolean {
  const subscribe = (onChange: () => void) => {
    const list = matchMedia(query);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  };
  return useSyncExternalStore(subscribe, () => matchMedia(query).matches);
}

/** Phone widths, where panels become sheets and controls grow to a finger's size. */
export const PHONE = '(max-width: 639px)';

/** Small buttons keep their compact size on wider screens and take Arc's 40px size on phones, so a finger can hit them. */
export function useTapSize(): 'sm' | 'md' {
  return useMedia(PHONE) ? 'md' : 'sm';
}
