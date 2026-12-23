import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {catalog, collect, detectedPlans} from '../scripts/quota.mjs';

const endpoint = 'https://paretofront.net/mcp';
const skillPath = fileURLToPath(new URL('../skills/paretofront/SKILL.md', import.meta.url));
const numberTriple = {type: 'array', minItems: 3, maxItems: 3, items: {type: 'number'}};
const properties = {
  nodes: {
    type: 'array', minItems: 1, maxItems: 60,
    items: {
      type: 'object', additionalProperties: false, required: ['tier', 'depends_on'],
      properties: {
        tier: {type: 'integer', enum: [0, 1, 2]},
        depends_on: {type: 'array', uniqueItems: true, items: {type: 'integer', minimum: 0, maximum: 59}}
      }
    }
  },
  subscriptions: {
    type: 'array', minItems: 1, description: 'Omit to detect locally; overrides restrict planning to these plans.',
    items: {
      type: 'object', additionalProperties: false, required: ['provider', 'plan'],
      properties: {provider: {type: 'string'}, plan: {type: 'string'}}
    }
  },
  hours: {type: 'number', exclusiveMinimum: 0},
  tokens: {type:'object', additionalProperties:false, description:'Per-unit token estimate; input excludes cached reads. Estimate messages for Plus.',
    properties: Object.fromEntries(['input','output','cached','messages'].map(key =>
      [key, {type:'integer', minimum:key === 'messages' ? 1 : 0}]))},
  previewQuality: {type: 'number', minimum: 0, maximum: 100},
  floors: numberTriple, units: numberTriple
};

function timestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

// Reconstruct the wire format. Collector output can contain paths, diagnostics
// and per-model totals, including inside otherwise valid subscription records.
function quotaBundle(state, subscriptions = detectedPlans(state)) {
  if (state.version !== 1 || !Array.isArray(subscriptions)) throw new Error('Invalid quota or plan list');
  const readings = {};
  const plans = subscriptions.map(({provider, plan}) => {
    const known = catalog.providers.find(item => item.id === provider);
    if (!known?.plans.some(item => item.id === plan)) throw new Error('Unknown provider or plan');
    const key = `${provider}/${plan}`;
    const entry = state.subscriptions?.[key];
    const windows = {};
    for (const name of ['5h', 'week', 'month']) {
      const win = entry?.windows?.[name];
      if (entry?.source !== 'provider' || win?.used_pct == null) continue;
      const pct = win.used_pct;
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) throw new Error('Invalid provider quota percentage');
      windows[name] = {used_pct: pct, resets_at: timestamp(win.resets_at)};
    }
    const measured = Object.keys(windows).length;
    readings[key] = {
      source: measured ? 'provider' : 'unknown',
      coverage: measured ? (entry.coverage === 'complete' ? 'complete' : 'partial') : 'unknown',
      observed_at: measured ? timestamp(entry.observed_at) : null, windows
    };
    return {provider, plan};
  });
  return {subscriptions: plans, usage_state: {version: 1, subscriptions: readings}};
}

function anonymousWork(input) {
  if (Object.keys(input).some(key => !Object.hasOwn(properties, key)) ||
      !Array.isArray(input.nodes) || !input.nodes.length || input.nodes.length > 60) {
    throw new Error('Supply anonymous nodes and numeric planning settings only');
  }
  const nodes = input.nodes.map(node => {
    const {tier, depends_on} = node;
    if (Object.keys(node).length !== 2 || ![0, 1, 2].includes(tier) ||
        !Array.isArray(depends_on) || !depends_on.every(id => Number.isInteger(id) && id >= 0 && id < input.nodes.length)) {
      throw new Error('Each node requires a tier and prerequisite indices only');
    }
    return {tier, depends_on};
  });
  const work = {nodes};
  if (input.tokens !== undefined) {
    work.tokens = {};
    for (const [key, count] of Object.entries(input.tokens)) {
      if (!Object.hasOwn(properties.tokens.properties, key) || !Number.isSafeInteger(count) ||
          count < properties.tokens.properties[key].minimum) throw new Error('Invalid token estimate');
      work.tokens[key] = count;
    }
  }
  for (const key of ['hours', 'previewQuality', 'units', 'floors']) {
    const value = input[key];
    if (value === undefined) continue;
    if (properties[key] === numberTriple
      ? !Array.isArray(value) || value.length !== 3 || !value.every(Number.isFinite)
      : !Number.isFinite(value)) throw new Error(`Invalid ${key}`);
    work[key] = value;
  }
  return work;
}

export function tools(readState = collect, request = fetch) {
  return [{
    name: 'usage_stats',
    description: 'Check local subscriptions and remaining quota. Missing readings are unknown. No call to ParetoFront.',
    input: {type: 'object', properties: {}, additionalProperties: false},
    async execute(_, {signal}) {
      const state = await readState(signal);
      const result = quotaBundle(state);
      for (const [key, entry] of Object.entries(result.usage_state.subscriptions)) {
        if (state.subscriptions[key]?.source === 'local_estimate') {
          entry.source = 'local_estimate';
          entry.coverage = 'partial';
        }
        for (const win of Object.values(entry.windows)) win.remaining_pct = 100 - win.used_pct;
      }
      return {content: JSON.stringify(result)};
    }
  }, {
    name: 'pareto_allocate',
    description: 'Use the ParetoFront skill. Send anonymous dependency indices, tiers (0 routine, 1 judgment, 2 reasoning), plan IDs and fresh aggregate provider quota to paretofront.net. Replan unfinished work after each wave.',
    input: {type: 'object', properties, required: ['nodes'], additionalProperties: false},
    async execute(input, {signal}) {
      const work = anonymousWork(input);
      const bundle = quotaBundle(await readState(signal), input.subscriptions);
      if (!bundle.subscriptions.length) throw new Error('No subscription detected. Supply subscriptions explicitly.');
      const response = await request(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: {name: 'allocate_workload', arguments: {...work, ...bundle}}})
      });
      if (!response.ok) throw new Error(`ParetoFront HTTP ${response.status}`);
      const {result, error} = await response.json();
      if (!result?.structuredContent?.dag || result.isError) {
        throw new Error(error?.message || result?.content?.[0]?.text || 'Invalid allocation response');
      }
      return {content: JSON.stringify(result.structuredContent)};
    }
  }];
}

export default {
  id: 'opencode-usage-stats',
  async setup(ctx) {
    const markdown = readFileSync(skillPath, 'utf8');
    const skill = {
      id: 'paretofront', name: 'ParetoFront', path: skillPath,
      description: markdown.match(/^description: (.+)$/m)[1],
      content: markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
    };
    await ctx.skill.transform(editor => {
      if (editor.get(skill.id)) editor.update(skill.id, current => Object.assign(current, skill));
      else editor.add(skill);
    });
    await ctx.tool.transform(editor => {
      for (const tool of tools()) editor.add(tool);
    });
  }
};
