import { describe, it, expect } from 'vitest';
import { watchDevicePixelRatio, type DprWindow } from '../src/renderer/watch-dpr';

type Listener = () => void;

function fakeWindow(dpr: number): DprWindow & { setDpr(next: number): void; queries: string[]; listeners(): number } {
  const lists = new Map<string, Set<Listener>>();
  const queries: string[] = [];
  const win = {
    devicePixelRatio: dpr,
    queries,
    matchMedia(query: string) {
      queries.push(query);
      const set = lists.get(query) ?? new Set<Listener>();
      lists.set(query, set);
      return {
        addEventListener: (_: string, l: Listener) => { set.add(l); },
        removeEventListener: (_: string, l: Listener) => { set.delete(l); }
      } as unknown as MediaQueryList;
    },
    setDpr(next: number) {
      const old = lists.get(`(resolution: ${win.devicePixelRatio}dppx)`);
      win.devicePixelRatio = next;
      for (const l of [...(old ?? [])]) l();
    },
    listeners: () => [...lists.values()].reduce((n, s) => n + s.size, 0)
  };
  return win;
}

describe('watchDevicePixelRatio', () => {
  it('reports every change and re-arms for the new ratio', () => {
    const win = fakeWindow(2);
    let changes = 0;
    watchDevicePixelRatio(() => { changes++; }, win);

    win.setDpr(1);
    win.setDpr(2);

    expect(changes).toBe(2);
    expect(win.queries).toEqual(['(resolution: 2dppx)', '(resolution: 1dppx)', '(resolution: 2dppx)']);
    expect(win.listeners()).toBe(1);
  });

  it('stops listening after dispose', () => {
    const win = fakeWindow(2);
    let changes = 0;
    const stop = watchDevicePixelRatio(() => { changes++; }, win);

    stop();
    win.setDpr(1);

    expect(changes).toBe(0);
    expect(win.listeners()).toBe(0);
  });
});
