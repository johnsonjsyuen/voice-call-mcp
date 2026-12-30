import { z } from 'zod';
import type { Ari } from './ari.ts';
import type { AndroidGateway } from './android-gateway.ts';
import type { CallManager } from './calls.ts';
import { maintenanceLocked } from './maintenance.ts';
import { config } from './config.ts';
import { legacySystem } from './phone-system.ts';
import { pbxConnected } from './admin/pbx.ts';

const endpoints = z.array(z.object({
  resource:z.string(), state:z.string(), channel_ids:z.array(z.string()).optional(),
}));

// Never infer idle from a missing channel list or reuse a stale dashboard sample.
export async function readEndpoints(ari:Ari) {
  if (!pbxConnected(ari)) return;
  try {
    const rows = endpoints.parse(await ari.req('GET','/endpoints/PJSIP'));
    if (ari.connected) return rows.map(row=>({
      id:row.resource, state:row.state, channels:row.channel_ids?.length,
    }));
  } catch { /* ARI errors may include sensitive request details. */ }
}

type Occupancy = Pick<CallManager,'gatewayOccupancy'>;
type Devices = Awaited<ReturnType<typeof readEndpoints>>;
type Reports = ReturnType<AndroidGateway['reports']>;

export function lineHealth(ari:Ari, calls:Occupancy, devices:Devices, reports?:Reports) {
  const maintenance = maintenanceLocked();
  const connected = pbxConnected(ari);
  const system = config.system ?? legacySystem(process.env,{});
  const lines = system.gateways.map(({id,kind,endpoint,incoming,outgoing,limits})=>{
    const reasons:string[] = [];
    if (maintenance) reasons.push('maintenance_locked');
    const device = connected && devices ? devices.find(d=>d.id===endpoint) : undefined;
    const sip = device?.state==='online' || device?.state==='offline' ? device.state : 'unknown';
    if (!connected) reasons.push('pbx_disconnected');
    else if (!devices) reasons.push('sip_query_failed');
    else if (!device) reasons.push('sip_endpoint_missing');
    else if (sip!=='online') reasons.push(sip==='offline'?'sip_offline':'sip_unknown');

    const android = kind==='android';
    const report = android ? reports?.[id] : undefined;
    const health = report?.online ? report.health : undefined;
    const telemetry = !android ? 'not_applicable' : health ? 'fresh' : report?.health ? 'stale' : 'missing';
    if (android && !health) reasons.push(telemetry==='stale'?'telemetry_stale':'telemetry_missing');
    if (health) {
      if (!health.registered) reasons.push('android_unregistered');
      if (!health.privileged) reasons.push('audio_access_denied');
      if (!health.cellular) reasons.push('cellular_unavailable');
    }
    if (!android) reasons.push('physical_line_unverified');
    // ARI and the bridge can observe the same call. Match the two independent
    // admission checks, including reservations made before a channel appears.
    const occupied = Math.max(device?.channels ?? 0, calls.gatewayOccupancy(id));
    const capacity = limits.simultaneous;
    const full = occupied >= capacity;
    const busy = full || (!!health && health.callState!=='idle');
    const activity = busy ? 'busy' : occupied ? 'in_use' :
      device?.channels===0 && (!android || health) ? 'idle' : 'unknown';
    if (full) reasons.push('capacity_exhausted');
    if (busy) reasons.push('line_busy');
    if (activity==='unknown') reasons.push('activity_unknown');
    else if (!busy && device?.channels===undefined && sip==='online') reasons.push('channels_unknown');

    const blocked = maintenance || !connected || sip==='offline' || busy ||
      (health && (!health.registered || !health.privileged || !health.cellular));
    const state = blocked ? 'unavailable' : sip==='unknown' ? 'unknown' :
      !health || device?.channels===undefined ? 'degraded' : 'ready';
    const direction = (enabled:boolean, key:'incoming'|'outgoing')=>{
      if (!enabled || (report?.paired && !report[key])) {
        reasons.push(key+'_disabled');
        return 'unavailable';
      }
      if (key==='outgoing' && (!config.realWorldDialling ||
          (config.gateways.mode==='fixed' && config.gateways.fixed!==id))) {
        reasons.push('outgoing_policy_blocked');
        return 'unavailable';
      }
      return state;
    };
    const inbound = direction(incoming,'incoming');
    const outbound = direction(outgoing,'outgoing');
    return {
      id, kind, status:inbound==='unavailable' && outbound==='unavailable' ? 'unavailable' : state,
      incoming:inbound, outgoing:outbound, sip, activity, capacity, telemetry,
      audio_access:health?.privileged ?? null, cellular:health?.cellular ?? null,
      registered:health?.registered ?? null, audio_verified:false, reasons,
    };
  });
  return { pbx_connected:connected, lines };
}

export async function getLineHealth(ari:Ari, calls:Occupancy, android?:AndroidGateway) {
  const devices = await readEndpoints(ari);
  let reports;
  try { reports = android?.reports(); }
  catch { /* Storage failure means no current telemetry. */ }
  return lineHealth(ari,calls,devices,reports);
}
