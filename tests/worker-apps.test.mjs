import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://your-worker.workers.dev';

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

// The demo extractor functions exactly as preview.html ships them.
function extractorSource(page) {
  const html = read(page);
  const start = html.indexOf('function ensureDocumentHtml');
  const end = html.indexOf('function extractHtmlFromWorker');
  assert.ok(start >= 0 && end > start, `${page} should contain the demo extractor`);
  return html.slice(start, end);
}

function createSandbox() {
  const context = {
    Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder,
    FormData, Blob, crypto, atob, btoa, setTimeout, clearTimeout,
    console: { log() {}, warn() {}, error() {} }
  };
  context.globalThis = context;
  return vm.createContext(context);
}

async function serve(source, bindings = {}) {
  const context = createSandbox();
  Object.assign(context, bindings);
  let listener;
  context.addEventListener = (type, handler) => { if (type === 'fetch') listener = handler; };
  context.fetch = () => Promise.reject(new Error('No network access in tests'));
  vm.runInContext(source.replace(/export\s+default/, 'globalThis.demoDefault =')
    .replace(/^export\s+(?=async|class|function|const)/gm, ''), context, { timeout: 3000 });
  const request = new Request(`${ORIGIN}/`);
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  let pending;
  if (context.demoDefault?.fetch) pending = context.demoDefault.fetch(request, {}, ctx);
  else listener?.({ request, respondWith: (response) => { pending = response; }, ...ctx });
  const response = await pending;
  assert.ok(response, 'GET / returned no response');
  return { status: response.status, type: response.headers.get('content-type') || '', body: await response.text() };
}

function emptyNamespace() {
  return { get: async () => null, put: async () => {}, delete: async () => {}, list: async () => ({ keys: [] }) };
}

function scriptErrors(html) {
  const errors = [];
  for (const [, attrs, source] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=|type\s*=\s*["']?(application|text\/template|module|importmap)/i.test(attrs)) continue;
    try { new vm.Script(source); } catch (error) { errors.push(error.message); }
  }
  return errors;
}

const apps = JSON.parse(read('docs/apps-index.json')).apps.filter((app) => app.hasStaticScript !== false);

test('both preview pages ship the same demo extractor', () => {
  assert.equal(extractorSource('docs/preview.html'), extractorSource('preview.html'));
});

test('every worker serves GET / and its page scripts parse', async () => {
  const failures = [];
  for (const app of apps) {
    try {
      const source = read(app.scriptPath);
      let page = await serve(source);
      // API-only workers and workers that ask for a KV binding are expected.
      if (page.status === 400 && /json/i.test(page.type)) continue;
      if (/KV binding is required/i.test(page.body) && page.status >= 500) continue;
      if (app.id === 'poll_survey_creator--creative') {
        // This worker cannot render without its survey configuration.
        const survey = { title: 'Test', questions: [{ type: 'text', question: 'Name?' }] };
        page = await serve(source, { SURVEY_CONFIG: JSON.stringify(survey), SURVEY_KV: emptyNamespace() });
      }
      assert.equal(page.status, 200, `GET / returned ${page.status}: ${page.body.slice(0, 80)}`);
      if (/^\s*<(!doctype html|html)/i.test(page.body)) assert.match(page.type, /text\/html/i, 'HTML served with the wrong content type');
      assert.deepEqual(scriptErrors(page.body), []);
    } catch (error) {
      failures.push(`${app.id}: ${error.message}`);
    }
  }
  assert.deepEqual(failures, []);
});

test('every preview demo parses and shows no raw template code', async () => {
  const extractor = extractorSource('preview.html');
  const failures = [];
  for (const app of apps) {
    try {
      const context = createSandbox();
      vm.runInContext(extractor, context);
      const html = context.prepareDemoHtml(await context.runWorkerGet(read(app.scriptPath), `${ORIGIN}/`));
      const errors = scriptErrors(html);
      if (errors.length) failures.push(`${app.id}: ${errors[0]}`);
      const visible = html.replace(/<(script|style)\b[\s\S]*?<\/\1>|<!--[\s\S]*?-->/gi, '');
      if (visible.includes('${')) failures.push(`${app.id}: raw \${...} visible in demo`);
    } catch (error) {
      failures.push(`${app.id}: ${error.message}`);
    }
  }
  assert.deepEqual(failures, []);
});
