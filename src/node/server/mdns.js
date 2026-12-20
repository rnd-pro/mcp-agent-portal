// @ctx mdns.ctx
import childProcess, { spawn as t } from 'node:child_process';
import e from"node:dgram";
import fs from 'node:fs';
import path from 'node:path';
import { isProcessAlive } from '../ops/process.js';
const r="224.0.0.251";
export function registerLocal(t,e,s){if("darwin"===process.platform)return announceWithDnsSd(t,e,s);if("linux"===process.platform){const e=c(t);if(e)return e}return o(t)}
// macOS: one dns-sd announcer per host name in this process; a newer registration replaces the older own child.
// The record beside gateway.pid (stateDir) names the announcer this gateway instance started, so a later run can
// clear one an earlier run left behind. Only that recorded PID is stopped, only when the run that recorded it is gone
// and its command line is still the announcer for the same host name. Nothing is matched or stopped by name pattern.
const ownAnnouncers = new Map();

function readAnnouncerRecord(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isAnnouncerFor(pid, host) {
  try {
    let commandLine = childProcess.execFileSync('ps', [
      '-o',
      'command=',
      '-p',
      String(pid),
    ], {
      encoding: 'utf8',
    });
    let args = commandLine.trim().split(/\s+/);
    return path.basename(args[0]) === 'dns-sd' && args[1] === '-P' && args.includes(host);
  } catch {
    return false;
  }
}

function stopStaleAnnouncer(file, host) {
  let record = file && readAnnouncerRecord(file);
  if (!record || record.host !== host || !Number.isInteger(record.pid)) return;
  if (record.owner !== process.pid && isProcessAlive(record.owner)) return;
  if (!isAnnouncerFor(record.pid, host)) return;
  try {
    process.kill(record.pid);
  } catch { /* already gone */ }
}

function announceWithDnsSd(host, port, stateDir) {
  ownAnnouncers.get(host)?.cleanup();
  let file = stateDir ? path.join(stateDir, `mdns-${host}.json`) : null;
  stopStaleAnnouncer(file, host);
  let child = childProcess.spawn('dns-sd', [
    '-P',
    'Project Graph',
    '_http._tcp',
    '',
    String(port),
    host,
    '127.0.0.1',
  ], {
    stdio: 'ignore',
    detached: false,
  });
  child.on('error', () => {});
  child.unref();
  if (file && child.pid) {
    try {
      fs.mkdirSync(stateDir, {
        recursive: true,
      });
      fs.writeFileSync(file, JSON.stringify({
        pid: child.pid,
        owner: process.pid,
        host,
      }));
    } catch { /* the advert works without the record */ }
  }
  let advert = {
    method: 'Bonjour (dns-sd)',
    alive: () => child.exitCode === null && child.signalCode === null,
    cleanup: () => {
      if (ownAnnouncers.get(host) === advert) ownAnnouncers.delete(host);
      try {
        child.kill();
      } catch { /* already gone */ }
      if (file && readAnnouncerRecord(file)?.pid === child.pid) {
        try {
          fs.unlinkSync(file);
        } catch { /* already removed */ }
      }
    },
  };
  ownAnnouncers.set(host, advert);
  return advert;
}
function c(e){try{const r=t("avahi-publish-address",["-R",e,"127.0.0.1"],{stdio:"ignore",detached:!1});let n=!1;return r.on("error",()=>{n=!0}),r.unref(),n?null:{method:"Avahi",cleanup:()=>{try{r.kill()}catch{}}}}catch{return null}}
function o(t){const n=t.split("."),c=Buffer.concat([...n.map(t=>{const e=Buffer.alloc(1+t.length);return e[0]=t.length,e.write(t,1,"ascii"),e}),Buffer.from([0])]);let o;try{o=e.createSocket({type:"udp4",reuseAddr:!0})}catch{return{method:"none",cleanup:()=>{}}}o.on("message",t=>{if(t.length<12)return;if(32768&t.readUInt16BE(2))return;if(0===t.readUInt16BE(4))return;if(12+c.length+4>t.length)return;if(0!==t.compare(c,0,c.length,12,12+c.length))return;const e=12+c.length,n=t.readUInt16BE(e),i=32767&t.readUInt16BE(e+2);if(1!==n||1!==i)return;const a=Buffer.alloc(12+c.length+10+4);let l=0;a.writeUInt16BE(0,l),l+=2,a.writeUInt16BE(33792,l),l+=2,a.writeUInt16BE(0,l),l+=2,a.writeUInt16BE(1,l),l+=2,a.writeUInt16BE(0,l),l+=2,a.writeUInt16BE(0,l),l+=2,c.copy(a,l),l+=c.length,a.writeUInt16BE(1,l),l+=2,a.writeUInt16BE(32769,l),l+=2,a.writeUInt32BE(120,l),l+=4,a.writeUInt16BE(4,l),l+=2,a[l++]=127,a[l++]=0,a[l++]=0,a[l++]=1,o.send(a,0,l,5353,r)}),o.on("error",()=>{try{o.close()}catch{}});try{o.bind({port:5353,exclusive:!1},()=>{try{o.addMembership(r),o.setMulticastTTL(255)}catch{try{o.close()}catch{}}})}catch{return{method:"none",cleanup:()=>{}}}return{method:"Node.js mDNS",cleanup:()=>{try{o.close()}catch{}}}}
