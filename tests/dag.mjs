import {readFile} from 'node:fs/promises';
import worker from '../dist/worker.js';

function check(condition, message) {
  if (!condition) throw new Error(message);
}
async function post(path, body, status = 200) {
  const response = await worker.fetch(new Request('https://paretofront.net' + path, {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)
  }));
  const result = await response.json();
  check(response.status === status, JSON.stringify(result).slice(0, 300));
  return result;
}
function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
let nextRpcId = 2;
async function callAllocate(arguments_) {
  return post('/mcp', {
    jsonrpc: '2.0', id: nextRpcId++, method: 'tools/call',
    params: {name: 'allocate_workload', arguments: arguments_}
  });
}
function toolData(response) {
  check(response.result && !response.result.isError,
    'MCP tool call failed: ' + JSON.stringify(response).slice(0, 300));
  return response.result.structuredContent || JSON.parse(response.result.content[0].text);
}
function expectToolError(response, message) {
  check(response.result?.isError === true,
    message + ': ' + JSON.stringify(response).slice(0, 300));
}

const subscriptions = [{provider: 'openai', plan: 'plus'}];
const tools = await post('/mcp', {jsonrpc: '2.0', id: 1, method: 'tools/list'});
const allocateTool = tools.result?.tools?.find(tool => tool.name === 'allocate_workload');
const schema = allocateTool?.inputSchema;
check(schema?.type === 'object' && schema.additionalProperties === false,
  'allocate_workload schema must be a closed object');
check(Array.isArray(schema.required) && schema.required.includes('nodes'),
  'MCP allocate_workload must require nodes');
check(schema.properties?.nodes && !Object.hasOwn(schema.properties, 'counts'),
  'MCP allocate_workload must expose nodes only, not counts');
const subscriptionSchema = schema.properties?.subscriptions;
check(schema.required.includes('subscriptions'), 'Remote allocation must require subscriptions');
check(subscriptionSchema?.type === 'array' && subscriptionSchema.minItems === 1,
  'MCP allocate_workload subscriptions must contain at least one item');
check(['provider', 'plan'].every(field => subscriptionSchema.items?.required?.includes(field)),
  'MCP allocate_workload subscriptions must require provider and plan');
const nodeSchema = schema.properties.nodes.items;
check(nodeSchema?.type === 'object' && nodeSchema.additionalProperties === false,
  'MCP DAG nodes must reject extra fields');
check(['tier', 'depends_on'].every(field => nodeSchema.required?.includes(field)),
  'MCP DAG nodes must require tier and depends_on');
check(nodeSchema.properties?.depends_on?.uniqueItems === true,
  'MCP DAG dependencies must be unique');

const nodes = [
  {tier: 0, depends_on: [2]},
  {tier: 0, depends_on: [2]},
  {tier: 1, depends_on: []},
  {tier: 2, depends_on: [0, 1]}
];
const result = await post('/api/v1/allocate', {subscriptions, nodes});
check(Array.isArray(result.dag?.nodes) && result.dag.nodes.length === nodes.length,
  'DAG nodes missing or wrong length');
result.dag.nodes.forEach((node, index) => {
  check(typeof node?.model_id === 'string' && node.model_id.length > 0,
    'Missing model_id for node ' + index);
  check(same(node.depends_on, nodes[index].depends_on),
    'Wrong depends_on for node ' + index);
});
check(same(result.dag.waves, [[2], [0, 1], [3]]), 'Wrong HTTP DAG waves');
check(same(result.dag.ready_now, [2]), 'Release only roots, including forward references');
const afterReset = toolData(await callAllocate({subscriptions, nodes, hours: 2, usage_state: {
  version: 1, subscriptions: {'openai/plus': {
    source: 'provider', observed_at: '2026-01-01T00:00:00Z',
    windows: {'5h': {used_pct: 100, resets_at: '2026-01-01T01:00:00Z'}}
  }}
}}));
check(afterReset.plan.covered === 4 && same(afterReset.dag.ready_now, []) &&
  same(afterReset.dag.deferred, [2]), 'Do not dispatch work relying on a future quota reset');
// Choose a remaining allowance that fits one sibling but not both.
const siblings = [{tier: 0, depends_on: []}, {tier: 0, depends_on: []}];
const snapshot = JSON.parse(await readFile(
  new URL('../site/snapshot.json', import.meta.url), 'utf8'));
