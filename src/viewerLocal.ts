import { protectViewerSecret } from './liveViewer.ts';
// Local-only credential discovery. No credentials leave loopback or enter public payloads.
export async function localViewerToken(env = process.env, request: typeof fetch = fetch) {
  if(env.OFFICE_TOKEN) { protectViewerSecret(env.OFFICE_TOKEN); return env.OFFICE_TOKEN; }
  const user = Object.entries(env).find(([k,v])=>/(?:^|_)(?:USER|USERNAME)$/.test(k) && k !== 'USERNAME' && v)?.[1];
  const pass = Object.entries(env).find(([k,v])=>/(?:^|_)(?:PASS|PASSWORD)$/.test(k) && v)?.[1];
  const headers:Record<string,string> = user && pass ? {authorization:'Basic '+Buffer.from(user+':'+pass).toString('base64')} : {};
  const response = await request('http://127.0.0.1:4800/3d',{headers,signal:AbortSignal.timeout(10000)});
  if(!response.ok) throw Error('Local viewer authentication unavailable');
  const token = (await response.text()).match(/name="office-token" content="([^"]+)"/)?.[1];
  if(!token) throw Error('Local viewer token unavailable');
  protectViewerSecret(token);
  return token;
}
