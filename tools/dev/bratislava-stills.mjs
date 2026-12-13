// High-resolution Bratislava stills (4K supersampled) saved locally to demo/stills/
// Usage: LB_HEADLESS=1 node tools/dev/bratislava-stills.mjs [url]
import { launch } from './browser.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';

const url = process.argv[2] ?? 'http://127.0.0.1:8787/';
const O = 'demo/stills';
mkdirSync(O, { recursive: true });

const b = await launch(1920, 1080);
const ctx = await b.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
await p.addInitScript(() => {
  localStorage.setItem('lb.met', 'true');
  localStorage.setItem('lb.quality', '"high"');
});

await p.goto(url, { waitUntil: 'commit' });
await p.waitForFunction(() => window.lb?.app && !document.querySelector('.boot'), null, { timeout: 90000 });
await p.evaluate(() => {
  lb.e.pxBudget = 1e9;
  lb.e.setQuality('high');
  lb.e.auto = false;
  lb.e.post.dof = 0.55;
});
await p.waitForTimeout(8000);

const shot = async (name, { pose, light = null, preview = 'summer', ui = false, glyphs = false, labels = false, wait = 2500 }) => {
  await p.evaluate(({ pose, light, preview, ui, glyphs, labels }) => {
    const L = lb, r = L.e.rig;
    r.follow = null;
    r.drift = 0;
    L.app.select(null);
    L.app.close();
    L.clock.preview = preview;
    L.clock.setLight(light);
    L.clock.fire();
    document.getElementById('ui').style.opacity = ui ? '1' : '0';
    L.labels.on = labels;
    L.world.group.visible = glyphs;
    if (pose) r.snap(pose);
  }, { pose, light, preview, ui, glyphs, labels });

  await p.waitForTimeout(1200);
  await p.waitForFunction(() => lb.e.city.pending === 0 && lb.e.city.stats().queue === 0, null, { timeout: 60000 }).catch(() => {});
  await p.waitForTimeout(wait);

  const file = `${O}/${name}.png`;
  if (ui || labels) {
    await p.screenshot({ path: file, timeout: 60000 });
  } else {
    const dataUrl = await p.evaluate(() => {
      lb.e.frame(0.016, performance.now());
      return lb.e.canvas.toDataURL('image/png');
    });
    writeFileSync(file, Buffer.from(dataUrl.split(',')[1], 'base64'));
  }
  console.log('wrote', file);
};

await shot('01-castle-ufo-golden-hour', { pose: { x: -160, z: 480, dist: 2400, az: 32, tilt: 23 }, light: 16.5 });
await shot('02-danube-night-reflections', { pose: { x: 260, z: 460, dist: 3100, az: 24, tilt: 21 }, light: 20.8 });
await shot('03-most-snp-ufo-closeup', { pose: { x: -269, z: 771, dist: 780, az: 48, tilt: 22 }, light: 16.0 });
await shot('04-eurovea-apollo-downtown', { pose: { x: 1320, z: 420, dist: 1550, az: 318, tilt: 24 }, light: 15.8 });
await shot('05-bratislava-castle-baroque', { pose: { x: -600, z: 170, dist: 760, az: 148, tilt: 24 }, light: 16.2 });
await shot('06-slovak-radio-nbs', { pose: { x: 460, z: -1110, dist: 980, az: 34, tilt: 28 }, light: 14.8 });
await shot('07-incheba-danube-crossing', { pose: { x: -480, z: 980, dist: 1250, az: 24, tilt: 26 }, light: 14.5 });
await shot('08-winter-snow-old-town', { pose: { x: -320, z: 140, dist: 2300, az: 144, tilt: 27 }, light: 12.6, preview: 'snow', wait: 5000 });
await shot('09-autumn-kamzik-castle', { pose: { x: -650, z: -400, dist: 3600, az: 165, tilt: 25 }, light: 15.4, preview: 'autumn', wait: 4000 });
await shot('10-app-live-ui-hud', { pose: { x: 180, z: 420, dist: 3400, az: 28, tilt: 26 }, light: null, preview: null, ui: true, glyphs: true, labels: true, wait: 3500 });

await b.close();
console.log('done: 10 stills in', O);
