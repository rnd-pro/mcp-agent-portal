// @ctx local-gateway.ctx
import '../ops/isolation.js';
import t from"node:http";import e from"node:net";import r from"node:fs";import o from"node:path";import{registerLocal as n}from"./mdns.js";import{isLoopbackAddress}from"./loopback-address.js";
const s=process.env.PORTAL_LOCAL_GATEWAY_DIR||o.join(process.env.HOME||process.env.USERPROFILE||"/tmp",".local-gateway"),c=o.join(s,"services.json"),i=o.join(s,"gateway.pid"),a=o.join(s,"backends"),gatewayDir=s;
function p(){try{return JSON.parse(r.readFileSync(c,"utf8"))}catch{return{}}}
function l(t){r.mkdirSync(s,{recursive:!0}),r.writeFileSync(c,JSON.stringify(t,null,2))}
export function reconcileBackendRoutes(){if(!r.existsSync(a))return;const t=r.readdirSync(a).filter(t=>t.endsWith(".json"));let e=!1;const n=p();n["portal.local"]=n["portal.local"]||{name:"mcp-agent-portal",routes:{}};n["portal.local"].routes=n["portal.local"].routes||{};const liveRoutes=new Set,liveProjects=new Map;for(const s of t)try{const t=JSON.parse(r.readFileSync(o.join(a,s),"utf8"));try{process.kill(t.pid,0)}catch{try{r.unlinkSync(o.join(a,s))}catch{}continue}const c=t.projectName||t.project&&o.basename(t.project)||t.name||"root",i=`/${c}`;liveRoutes.add(i);t.project&&liveProjects.set(t.project,i);const route=n["portal.local"].routes[i];(!route||route.port!==t.port||route.pid!==t.pid||route.projectPath!==t.project)&&(n["portal.local"].routes[i]={port:t.port,pid:t.pid,projectPath:t.project,projectName:c},e=!0)}catch(err){console.error("[gateway] Error parsing backend", err)}for(const[t,e2]of Object.entries(n["portal.local"].routes)){if(liveRoutes.has(t))continue;const r2=e2.projectPath&&liveProjects.get(e2.projectPath);if(r2&&r2!==t){delete n["portal.local"].routes[t];e=!0;continue}try{process.kill(e2.pid,0)}catch{delete n["portal.local"].routes[t];e=!0}}e&&l(n)}
function d(){reconcileBackendRoutes()}
const registrations = new Map();
const adverts = new Map();

function removeRegisteredRoute(host, routePath, route) {
  let current = p();
  let entry = current[host];
  let currentRoute = routePath ? entry?.routes?.[routePath] : entry;
  if (!currentRoute || currentRoute.pid !== process.pid || currentRoute.port !== route.port
    || currentRoute.projectPath !== route.projectPath || currentRoute.name !== route.name
    || currentRoute.projectName !== route.projectName) return;

  if (routePath) {
    delete entry.routes[routePath];
    if (!Object.keys(entry.routes).length) delete entry.routes;
  } else {
    delete entry.port;
    delete entry.pid;
  }
  if (!entry.port && !entry.routes && Object.keys(entry).every((key) => key === 'name')) {
    delete current[host];
  }
  l(current);
}

function releaseAdvert(host, key, cleanup) {
  let shared = adverts.get(host);
  if (shared?.owners.get(key) !== cleanup) return;
  shared.owners.delete(key);
  if (shared.owners.size) return;
  adverts.delete(host);
  shared.advert.cleanup();
}

function cleanGatewayResource(release, resource) {
  try {
    release();
  } catch {
    console.error(`[gateway] Could not release ${resource}; check gateway state before restarting.`);
  }
}

/**
 * @param {string} name
 * @param {number} port
 * @param {{ embedded?: boolean, projectName?: string, projectPath?: string }} [options]
 * @returns {{ cleanup: () => void, url: string | null, directUrl: string }}
 */
