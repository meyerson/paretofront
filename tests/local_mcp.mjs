import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const subscriptions = [{provider: 'openai', plan: 'plus'}];

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function runMcp(messages) {
  const input = messages.map(message => JSON.stringify(message)).join('\n') + '\n';
  const result = spawnSync(process.execPath, ['scripts/local_mcp.mjs'], {
    cwd: repoRoot,
    input,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 10 * 1024 * 1024,
    // Any accidental collector invocation must fail rather than read real usage.
    env: {...process.env, PATH: '/nonexistent'}
  });
  if (result.error) throw result.error;
  const output = (result.stdout || '').trim();
  check(result.status === 0,
    'local_mcp exited ' + result.status + ': ' + (result.stderr || output).slice(0, 1000));
  const responses = output ? output.split(/\r?\n/).filter(line => line.trim()).map(line => {
    try {
      return JSON.parse(line);
    } catch (error) {
      throw new Error('Invalid JSON-RPC line: ' + line.slice(0, 300));
    }
  }) : [];
  return {responses, stderr: result.stderr || ''};
}

function responseById(responses, id) {
  const response = responses.find(item => item && item.id === id);
  check(response, 'Missing JSON-RPC response for id ' + id);
  return response;
}

function toolData(response) {
  check(response.result && !response.result.isError,
    'Tool call failed: ' + JSON.stringify(response).slice(0, 500));
  return response.result.structuredContent || JSON.parse(response.result.content[0].text);
}

function usageState(usedPct) {
  return {
    version: 1,
    subscriptions: {
      'openai/plus': {
        source: 'provider',
        coverage: 'complete',
        observed_at: new Date().toISOString(),
        windows: {week: {used_pct: usedPct}}
      }
    }
  };
}

const {responses} = runMcp([
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: {name: 'local-mcp-test', version: '1.0'}
    }
  },
  {jsonrpc: '2.0', method: 'notifications/initialized'},
  {jsonrpc: '2.0', id: 2, method: 'tools/list'},
  {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'allocate_workload',
      arguments: {
        subscriptions,
        nodes: [{tier: 0, depends_on: []}],
        usage_state: usageState(100)
      }
    }
  },
  {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'allocate_workload',
      arguments: {
        nodes: [{tier: 0, depends_on: []}],
        usage_state: usageState(10)
      }
    }
  }
]);

check(responses.length === 4,
  'Expected 4 responses (notification ignored), got ' + responses.length);
check(responses.every(item => item && item.jsonrpc === '2.0' && item.id !== undefined),
  'Unexpected response without id or jsonrpc version');

const initialize = responseById(responses, 1);
check(initialize.result && typeof initialize.result.protocolVersion === 'string',
  'initialize did not return a protocolVersion');
check(initialize.result.capabilities && initialize.result.capabilities.tools,
  'initialize did not advertise tools capability');
check(initialize.result.serverInfo && initialize.result.serverInfo.name,
  'initialize did not return serverInfo');

const toolsList = responseById(responses, 2);
check(Array.isArray(toolsList.result?.tools), 'tools/list did not return tools');
const allocateTool = toolsList.result.tools.find(tool => tool?.name === 'allocate_workload');
check(allocateTool, 'tools/list missing allocate_workload');
const schema = allocateTool.inputSchema;
check(!schema.required.includes('subscriptions'), 'Local subscriptions must be inferable');
check(schema?.additionalProperties === false && schema.required?.includes('nodes'),
  'Local allocate_workload schema must require nodes and reject extra fields');
check(schema.properties?.nodes && !Object.hasOwn(schema.properties, 'counts'),
  'Local allocate_workload schema must not expose counts');
const nodeSchema = schema.properties.nodes.items;
check(nodeSchema?.additionalProperties === false &&
  ['tier', 'depends_on'].every(field => nodeSchema.required?.includes(field)),
  'Local DAG schema must require tier and depends_on and reject extra node fields');

const exhausted = toolData(responseById(responses, 3));
check(!exhausted.plan?.covered, 'Exhausted OpenAI quota still covered tasks');

const available = toolData(responseById(responses, 4));
check(available.dag && Array.isArray(available.dag.nodes) && available.dag.nodes.length === 1,
  'Missing DAG assignment for node');
check(typeof available.dag.nodes[0]?.model_id === 'string' &&
  available.dag.nodes[0].model_id.startsWith('openai/'),
  'Expected OpenAI assignment, got ' + available.dag.nodes[0]?.model_id);
check(available.conditional === true,
  'Expected conditional plan for unknown paid OpenAI allowance');

console.log('Local stdio MCP initialize, notification, tools/list and allocate_workload passed');
