#!/usr/bin/env node
/**
 * Dynamic VM Start Intercept Patch
 *
 * Discovers the VM start function by its semantic signature (the
 * "[VM:start] Beginning startup" log string and its enclosing async function
 * declaration), then injects a Linux bubblewrap session block before the
 * original function body.
 *
 * Version-resilient — discovers identifiers at build time, not hardcoded.
 */
const fs = require('fs');
const path = require('path');

const EXTRACTED_DIR = process.argv[2] || '/tmp/app-extracted';
const BUILD_DIR = path.join(EXTRACTED_DIR, '.vite/build');

// The main process is code-split, and which chunk owns the [VM:start] function moves
// between releases (1.22209.3: one big index.chunk-<hash>.js; 1.28929.0: ~350 chunks,
// with [VM:start] in index.chunk-YyyEUQig.js). Find the owner by content instead of
// being told which file to patch. argv[3] still overrides for manual runs.
function findVmStartFile() {
  if (process.argv[3]) return process.argv[3];
  const hits = fs
    .readdirSync(BUILD_DIR)
    .filter((f) => f.endsWith('.js'))
    .map((f) => path.join(BUILD_DIR, f))
    .filter((p) => fs.readFileSync(p, 'utf8').includes('[VM:start]'));
  if (hits.length === 0) {
    console.error(`  ERROR: no file under ${BUILD_DIR} contains the [VM:start] log string`);
    process.exit(1);
  }
  if (hits.length > 1) {
    console.error(`  ERROR: [VM:start] found in ${hits.length} files: ${hits.join(', ')}`);
    process.exit(1);
  }
  return hits[0];
}

console.log('=== Dynamic Patch: VM Start Intercept ===\n');

const INDEX_JS_PATH = findVmStartFile();
console.log(`  Main-process chunk: ${path.basename(INDEX_JS_PATH)}`);

let content = fs.readFileSync(INDEX_JS_PATH, 'utf8');

// Discover the VM start function: the async function whose body emits the
// "[VM:start] Beginning startup" log. Anchoring on the FIRST bare "[VM:start]"
// broke in 1.44121.0 — the proxy/PAC egress-pinning helper now logs
// "[VM:start] guest egress pinned to ..." and sits earlier in the chunk — so
// anchor on the startup banner, which only the real start worker emits.
// The arity also drifts between releases (4 params through 1.30096.1, 3 in
// 1.44121.0 after the abort controller moved into the wrapper), so accept any
// non-empty parameter list and rely on the proximity sanity check below.
// Since 18.35363.0 the last parameter carries a default (`e_c(e,t,r,i,o=!1)`), so
// each parameter may have a simple `=<default>` with no commas or parens in it.
const vmStartIdx = content.indexOf('[VM:start] Beginning startup');
if (vmStartIdx === -1) {
  console.error('  ERROR: Could not find "[VM:start] Beginning startup" log string');
  process.exit(1);
}

