import {execFile} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const collector = fileURLToPath(new URL('./usage_state.py', import.meta.url));
export const catalog = JSON.parse(readFileSync(new URL('../site/snapshot.json', import.meta.url), 'utf8')).catalog;

export async function collect(signal) {
  const {stdout} = await promisify(execFile)('python3', [collector, '--windows', '--go-usage'], {
    timeout: 30000, maxBuffer: 8 * 1024 * 1024, signal
  }).catch(() => { throw new Error('Quota collection failed. Check scripts/usage_state.py --windows --go-usage locally.'); });
  return JSON.parse(stdout).usage_state;
}

export function detectedPlans(state) {
  const plans = [];
  for (const [key, entry] of Object.entries(state.subscriptions || {})) {
    const [provider, plan] = key.split('/');
    if (entry.source !== 'provider' && entry.source !== 'local_estimate') continue;
    if (provider === 'openai' && entry.source !== 'provider') continue;
    const available = catalog.providers.find(item => item.id === provider)?.plans;
    if (!available) continue;
    const id = plan === 'default' && available.length === 1 ? available[0].id : plan;
    if (available.some(item => item.id === id)) plans.push({provider, plan: id});
  }
  return plans;
}
