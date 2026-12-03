import { test, expect, _electron as electron } from '@playwright/test';

// Regression: footers of TUIs (Claude Code, opencode) misplaced after standby
// until a manual window resize. While the window is hidden (lock screen,
// standby, macOS occlusion) every pane gives up its WebGL renderer and xterm
// falls back to the DOM renderer, whose cells are wider: WebGL floors the
// device-pixel character width, DOM does not. A fit during that phase (the
// display reconfigures on wake) sizes the grid for DOM cells, and every
// intermediate size reflows xterm and SIGWINCHes the TUI, which repaints with
// relative cursor moves and ends up a few rows higher. Coming back, WebGL was
// re-attached without a refit. Hidden panes must not fit at all; the final
// size is applied once on return, with the WebGL cell size.
test('hidden-window resizes are applied once on return, at the WebGL cell size', async () => {
  const app = await electron.launch({
    args: ['out/main/index.js', '--lang=en-US'],
    env: { ...process.env, DMWS_E2E: '1' }
  });
  try {
    const win = await app.firstWindow();
    await win.getByText('1 Pane', { exact: true }).click();
    const host = win.locator('.xterm-host').first();
    await expect(host.locator('.xterm-screen')).toBeVisible();
    await expect.poll(() => win.evaluate(() => document.querySelectorAll('.xterm canvas').length)).toBeGreaterThan(0);

    const cols = () => win.evaluate(() => {
      const hooks = (window as unknown as { __termSize: Map<string, () => { cols: number }> }).__termSize;
      return [...hooks.values()][0]().cols;
    });
    const setHidden = (hidden: boolean) => win.evaluate((h) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    const setWidth = (width: number) => app.evaluate(({ BrowserWindow }, w) => {
      const bw = BrowserWindow.getAllWindows()[0];
      bw.setSize(w, bw.getSize()[1]);
    }, width);

    const settle = () => win.waitForTimeout(600);
    await setWidth(1000);
    await expect.poll(cols, { timeout: 5000 }).toBeGreaterThan(0);
    await settle();
    const narrowCols = await cols();
    await setWidth(1200);
    await settle();
    const wideCols = await cols();
    expect(wideCols).toBeGreaterThan(narrowCols);

    // "Standby": hidden window (DOM renderer), the display reconfigures and
    // returns to the old size. Nothing may reach xterm or the TUI meanwhile —
    // every intermediate reflow and SIGWINCH shifted TUI footers upwards.
    await setHidden(true);
    await expect.poll(() => win.evaluate(() => document.querySelectorAll('.xterm canvas').length)).toBe(0);
    await setWidth(1000);
    await settle();
    expect(await cols()).toBe(wideCols);
    await setWidth(1200);
    await settle();
    expect(await cols()).toBe(wideCols);

    // Wake: WebGL comes back, the grid is still the WebGL one.
    await setHidden(false);
    await expect.poll(() => win.evaluate(() => document.querySelectorAll('.xterm canvas').length)).toBeGreaterThan(0);
    await settle();
    expect(await cols()).toBe(wideCols);

    // A size that really changed while hidden is applied once on return, with
    // the WebGL cell size (not the DOM renderer's).
    await setHidden(true);
    await setWidth(1000);
    await settle();
    expect(await cols()).toBe(wideCols);
    await setHidden(false);
    await expect.poll(cols, { timeout: 5000 }).toBe(narrowCols);
  } finally {
    await app.close();
  }
});
