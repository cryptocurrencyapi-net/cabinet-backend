import { BlockList, isIP } from 'node:net';
import dns from 'node:dns/promises';
import { config } from '../config.js';

const internal = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) internal.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) internal.addSubnet(net, prefix, 'ipv6');

function isInternalIp(ip: string): boolean {
  return internal.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');
}

function hostOf(u: URL): string {
  return u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

export function callbackUrlProblem(raw: string | null | undefined): string | null {
  const value = (raw || '').trim();
  if (!value || value === '-') return null;
  let u: URL;
  try { u = new URL(value); } catch { return 'Not a valid URL'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'The URL must start with http:// or https://';
  if (u.username || u.password) return 'The URL must not contain a user name or password';
  if (config.allowPrivateCallbacks) return null;
  const host = hostOf(u);
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')
    || (isIP(host) && isInternalIp(host))) return 'The URL points to an internal address';
  return null;
}

export async function deliveryProblem(url: string): Promise<string | null> {
  const problem = callbackUrlProblem(url);
  if (problem || config.allowPrivateCallbacks) return problem;
  const host = hostOf(new URL(url.trim()));
  if (isIP(host)) return null;
  try {
    const found = await dns.lookup(host, { all: true });
    if (found.some((a) => isInternalIp(a.address))) return `${host} resolves to an internal address`;
  } catch { /* not resolved */ }
  return null;
}
