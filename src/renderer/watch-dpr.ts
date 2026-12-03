// Meldet Änderungen von window.devicePixelRatio, etwa wenn das Fenster beim
// Aufwachen zwischen eingebautem Retina-Display und externem Monitor wandert.
// xterm misst seine Zellen dann neu, fittet aber nicht: cols/rows und die
// gepinnte Host-Höhe passen nicht mehr zur gezeichneten Fläche, und ein
// ResizeObserver feuert nicht, weil sich die CSS-Größe nicht ändert.
//
// Eine resolution-Media-Query passt nur auf genau einen Wert; nach jeder
// Änderung wird sie für den neuen Wert neu aufgesetzt.

export interface DprWindow {
  readonly devicePixelRatio: number;
  matchMedia(query: string): Pick<MediaQueryList, 'addEventListener' | 'removeEventListener'>;
}

export function watchDevicePixelRatio(onChange: () => void, win: DprWindow = window): () => void {
  let current: Pick<MediaQueryList, 'addEventListener' | 'removeEventListener'> | null = null;
  let stopped = false;
  const changed = (): void => {
    arm();
    onChange();
  };
  function arm(): void {
    current?.removeEventListener('change', changed);
    current = stopped ? null : win.matchMedia(`(resolution: ${win.devicePixelRatio}dppx)`);
    current?.addEventListener('change', changed);
  }
  arm();
  return () => {
    stopped = true;
    current?.removeEventListener('change', changed);
    current = null;
  };
}