const unitCost = Math.min(...snapshot.models.filter(model =>
  model.model_id.startsWith('openai/') && model.intelligence >= 32
).map(model => model.aa_cost_per_task));
const shared = toolData(await callAllocate({
  subscriptions: [{...subscriptions[0], weekly_allowance_usd: unitCost * 1.5}],
  nodes: siblings, hours: 2, usage_state: {version: 1, subscriptions: {'openai/plus': {
    source: 'provider', observed_at: '2026-01-01T00:00:00Z',
    windows: {week: {used_pct: 0, resets_at: '2026-01-01T01:00:00Z'}}
  }}}
}));
check(shared.plan.covered === 2 && same(shared.dag.ready_now, [0]) &&
  same(shared.dag.deferred, [1]), 'Siblings must share the pre-reset allowance');
check(result.plan?.covered === 4, 'Plan did not cover all DAG nodes');
check(same(result.settings?.counts, [2, 1, 1]), 'Wrong settings.counts');

for (const invalid of [undefined, null, [], [{provider: 'openai'}], [{...subscriptions[0], token: 'dummy'}]]) {
  expectToolError(await callAllocate({nodes, subscriptions: invalid}), 'Invalid subscription bundle accepted');
}
const mcp = toolData(await callAllocate({subscriptions, nodes}));
check(same(mcp.dag?.waves, [[2], [0, 1], [3]]),
  'MCP did not allow forward references or return the expected waves');
check(same(mcp.plan, result.plan), 'HTTP/MCP DAG plan mismatch');
check(mcp.plan.rows.length > 0 && mcp.plan.rows.every(row => row.id.startsWith('openai/')),
  'Explicitly selected OpenAI Plus must only yield OpenAI models');

const blocked = await post('/api/v1/allocate', {subscriptions, floors:[0,0,100],
  nodes:[{tier:0, depends_on:[1]}, {tier:2, depends_on:[]}, {tier:0, depends_on:[]}]});
check(blocked.plan.covered === 1 && same(blocked.dag.waves, [[2]]) &&
  blocked.dag.nodes[0].status === 'blocked' && blocked.dag.nodes[0].model_id === null,
  'Dependent work was charged without its prerequisite');

await post('/api/v1/allocate', {
  subscriptions,
  nodes: [
    {tier: 0, depends_on: [1]},
    {tier: 0, depends_on: [0]}
  ]
}, 400);
await post('/api/v1/allocate', {
  subscriptions,
  nodes: [{tier: 0, depends_on: [1]}]
}, 400);
for (const field of ['prompt', 'description', 'text']) {
  await post('/api/v1/allocate', {
    subscriptions,
    nodes: [{tier: 0, depends_on: [], [field]: 'raw task text'}]
  }, 400);
  await post('/api/v1/allocate', {subscriptions, nodes, [field]: 'raw task text'}, 400);
}
await post('/api/v1/allocate', {subscriptions, nodes, counts: [2, 1, 1]}, 400);

expectToolError(await callAllocate({subscriptions, counts: [1, 0, 0]}),
  'MCP accepted counts instead of nodes');
expectToolError(await callAllocate({subscriptions}), 'MCP accepted a missing nodes field');
expectToolError(await callAllocate({subscriptions, nodes, counts: [2, 1, 1]}),
  'MCP accepted counts alongside nodes');
expectToolError(await callAllocate({subscriptions, nodes, unexpected: true}),
  'MCP accepted an extra top-level field');

const invalidNodes = [
  ['a cycle', [{tier: 0, depends_on: [1]}, {tier: 0, depends_on: [0]}]],
  ['a self dependency', [{tier: 0, depends_on: [0]}]],
  ['duplicate dependencies', [
    {tier: 0, depends_on: []}, {tier: 1, depends_on: [0, 0]}
  ]],
  ['a negative dependency', [{tier: 0, depends_on: [-1]}]],
  ['an out-of-range dependency', [{tier: 0, depends_on: [1]}]],
  ['a non-integer dependency', [{tier: 0, depends_on: [0.5]}]],
  ['a missing tier', [{depends_on: []}]],
  ['missing depends_on', [{tier: 0}]],
  ['an extra node field', [{tier: 0, depends_on: [], prompt: 'raw task text'}]]
];
for (const [message, invalid] of invalidNodes) {
  expectToolError(await callAllocate({subscriptions, nodes: invalid}), 'MCP accepted ' + message);
}
for (let tier = 0; tier <= 2; tier++) {
  const excessive = Array.from({length: 21}, () => ({tier, depends_on: []}));
  expectToolError(await callAllocate({subscriptions, nodes: excessive}),
    'MCP accepted more than 20 nodes in tier ' + tier);
}

console.log('HTTP DAG/counts compatibility, MCP schema, waves and validation passed');
