// Stdio transport for the same MCP handler as the deployed Worker.
import {execFile} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import worker from '../dist/worker.js';

const collector = fileURLToPath(new URL('./usage_state.py', import.meta.url));
const metered = new Set(['allocate_workload', 'plan_usage', 'route_task']);

async function collect() {
  const {stdout} = await promisify(execFile)('python3', [collector, '--windows', '--go-usage'], {
    timeout: 30000, maxBuffer: 8 * 1024 * 1024
  }).catch(() => { throw new Error('Quota collection failed. Check scripts/usage_state.py --windows --go-usage locally.'); });
  return JSON.parse(stdout).usage_state;
}

function detectedPlans(state) {
  const plans = [];
  for (const [key, entry] of Object.entries(state.subscriptions || {})) {
    const [provider, plan] = key.split('/');
    if (entry.source !== 'provider' && entry.source !== 'local_estimate') continue;
    if (provider === 'openai' && entry.source !== 'provider') continue;
    if (plan && plan !== 'unknown') plans.push({provider, plan});
  }
  if (!plans.length) throw new Error('No subscription detected. Supply subscriptions explicitly.');
  return plans;
}

async function dispatch(message) {
  if (message.method === 'tools/call' && metered.has(message.params?.name)) {
    const args = message.params.arguments ??= {};
    const state = args.usage_state ?? await collect();
    if (state?.version !== 1) throw new Error('Expected usage_state version 1');
    args.subscriptions ??= detectedPlans(state);
    args.usage_state = globalThis.ParetoCore.scopeUsage(state, args.subscriptions);
  }
  // Direct invocation: no network request is made to the Worker URL.
  const response = await worker.fetch(new Request('https://paretofront.net/mcp', {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(message)
  }));
  if (response.status === 202) return;
  const reply = await response.json();
  if (message.method === 'tools/list') {
    // Stdio fills in the bundle before invoking the strict remote contract.
    const schema = reply.result.tools.find(tool => tool.name === 'allocate_workload').inputSchema;
    schema.required = schema.required.filter(field => field !== 'subscriptions');
    schema.properties.subscriptions.description = 'Omit to infer plans from local quota readings, or supply provider and plan for each subscription.';
  }
  return reply;
}

for await (const line of createInterface({input: process.stdin, crlfDelay: Infinity})) {
  let message;
  try {
    message = JSON.parse(line);
    if (message?.id === undefined) continue;
    const reply = await dispatch(message);
    if (reply) console.log(JSON.stringify(reply));
  } catch (error) {
    console.log(JSON.stringify({jsonrpc: '2.0', id: message?.id ?? null,
      error: {code: message ? -32602 : -32700, message: message ? error.message : 'Invalid JSON'}}));
  }
}
