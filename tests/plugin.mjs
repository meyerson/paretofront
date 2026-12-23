import assert from 'node:assert/strict';
import {tools} from '../plugin/server.js';
import worker from '../dist/worker.js';

const futureReset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const context = () => ({signal: new AbortController().signal});

function providerReading(usedPct, windowNames = ['5h', 'week']) {
  return {
    source: 'provider',
    coverage: 'complete',
    observed_at: new Date().toISOString(),
    windows: Object.fromEntries(windowNames.map(name => [name, {
      used_pct: usedPct,
      resets_at: futureReset
    }]))
  };
}

function stateWith(subscriptions) {
  return {version: 1, subscriptions};
}

function workerTransport(capturedRequests) {
  return async (url, init) => {
    capturedRequests.push({url, init, body: JSON.parse(init.body)});
    return worker.fetch(new Request(url, init));
  };
}

function toolData(result) {
  return JSON.parse(result.content);
}

// Local usage reporting must never invoke the remote transport.
const localState = stateWith({
  'openai/plus': {
    ...providerReading(25, ['week']),
    private_subscription: 'PRIVATE_LOCAL_SUBSCRIPTION',
    windows: {
      week: {
        used_pct: 25,
        resets_at: futureReset,
        private_window: 'PRIVATE_LOCAL_WINDOW'
      }
    }
  },
  'opencode-go/go': providerReading(10)
});
localState.private_root = 'PRIVATE_LOCAL_ROOT';
let localCollectorCalls = 0;
let localTransportCalls = 0;
const [usageStats] = tools(async signal => {
  assert.ok(signal instanceof AbortSignal);
  localCollectorCalls++;
  return localState;
}, async () => {
  localTransportCalls++;
  throw new Error('usage_stats attempted remote transport');
});
const localUsage = toolData(await usageStats.execute({}, context()));
assert.equal(localCollectorCalls, 1);
assert.equal(localTransportCalls, 0);
assert.deepEqual(localUsage.subscriptions, [
  {provider: 'openai', plan: 'plus'},
  {provider: 'opencode-go', plan: 'go'}
]);
assert.deepEqual(Object.keys(localUsage).sort(), ['subscriptions', 'usage_state']);
assert.deepEqual(Object.keys(localUsage.usage_state).sort(), ['subscriptions', 'version']);
const localPlus = localUsage.usage_state.subscriptions['openai/plus'];
assert.deepEqual(Object.keys(localPlus).sort(), ['coverage', 'observed_at', 'source', 'windows']);
assert.deepEqual(localPlus.windows.week, {
  used_pct: 25,
  resets_at: futureReset,
  remaining_pct: 75
});
assert.equal(localUsage.usage_state.subscriptions['opencode-go/go'].windows.week.remaining_pct, 90);
assert.ok(!JSON.stringify(localUsage).includes('PRIVATE_LOCAL_'));

// Explicit subscriptions scope both planning and transmitted quota readings.
const scopedRequests = [];
const scopedState = stateWith({
  'openai/plus': {
    ...providerReading(20, ['week']),
    private_subscription: 'PRIVATE_NESTED_SUBSCRIPTION',
    diagnostics: {private_text: 'PRIVATE_NESTED_DIAGNOSTIC'},
    windows: {
      week: {
        used_pct: 20,
        resets_at: futureReset,
        private_window: 'PRIVATE_NESTED_WINDOW'
      }
    }
  },
  'opencode-go/go': {
    ...providerReading(0),
    private_subscription: 'PRIVATE_UNREQUESTED_SUBSCRIPTION'
  }
});
scopedState.private_root = 'PRIVATE_NESTED_ROOT';
const [, scopedAllocate] = tools(async () => scopedState, workerTransport(scopedRequests));
const scopedResult = toolData(await scopedAllocate.execute({
  nodes: [{tier: 0, depends_on: []}],
  subscriptions: [{provider: 'openai', plan: 'plus'}]
}, context()));
assert.equal(scopedResult.plan.covered, 1);
assert.equal(scopedRequests.length, 1);
assert.equal(scopedRequests[0].url, 'https://paretofront.net/mcp');
const scopedPayload = scopedRequests[0].body;
assert.deepEqual(Object.keys(scopedPayload).sort(), ['id', 'jsonrpc', 'method', 'params']);
assert.deepEqual(Object.keys(scopedPayload.params).sort(), ['arguments', 'name']);
assert.equal(scopedPayload.params.name, 'allocate_workload');
const scopedArguments = scopedPayload.params.arguments;
assert.deepEqual(Object.keys(scopedArguments).sort(), ['nodes', 'subscriptions', 'usage_state']);
assert.deepEqual(scopedArguments.nodes, [{tier: 0, depends_on: []}]);
assert.deepEqual(scopedArguments.subscriptions, [{provider: 'openai', plan: 'plus'}]);
assert.deepEqual(Object.keys(scopedArguments.usage_state.subscriptions), ['openai/plus']);
const transmittedPlus = scopedArguments.usage_state.subscriptions['openai/plus'];
assert.deepEqual(Object.keys(transmittedPlus).sort(), ['coverage', 'observed_at', 'source', 'windows']);
assert.deepEqual(transmittedPlus.windows.week, {used_pct: 20, resets_at: futureReset});
assert.ok(!JSON.stringify(scopedPayload).includes('PRIVATE_'));

