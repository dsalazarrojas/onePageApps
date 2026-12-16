import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../assets/site-shared.js', import.meta.url), 'utf8');
const docsSource = readFileSync(new URL('../docs/assets/site-shared.js', import.meta.url), 'utf8');

function load({ sendBeacon } = {}) {
  const calls = [];
  const window = {};
  const navigator = {
    sendBeacon(url, blob) {
      if (sendBeacon === 'throw') throw new Error('counter down');
      calls.push({ url, blob });
      return true;
    }
  };
  vm.runInNewContext(source, { window, navigator, Blob, console });
  return { api: window.OnePageAppsShared, calls };
}

test('docs mirror matches assets copy', () => {
  assert.equal(docsSource, source);
});

test('track sends only allowlisted onepageapps conversion events to /e', async () => {
  const { api, calls } = load();
  const allowed = [
    'demo_booking_completed',
    'app_deploy_gic',
    'app_deploy_byo',
    'embed_copied',
    'generate_cta_click',
    'deploy_cta_click'
  ];
  for (const event of allowed) api.track(event, { extra: 'ignored' });
  assert.equal(calls.length, allowed.length);
  for (let i = 0; i < calls.length; i += 1) {
    assert.equal(calls[i].url, 'https://f.gic.mx/e');
    assert.deepEqual(JSON.parse(await calls[i].blob.text()), { site: 'onepageapps', event: allowed[i] });
  }
  for (const event of ['app_view', 'link_copied', 'qr_opened', 'embed_copy_click', '', null]) {
    api.track(event, { source: 'test' });
  }
  assert.equal(calls.length, allowed.length);
});

test('track is fire-and-forget when sendBeacon throws or is missing', () => {
  const throwing = load({ sendBeacon: 'throw' });
  assert.doesNotThrow(() => throwing.api.track('app_deploy_gic', { source: 'preview' }));
  const window = {};
  const navigator = {};
  vm.runInNewContext(source, { window, navigator, Blob, console });
  assert.doesNotThrow(() => window.OnePageAppsShared.track('app_deploy_gic', {}));
});