// The minifier's identifier alphabet includes `$`, so identifier classes must be
// [\w$], not \w.
const declRe = /async function ([\w$]+)\(([\w$]+(?:=[^,(){}]+)?(?:,[\w$]+(?:=[^,(){}]+)?)*)\)\{/g;
let m, decl = null;
while ((m = declRe.exec(content)) !== null) {
  if (m.index >= vmStartIdx) break;
  decl = m;
}

if (!decl) {
  console.error('  ERROR: Could not find an async function before the startup banner');
  process.exit(1);
}

// Sanity check: the discovered declaration should be the immediate encloser —
// no other function may open between it and the [VM:start] log.
const bodyHead = content.slice(decl.index + decl[0].length, vmStartIdx);
if (bodyHead.includes('async function ') || (vmStartIdx - decl.index) > 4000) {
  console.error('  ERROR: Nearest async decl is not the [VM:start] startup encloser');
  console.error(`         (name=${decl[1]}, distance=${vmStartIdx - decl.index})`);
  process.exit(1);
}

const funcName = decl[1];
const params = decl[2].split(',');
const declStr = decl[0]; // e.g. async function xjn(e,t,r){

console.log(`  Found VM start function: ${funcName}(${params.join(',')})`);

// Discover the status dispatch: the running-status notifier that tells the
// renderer the VM is Ready. Best-effort; falls back to a log.
//
// Primary anchor is the notifier's own definition, keyed on the eIPC method name
// `dispatchRunningStatusChanged` (a property name, so the minifier keeps it):
//   function zJ(e){(e===yv.Booting||e===yv.Ready)&&(LJ=null),...
//     ?.dispatchRunningStatusChanged(e)}
// This yields `zJ(yv.Ready)`. Do not confuse it with the download-status
// notifier (`kzr(vv.Ready)` -> dispatchDownloadStatusChange), a lookalike.
// Since 18.35363.0 it takes a trailing options object, `F6(e,{toPage:t=!0}={})`;
// a one-argument call keeps toPage=true, so extra parameters are allowed and
// ignored.
//
// Legacy anchor: `X(Y.Ready)` immediately before the `lam_vm_startup_completed`
// analytics event. As of 2.26454.0 that slot holds unrelated zero-arg calls
// (`SBr(),Nzr(),Gk(...)`: an e2e smoke hook and a network-timer clear), so a
// bare "any call before the event" fallback is NOT used: it silently picked
// `Nzr()` and made this dispatch a no-op.
let statusDispatch = 'console.log("[Cowork Linux] Ready")';
const notifierMatch = content.match(
  /function ([\w$]+)\(([\w$]+)(?:,[^()]*)?\)\{[^{}]*?\2===([\w$]+)\.Ready[^{}]*?\.dispatchRunningStatusChanged\(\2\)\}/
);
const readyArgMatch = content.match(
  /([\w$]+)\(([\w$]+)\.Ready\),[\w$.]+\(["`]lam_vm_startup_completed["`]/
);
if (notifierMatch) {
  statusDispatch = `${notifierMatch[1]}(${notifierMatch[3]}.Ready)`;
  console.log(`  Found status dispatch: ${statusDispatch}`);
} else if (readyArgMatch) {
  statusDispatch = `${readyArgMatch[1]}(${readyArgMatch[2]}.Ready)`;
  console.log(`  Found status dispatch (legacy): ${statusDispatch}`);
} else {
  console.log('  WARNING: Could not find status dispatch, using console.log fallback');
}

// Build the injection block: the original function declaration, immediately
// followed by the Linux short-circuit. The original body is left in place after
// it (runs for non-Linux, or when a vmInstance already exists).
const injection = `${declStr}
  if(process.platform==="linux"&&global.__linuxCowork&&!global.__linuxCowork.vmInstance){
    console.log("[Cowork Linux] Creating bubblewrap session");
    const {manager}=global.__linuxCowork;
    try {
      const {randomUUID}=require('crypto');
      const nodePath=require('path');
      const nodeFs=require('fs');
      const sessionId=randomUUID();
      manager.createSession(sessionId);
      console.log("[Cowork Linux] Session created:",sessionId);
      // Process event sink (installed by the app via setEventCallbacks) and a
      // per-id process registry so writeStdin/kill/isProcessRunning work by id.
      let __cbs={};
      const __procs=new Map();
      const __emit=(name,...a)=>{try{if(typeof __cbs[name]==="function")__cbs[name](...a)}catch(e){}};
      // The app spawns the agent as the bare command "claude"; resolve it to the
      // downloaded CCD binary under userData (prefer a .verified version).
      const __resolveCommand=(cmd)=>{
        if(cmd!=="claude")return cmd;
        try{
          // require("electron") rather than a minified module-scope alias: the injected
          // code now lands in whichever code-split chunk owns [VM:start], where the old
          // hardcoded alias (oA) does not exist. electron is always resolvable in main.
          const base=nodePath.join(require("electron").app.getPath("userData"),"claude-code");
          const vers=nodeFs.readdirSync(base).filter(d=>{try{return nodeFs.existsSync(nodePath.join(base,d,"claude"))}catch(e){return false}}).sort();
          const pick=vers.slice().reverse().find(d=>nodeFs.existsSync(nodePath.join(base,d,".verified")))||vers[vers.length-1];
          if(pick)return nodePath.join(base,pick,"claude");
        }catch(e){console.error("[Cowork Linux] claude binary resolve failed:",e.message)}
        return cmd;
      };
      const vmInstance={
        sessionId,
        isConnected:()=>true,
        isGuestConnected:()=>Promise.resolve(true),
        isProcessRunning:(id)=>{
          if(id==="__heartbeat_ping__")return Promise.resolve({running:true});
          const r=__procs.get(id);
          return Promise.resolve({running:!!(r&&r.running),exitCode:r?r.exitCode:void 0});
        },
        startVM:async()=>{},
        stopVM:async()=>{},
        installSdk:async()=>{},
        setEventCallbacks:(onStdout,onStderr,onExit,onError,onNetworkStatus,onApiReachability,onStartupStep)=>{
          __cbs={onStdout,onStderr,onExit,onError,onNetworkStatus,onApiReachability,onStartupStep};
        },
        // Full VM-client spawn signature:
        // id,name,command,args,cwd,env,additionalMounts,isResume,allowedDomains,oneShot,mountSkeletonHome,oauthToken
        spawn:(id,name,command,args,cwd,env,additionalMounts,isResume,allowedDomains,oneShot,mountSkeletonHome,oauthToken)=>{
          const resolved=__resolveCommand(command||"claude");
          // Pass only upstream's env additions (what the VM guest would receive),
          // never the host Electron env: spawnSandboxed builds the guest-like base
          // (PATH, HOME=/sessions/<name>, USER, LANG) from an allowlist.
          const procEnv=Object.assign({},env||{});
          if(oauthToken)procEnv.CLAUDE_CODE_OAUTH_TOKEN=oauthToken;
          // Secret-safe spawn log: env KEYS and mount points only, never values/tokens.
          console.log("[Cowork Linux] spawn "+JSON.stringify({id:id,name:name,command:command,resolved:resolved,args:args||[],cwd:cwd||null,oneShot:!!oneShot,hasOauthToken:!!oauthToken,envKeys:Object.keys(env||{}),mounts:additionalMounts?Object.keys(additionalMounts):[]}));
          const procInfo=manager.spawnSandboxed(sessionId,resolved,args||[],{cwd:cwd||void 0,env:procEnv,additionalMounts:additionalMounts||void 0,vmProcessName:name||void 0,stdio:["pipe","pipe","pipe"]});
          const child=procInfo.child;
          const rec={id,proc:procInfo,running:true,exitCode:void 0};
          __procs.set(id,rec);
          if(child.stdout)child.stdout.on("data",d=>__emit("onStdout",id,d.toString()));
          if(child.stderr)child.stderr.on("data",d=>__emit("onStderr",id,d.toString()));
          child.on("exit",(code,signal)=>{rec.running=false;rec.exitCode=code;console.log("[Cowork Linux] proc "+id+" exited code="+code+" signal="+(signal||"none"));__emit("onExit",id,code,signal||null,0)});
          child.on("error",err=>__emit("onError",id,String(err&&err.message||err),false));
          return Promise.resolve({id,processId:procInfo.id});
        },
        writeStdin:(id,data)=>{const r=__procs.get(id);if(r&&r.proc.child&&r.proc.child.stdin)try{r.proc.child.stdin.write(data)}catch(e){}return Promise.resolve()},
        kill:(id,signal)=>{const r=__procs.get(id);if(r&&r.proc.child&&!r.proc.child.killed)try{r.proc.child.kill(signal||"SIGTERM")}catch(e){}return Promise.resolve()},
        executeCommand:(cmd)=>manager.spawnSandboxed(sessionId,__resolveCommand(cmd.command),cmd.args||[]),
        addMount:(hostPath)=>manager.addMount(sessionId,hostPath),
        dispose:()=>{manager.destroySession(sessionId);delete global.__linuxCowork.vmInstance},
        addApprovedOauthToken:()=>Promise.resolve(),
        exec:(command)=>manager.spawnSandboxed(sessionId,'/bin/sh',['-c',command]),
        mkdir:()=>Promise.resolve(),
        readFile:(p,enc)=>Promise.resolve(require('fs').readFileSync(p,enc||'utf8')),
        writeFile:(p,data,enc)=>{require('fs').writeFileSync(p,data,enc||'utf8');return Promise.resolve()},
        rm:()=>Promise.resolve(),
        configure:async()=>{},
        createVM:async()=>{},
        getVmProcessId:()=>'cowork-linux-'+sessionId.slice(0,8),
        connect:async()=>{},
        disconnect:async()=>{manager.destroySession(sessionId)},
      };
      global.__linuxCowork.vmInstance=vmInstance;
      try{${statusDispatch}}catch(e){console.log("[Cowork Linux] Status dispatch note:",e.message)}
      console.log("[Cowork Linux] VM instance ready");
      return vmInstance;
    }catch(e){console.error("[Cowork Linux] Session creation failed:",e)}
  }
  `;

// Inject right after the function's opening brace. The declaration is unique, so
// String.replace (first occurrence) is safe and leaves the original body intact.
if (!content.includes(declStr)) {
  console.error('  ERROR: Could not locate original function for replacement');
  process.exit(1);
}

content = content.replace(declStr, injection);
fs.writeFileSync(INDEX_JS_PATH, content);

// Verify
const patched = fs.readFileSync(INDEX_JS_PATH, 'utf8');
if (!patched.includes('global.__linuxCowork.vmInstance=vmInstance')) {
  console.error('  ERROR: Verification failed — injection not found in output');
  process.exit(1);
}

console.log('  VM start intercept applied successfully\n');