// Replanning rereads quota: an exhausted Plus with no reset blocks the next wave.
let currentState = stateWith({'openai/plus': providerReading(10, ['week'])});
let rereadCount = 0;
const waveRequests = [];
const [, waveAllocate] = tools(async () => {
  rereadCount++;
  return currentState;
}, workerTransport(waveRequests));
const firstWave = toolData(await waveAllocate.execute({
  nodes: [{tier: 0, depends_on: []}]
}, context()));
assert.equal(firstWave.plan.covered, 1);
assert.ok(firstWave.dag.nodes[0].model_id.startsWith('openai/'));

currentState = stateWith({
  'openai/plus': {
    source: 'provider',
    coverage: 'complete',
    observed_at: new Date().toISOString(),
    windows: {week: {used_pct: 100}}
  }
});
const blockedWave = toolData(await waveAllocate.execute({
  nodes: [{tier: 0, depends_on: []}]
}, context()));
assert.equal(rereadCount, 2);
assert.equal(blockedWave.plan.covered, 0);
assert.equal(blockedWave.dag.nodes[0].model_id, null);
assert.equal(blockedWave.dag.nodes[0].status, 'unassigned');
const exhaustedWindow = waveRequests[1].body.params.arguments.usage_state
  .subscriptions['openai/plus'].windows.week;
assert.deepEqual(exhaustedWindow, {used_pct: 100, resets_at: null});

// The same fresh reread can route the waiting work to available Go quota.
currentState = stateWith({
  'openai/plus': currentState.subscriptions['openai/plus'],
  'opencode-go/go': providerReading(0, ['5h', 'week', 'month'])
});
const reroutedWave = toolData(await waveAllocate.execute({
  nodes: [{tier: 0, depends_on: []}]
}, context()));
assert.equal(rereadCount, 3);
assert.equal(reroutedWave.plan.covered, 1);
assert.ok(reroutedWave.dag.nodes[0].model_id.startsWith('opencode-go/'));
assert.deepEqual(waveRequests[2].body.params.arguments.subscriptions, [
  {provider: 'openai', plan: 'plus'},
  {provider: 'opencode-go', plan: 'go'}
]);

// Raw task text is rejected locally, before either collection or transport.
let rejectedCollectorCalls = 0;
let rejectedTransportCalls = 0;
const [, rejectingAllocate] = tools(async () => {
  rejectedCollectorCalls++;
  return stateWith({'openai/plus': providerReading(0)});
}, async () => {
  rejectedTransportCalls++;
  throw new Error('task text reached transport');
});
for (const field of ['prompt', 'description', 'text', 'task']) {
  await assert.rejects(rejectingAllocate.execute({
    nodes: [{tier: 0, depends_on: []}],
    [field]: 'PRIVATE_TASK_TEXT'
  }, context()), /Supply anonymous nodes and numeric planning settings only/);
}
await assert.rejects(rejectingAllocate.execute({
  nodes: [{tier: 0, depends_on: [], prompt: 'PRIVATE_TASK_TEXT'}]
}, context()), /Each node requires a tier and prerequisite indices only/);
assert.equal(rejectedCollectorCalls, 0);
assert.equal(rejectedTransportCalls, 0);

// No locally detected plans is an actionable error and never calls the worker.
let emptyTransportCalls = 0;
const [, emptyAllocate] = tools(async () => stateWith({}), async () => {
  emptyTransportCalls++;
  throw new Error('empty plan list reached transport');
});
await assert.rejects(emptyAllocate.execute({
  nodes: [{tier: 0, depends_on: []}]
}, context()), /No subscription detected\. Supply subscriptions explicitly\./);
assert.equal(emptyTransportCalls, 0);

console.log('Plugin local quota, scoped privacy, fresh replanning and validation passed');
