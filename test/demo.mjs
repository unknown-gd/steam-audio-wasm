// Serve the repo on localhost:4173 and install playwright-core (see README).
import assert from 'node:assert/strict';
import { accessSync, constants } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { chromium } from 'playwright-core';

// NixOS exposes browser wrappers on PATH, outside Playwright's standard locations.
function findBrowser() {
  if (process.env.CHROME) return process.env.CHROME;
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
      const path = resolve(dir, name);
      try {
        accessSync(path, constants.X_OK);
        return path;
      } catch {
        // Continue searching PATH.
      }
    }
  }
}

const executablePath = findBrowser();
const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : { channel: 'chrome' }),
  args: ['--enable-unsafe-swiftshader'],
});
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  if (process.env.BUNDLED_ONLY) {
    await page.route('**/demo/pool.json', route => route.abort());
  }
  await page.goto(`http://127.0.0.1:${process.env.PORT || 4173}/demo/`);
  const playlist = process.env.BUNDLED_ONLY ? null : page.waitForResponse('**/demo/pool.json');
  await page.click('#start');
  const response = await playlist;
  const pool = response?.ok() ? await response.json() : [];
  await page.waitForFunction(() => window.steamAudioDemo);
  await page.evaluate(() => {
    const { audioCtx, rendererNode } = window.steamAudioDemo;
    window.meter = audioCtx.createAnalyser();
    rendererNode.connect(window.meter);
  });
  async function listen(room) {
    await page.waitForFunction(name => document.querySelector('#stats').innerText.includes(name), room);
    await page.waitForTimeout(400);
    const peak = await page.evaluate(async () => {
      const samples = new Float32Array(window.meter.fftSize);
      let max = 0;
      for (let i = 0; i < 100 && (i < 10 || max <= 0.001); i++) {
        window.meter.getFloatTimeDomainData(samples);
        for (const x of samples) max = Math.max(max, Math.abs(x));
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return max;
    });
    console.log(room, peak);
    assert.ok(peak > 0.001 && peak <= 1, `expected audio in ${room}, peak ${peak}`);
  }
  const heard = new Set();
  async function checkTrack(room) {
    const hud = await page.innerText('#stats');
    const line = hud.split('\n').find(line => line.startsWith(room + ' · ') && line.includes(' · visibility '));
    assert.ok(line, hud);
    if (!pool.length) {
      assert.match(line, /(?:piano|organ|metronome)\.mp3/);
    } else {
      const song = pool.find(({ name }) => line.startsWith(room + ' · ' + name + ' · visibility '));
      assert.ok(song, line);
      if (pool.length >= 21 && new Set(pool.map(s => s.name)).size === pool.length) {
        assert.ok(!heard.has(song.name), 'unique music per room');
        heard.add(song.name);
      }
    }
  }
  await listen('Grand hall');
  await checkTrack('Grand hall');
  assert.ok(await page.isVisible('#map'), 'floor plan');
  const bounce = page.locator('#paths polyline').first();
  assert.ok(await bounce.isVisible(), 'estimated reflection in the hall');
  assert.equal(await bounce.evaluate(p => p.points.length), 3, 'listener → surface → speaker');
  assert.match(await page.innerText('#stats'), /RT60.*\d+\.\d+.*\d+\.\d+.*\d+\.\d+/);
  await page.keyboard.press('r');
  assert.equal(await bounce.isVisible(), false);
  await page.keyboard.press('r');
  await bounce.waitFor({ state: 'visible', timeout: 3000 });
  const path = page.locator('#paths line').first();
  assert.ok(await path.isVisible(), 'line to the Grand hall speaker');
  await page.keyboard.press('p');
  assert.equal(await path.isVisible(), false);
  await page.keyboard.press('p');
  assert.ok(await path.isVisible());
  const initialX = Number(await path.getAttribute('x2'));
  await page.waitForFunction(x =>
    Math.abs(document.querySelector('#paths line').x2.baseVal.value - x) > 20,
    initialX, { timeout: 5000 });
  const eyeHeight = () => window.steamAudioDemo.camera.position.y;
  const standing = await page.evaluate(eyeHeight);
  await page.keyboard.press('Space');
  await page.waitForFunction(y => window.steamAudioDemo.camera.position.y > y + 0.6, standing, { timeout: 3000 });
  await page.waitForFunction(y => window.steamAudioDemo.camera.position.y === y, standing, { timeout: 3000 });
  await page.keyboard.down('Shift');
  await page.keyboard.down('w');
  await page.waitForFunction(() => {
    const hud = document.querySelector('#stats').innerText;
    return hud.includes('Grand hall') && hud.includes('South court · ');
  }, null, { timeout: 15000 });
  async function heightAt(z) {
    await page.waitForFunction(target => window.steamAudioDemo.camera.position.z <= target, z, { timeout: 20000 });
    return page.evaluate(eyeHeight);
  }
  const halfway = await heightAt(-17);
  assert.ok(halfway > standing + 1 && halfway < standing + 2.5, 'partway up first ramp');
  assert.equal(await heightAt(-22), standing + 3);
  await page.keyboard.up('w');
  await listen('South court');
  await checkTrack('South court');
  await page.keyboard.down('w');
  assert.equal(await heightAt(-46), standing + 6);
  await page.keyboard.up('w');
  await listen('Terminal');
  await checkTrack('Terminal');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