export function registerService(name, port, options = {}) {
  let directUrl = `http://localhost:${port}/`;
  if (localGatewayDisabled()) return {
    cleanup: () => {},
    url: null,
    directUrl,
  };

  let host = `${name}.local`;
  let routePath = options.projectName ? `/${options.projectName}` : null;
  let key = JSON.stringify([
    host,
    routePath,
  ]);
  let services = p();
  let route = options.projectName
    ? {
      port,
      pid: process.pid,
      projectPath: options.projectPath,
      projectName: options.projectName,
    }
    : {
      port,
      pid: process.pid,
      name,
    };
  if (routePath) {
    services[host] ||= {
      name,
      routes: {},
    };
    services[host].routes ||= {};
    services[host].routes[routePath] = route;
  } else {
    services[host] = {
      ...services[host],
      ...route,
    };
  }
  l(services);
  f();
  let gatewayPort = getGatewayPort();
  let shared = adverts.get(host);
  if (!shared) {
    shared = {
      advert: n(host, gatewayPort, gatewayDir),
      owners: new Map(),
    };
    adverts.set(host, shared);
  }
  let disposed = false;

  function cleanup() {
    if (disposed) return;
    disposed = true;
    process.off('exit', cleanup);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    cleanGatewayResource(() => releaseAdvert(host, key, cleanup), 'advertisement');
    if (registrations.get(key) !== cleanup) return;
    registrations.delete(key);
    cleanGatewayResource(() => removeRegisteredRoute(host, routePath, route), 'route');
  }

  function onSignal() {
    try {
      cleanup();
    } finally {
      process.exit();
    }
  }

  let previous = registrations.get(key);
  registrations.set(key, cleanup);
  shared.owners.set(key, cleanup);
  previous?.();
  if (!options.embedded) {
    process.on('exit', cleanup);
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }
  let authority = gatewayPort === 80 ? host : `${host}:${gatewayPort}`;
  let url = `http://${authority}${routePath || ''}/`;
  return {
    cleanup,
    url,
    directUrl,
  };
}
function resolveNestedRoute(routes, prefix, pathname, restartMissing) {
  let route = routes[prefix];
  try {
    process.kill(route.pid, 0);
  } catch {
    if (restartMissing && route.projectPath) {
      _autoRestart(route.projectPath);
      return {
        port: route.port,
        rewritePath: '/restarting',
        restarting: true,
        prefix,
      };
    }
    return null;
  }
  return {
    port: route.port,
    rewritePath: pathname || '/',
    prefix,
  };
}

function resolvePathRoute(host, pathname, services) {
  let entry = services[host];
  if (!entry) return null;

  let routes = entry.routes;
  let prefixes = Object.keys(routes || {}).sort((a, b) => b.length - a.length);
  for (let prefix of prefixes) {
    if (pathname !== prefix && !pathname.startsWith(prefix + '/')) continue;
    let match = resolveNestedRoute(routes, prefix, pathname.slice(prefix.length), true);
    if (match) return match;
  }

  if (entry.port) return {
    port: entry.port,
    rewritePath: pathname || '/',
  };

  if (prefixes.includes('/agent-portal')) {
    prefixes = [
      '/agent-portal',
      ...prefixes.filter((prefix) => prefix !== '/agent-portal'),
    ];
  }
  for (let prefix of prefixes) {
    let match = resolveNestedRoute(routes, prefix, pathname, false);
    if (match) return match;
  }
  return null;
}
function u(host, requestUrl, services) {
  let queryStart = requestUrl.indexOf('?');
  let pathname = queryStart < 0 ? requestUrl : requestUrl.slice(0, queryStart);
  let query = queryStart < 0 ? '' : requestUrl.slice(queryStart);
  let route = resolvePathRoute(host, pathname, services);
  if (!route) return null;
  return {
    ...route,
    rewritePath: route.rewritePath + query,
  };
}

export function resolveGatewayRoute(host, requestUrl, services) {
  return u(host, requestUrl, services);
}
const _restarts=new Map();function _autoRestart(projectPath){const now=Date.now();if(_restarts.has(projectPath)&&now-_restarts.get(projectPath)<15e3)return;_restarts.set(projectPath,now);console.error(`[gateway] Auto-restarting backend for ${projectPath}`);import("node:child_process").then(({spawn:s})=>{const b=o.join(o.dirname(new URL(import.meta.url).pathname),"backend.js");s(process.execPath,[b,projectPath],{detached:true,stdio:"ignore",env:{...process.env,PORTAL_BACKEND:"1"}}).unref()}).catch(e=>console.error(`[gateway] Auto-restart failed: ${e.message}`))}
function h(){try{const t=r.readFileSync(i,"utf8");return t.trim().startsWith("{")?JSON.parse(t):{pid:parseInt(t,10),port:80}}catch{return null}}
export function getGatewayPort(){const t=h();return t?.port||80}
const RESTART_HTML='<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>Restarting...</title><style>body{background:#1a1a2e;color:#e0e0e0;font-family:system-ui;display:flex;justify-content:center;align-items:center;height:100vh;margin:0}.box{text-align:center}.spinner{width:40px;height:40px;border:3px solid #333;border-top:3px solid #7c3aed;border-radius:50%;animation:spin 1s linear infinite;margin:0 auto 16px}@keyframes spin{to{transform:rotate(360deg)}}</style></head><body><div class="box"><div class="spinner"></div><h2>⬡ Backend restarting...</h2><p>Auto-refreshing in 3 seconds</p></div></body></html>';
// PORTAL_LOCAL_GATEWAY=off (tests, smoke runs, a host-run installation with its own state): no listener on the
// gateway port and no portal.local announcement from this process.
export function localGatewayDisabled(){return process.env.PORTAL_LOCAL_GATEWAY==='off';}
// Self-heal entrypoint: keep portal.local independent of any single backend's lifetime. `f()` is a
// no-op when a live gateway already owns the listener and re-hosts it in THIS process otherwise; the
// reconcile keeps route ports fresh across backend restarts. Backends call this on a heartbeat, so if
// the backend that happened to host the gateway dies, the next surviving backend re-hosts it.
export function ensureGatewayAlive(){if(localGatewayDisabled())return;try{reconcileBackendRoutes();f();}catch{/* best effort */}}
// The backends treat a forwarded request as local, because it reaches them from 127.0.0.1. macOS lets a normal user bind
// port 80 only on the wildcard address, so the listener stays there and every connection from another machine is closed
// before a request or an upgrade is read, a route is looked up or a backend is started.
function refuseOtherMachines(socket) {
  if (!isLoopbackAddress(socket.remoteAddress)) socket.destroy();
}
/**
 * The gateway's server, not listening yet.
 * @returns {import('node:http').Server}
 */
