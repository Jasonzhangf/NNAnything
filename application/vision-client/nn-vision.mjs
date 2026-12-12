#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { text } from 'node:stream/consumers';

const routes = new Map([
  ['health', { path: '/health', valid: r => r.status === 'ok' }],
  ['services', { path: '/v1/services', valid: r => Array.isArray(r.services) }],
  ['infer', { path: '/v1/infer', valid: r => ['service','task','gateway'].every(k =>
    typeof r[k] === 'string' && r[k].length > 0) }],
]);

export async function vision(command, request, {
  url = process.env.NN_VISION_URL ?? 'http://127.0.0.1:8787',
  signal = AbortSignal.timeout(125_000),
} = {}) {
  const route = routes.get(command);
  if (!route) throw new Error('Expected health, services or infer');
  const post = command === 'infer';
  if (post && (!request || typeof request !== 'object' || Array.isArray(request))) {
    throw new Error('infer requires a JSON object');
  }
  if (!post && request !== undefined) throw new Error('Unexpected request body');
  const endpoint = new URL(url);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.search || endpoint.hash) {
    throw new Error('Expected an HTTP(S) base URL');
  }
  endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + route.path;
  const res = await fetch(endpoint, {
    signal, redirect:'error',
    ...(post && {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(request)}),
  });
  const result = await res.json().catch(error => {
    throw Object.assign(new Error('Invalid JSON from vision service', {cause:error}), {status:res.status});
  });
  if (!res.ok || !result || result.error || !route.valid(result)) {
    throw Object.assign(new Error(result?.error || 'Invalid vision service response'), {status:res.status});
  }
  if (post && ['task', 'service', 'gateway'].some(k => request[k] != null && request[k] !== result[k])) {
    throw Object.assign(new Error('Vision service returned a different route'), {status:res.status});
  }
  return result;
}

async function main([command, file, ...extra]) {
  if (command === '--help') {
    console.log('nn-vision health | services | infer [request.json|-]  (stdin by default)\nNN_VISION_URL sets the HTTP base URL');
    return;
  }
  if (extra.length || (file !== undefined && command !== 'infer')) throw new Error('Unexpected arguments');
  const request = command === 'infer'
    ? JSON.parse(file && file !== '-' ? await readFile(file, 'utf8') : await text(process.stdin))
    : undefined;
  console.log(JSON.stringify(await vision(command, request)));
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(JSON.stringify({error:error.message, status:error.status, code:error.cause?.code ?? error.code}));
    process.exitCode = 1;
  });
}
