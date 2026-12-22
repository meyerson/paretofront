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
function nodesForCounts(counts) {
  return counts.flatMap((count, tier) =>
    Array.from({length: count}, () => ({tier, depends_on: []})));
}
const workload = {
  counts: [10, 0, 2], budget: 0.65, hours: 2,
  subscriptions: [{provider: 'opencode-go', plan: 'go'}]
};
const api = await post('/api/v1/allocate', workload);
check(api.plan.covered > 0 && api.plan.cost <= workload.budget, 'No affordable allocation');
const {counts, ...workloadSettings} = workload;
const rpc = await post('/mcp', {
  jsonrpc: '2.0', id: 1, method: 'tools/call',
  params: {name: 'allocate_workload', arguments: {
    ...workloadSettings, nodes: nodesForCounts(counts)
  }}
});
const mcp = rpc.result.structuredContent || JSON.parse(rpc.result.content[0].text);
check(JSON.stringify(mcp.plan) === JSON.stringify(api.plan), 'HTTP/MCP mismatch');
const exhausted = await post('/api/v1/allocate', {...workload, usage_state: {
  version: 1, subscriptions: {'opencode-go/go': {
    source: 'provider', coverage: 'complete', observed_at: new Date().toISOString(),
    windows: {'5h': {used_pct: 100, resets_at: new Date(Date.now() + 4 * 3600000).toISOString()}}
  }}
}});
check(!exhausted.plan?.covered, 'Allocated exhausted quota');
check(exhausted.scenario_url === api.scenario_url, 'Usage leaked into scenario');
const plus = {...workload, subscriptions: [{provider: 'openai', plan: 'plus'}], freeUnits: 100};
check(!(await post('/api/v1/allocate', plus)).plan.covered, 'Free quota applied to paid Plus');
const priced = await post('/api/v1/allocate', {
  ...plus, subscriptions: [{...plus.subscriptions[0], weekly_allowance_usd: 250}]
});
check(priced.plan.covered > 0 && priced.plan.rows.every(row => row.id.startsWith('openai/')),
  'OpenAI models missing despite explicit allowance');
const free = await post('/api/v1/allocate', {
  ...workload, subscriptions: [{provider: 'opencode', plan: 'free'}], freeUnits: 10,
  usage_state: {version: 1, subscriptions: {'opencode/free': {
    source: 'provider', coverage: 'complete', windows: {week: {used_pct: 100}}
  }}}
});
check(!free.plan.covered, 'Assumed free quota overrode provider exhaustion');
await post('/api/v1/allocate', {...workload, counts: [-1, 0, 2]}, 400);
console.log('Workload HTTP/MCP, quota, privacy and validation passed');
const preview = {subscriptions: plus.subscriptions, counts: workload.counts};
const best = await post('/api/v1/allocate', preview);
check(api.basis === 'subscription' && best.basis === 'list' && best.conditional, 'Wrong pricing basis');
check(best.plan.covered === 12 && best.plan.rows.every(row => row.id.startsWith('openai/')), 'Plus missing');
const point = best.frontier[best.selected_index];
check(['cost', 'covered', 'quality'].every(key => point[key] === best.plan[key]), 'Wrong frontier position');
const {counts: previewCounts, ...previewSettings} = preview;
const upgrade = await post('/mcp', {jsonrpc:'2.0', id:2, method:'tools/call',
  params:{name:'allocate_workload', arguments:{
    ...previewSettings, nodes:nodesForCounts(previewCounts), previewQuality:100
  }}});
const highest = upgrade.result.structuredContent;
check(highest.plan.covered === 12 && highest.plan.quality >= best.plan.quality, 'Upgrade lost coverage');
check(highest.selected_index === best.frontier.length - 1, 'Wrong upgrade');
await post('/api/v1/allocate', {...preview, previewQuality:101}, 400);
await post('/api/v1/allocate', {...workload, previewQuality:0}, 400);