export function createGatewayServer(){const o=t.createServer((e,r)=>{const o=(e.headers.host||"").split(":")[0];let n=p(),s=u(o,e.url,n);if(!s&&(d(),n=p(),s=u(o,e.url,n),!s))return r.writeHead(404,{"Content-Type":"text/plain"}),void r.end(`Unknown host: ${o}\nRegistered: ${Object.keys(n).join(", ")}`);if(s.restarting){r.writeHead(200,{"Content-Type":"text/html"});return void r.end(RESTART_HTML)}const c=t.request({hostname:"127.0.0.1",port:s.port,path:s.rewritePath,method:e.method,headers:{...e.headers,host:`localhost:${s.port}`}},t=>{if((t.headers["content-type"]||"").includes("text/html")&&s.prefix){const e=[];t.on("data",t=>e.push(t)),t.on("end",()=>{let o=Buffer.concat(e).toString("utf8");const n=`<base href="${s.prefix}/">`;o=o.includes("<head>")?o.replace("<head>",`<head>\n  ${n}`):n+"\n"+o;const c=Buffer.from(o,"utf8"),i={...t.headers};i["content-length"]=c.length,delete i["transfer-encoding"];try{r.writeHead(t.statusCode,i),r.end(c)}catch{}})}else{try{r.writeHead(t.statusCode,t.headers)}catch{}t.pipe(r).on("error",()=>{})}});c.on("error",()=>{try{r.writeHead(502,{"Content-Type":"text/plain"}),r.end(`Backend unavailable on port ${s.port}`)}catch{}}),e.pipe(c).on("error",()=>{})});o.on("connection",refuseOtherMachines);o.on("upgrade",(t,r,o)=>{const n=(t.headers.host||"").split(":")[0],s=p(),c=u(n,t.url,s);if(!c||c.isDashboard)return void r.destroy();const i=e.createConnection({host:"127.0.0.1",port:c.port},()=>{const e=c.rewritePath,n=`${t.method} ${e} HTTP/1.1\r\n`+Object.entries(t.headers).map(([t,e])=>`${t}: ${e}`).join("\r\n")+"\r\n\r\n";i.write(n),o.length&&i.write(o);let s=Buffer.alloc(0);i.on("data",function t(e){s=Buffer.concat([s,e]),-1!==s.indexOf("\r\n\r\n")&&(r.write(s),i.removeListener("data",t),r.pipe(i).on("error",()=>{}),i.pipe(r).on("error",()=>{}))})});i.on("error",()=>{try{r.destroy()}catch{}}),r.on("error",()=>{try{i.destroy()}catch{}})});return o}
function f(){if(!function(){const t=h();if(!t)return!1;try{return process.kill(t.pid,0),!0}catch{return!1}}())try{process.on("uncaughtException",t=>{});process.on("unhandledRejection",t=>{});const o=createGatewayServer();function n(t){o.listen(t,()=>{const t=o.address().port;r.mkdirSync(s,{recursive:!0}),r.writeFileSync(i,JSON.stringify({pid:process.pid,port:t})),d()})}o.on("error",t=>{"EACCES"===t.code&&!1===o.listening?n(8080):"EADDRINUSE"===t.code&&o.listening}),n(80)}catch{}}
