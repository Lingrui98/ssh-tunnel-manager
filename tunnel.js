#!/usr/bin/env node
/**
 * ssh-tunnel-manager -- Cross-platform SSH local port forwarding manager
 * with auto-reconnect, port conflict attribution, and a web control dashboard.
 *
 * Works on Windows, macOS, and Linux with zero third-party dependencies.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn, execFile } = require('child_process');

const SCRIPT_DIR = __dirname;
const STATE_DIR = path.join(SCRIPT_DIR, 'state');
const LOG_DIR = path.join(SCRIPT_DIR, 'logs');
const STATE_FILE = path.join(STATE_DIR, 'tunnel-state.json');
const LOG_FILE = path.join(LOG_DIR, 'tunnel.log');
const ERROR_FILE = path.join(LOG_DIR, 'last-error.txt');
const CONFIG_FILE = path.join(SCRIPT_DIR, 'config.json');
const DASHBOARD_FILE = path.join(SCRIPT_DIR, 'dashboard.html');
const VERSION = '2.0.0';
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const DETACHED = process.env.SSH_TUNNEL_DETACHED === '1';

const DEFAULTS = {
  host: '',
  bind: '127.0.0.1',
  ports: [],
  sshExe: 'ssh',
  controlPort: 47654,
  healthIntervalMs: 10000,
  probeIntervalMs: 30000,
  probeTimeoutMs: 4000,
  probeMode: 'http',
  maxConsecutiveProbeFailures: 3,
  partialRetryMs: 120000,
  freePortRetryMs: 5000,
  startupTimeoutMs: 45000,
  backoffMs: [2000, 5000, 10000, 20000, 30000, 60000],
  logMaxBytes: 5 * 1024 * 1024,
  sshOptions: {
    BatchMode: 'yes',
    ConnectTimeout: 20,
    ExitOnForwardFailure: 'no',
    ServerAliveInterval: 15,
    ServerAliveCountMax: 3,
    TCPKeepAlive: 'yes',
    LogLevel: 'ERROR',
  },
};

let CFG = null;
let state = null;
let sshChild = null;
let sshStderr = [];
let controlServer = null;
let stopping = false;
let expectedExit = false;
let restartTimer = null;
let restartInProgress = false;
let healthTimer = null;
let probeTimer = null;
let heartbeatTimer = null;
let consecutiveRestartFailures = 0;
let configuredForwards = [];
let activeForwards = [];
let sshGeneration = 0;
let pendingTransition = null;
let applyingConfig = false;
let exitCodeForProcess = 0;

// ---------------------------------------------------------------- 基础工具

function isoNow() { return new Date().toISOString(); }

function tsLocal(d) {
  const t = d ? new Date(d) : new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ` +
         `${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function formatDuration(ms) {
  if (!isFinite(ms) || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d) return `${d}天${h}小时${m}分`;
  if (h) return `${h}小时${m}分`;
  if (m) return `${m}分${sec}秒`;
  return `${sec}秒`;
}

function ensureDirs() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, file);
}

function log(level, msg, silent) {
  const line = `[${tsLocal()}] [${level.toUpperCase()}] ${msg}`;
  if (!silent && !DETACHED) {
    if (level === 'error') console.error(line);
    else console.log(line);
  }
  try {
    ensureDirs();
    rotateLogIfNeeded();
    ensureLogHeader();
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch (_) { /* ignore log failures */ }
}

/** Write UTF-8 BOM only on Windows so Notepad / Get-Content display UTF-8 cleanly */
function ensureLogHeader() {
  if (!IS_WIN) return;
  try {
    if (!fs.existsSync(LOG_FILE) || fs.statSync(LOG_FILE).size === 0) {
      fs.writeFileSync(LOG_FILE, '\ufeff', 'utf8');
    }
  } catch (_) { /* noop */ }
}

function rotateLogIfNeeded() {
  try {
    const maxBytes = (CFG && CFG.logMaxBytes) || DEFAULTS.logMaxBytes;
    const st = fs.statSync(LOG_FILE);
    if (st.size > maxBytes) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch (_) { /* noop */ }
}

function execFileP(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ err, stdout: stdout || '', stderr: stderr || '' }));
  });
}

// ---------------------------------------------------------------- 配置校验与持久化

function makeHttpError(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

function parsePortNumber(val, fieldName) {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!/^\d+$/.test(trimmed)) throw makeHttpError(400, `${fieldName}无效`);
    val = Number(trimmed);
  }
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1 || val > 65535) {
    throw makeHttpError(400, `${fieldName}必须是 1–65535 之间的整数`);
  }
  return val;
}

function validateHost(val) {
  if (typeof val !== 'string') throw makeHttpError(400, '目标 SSH 主机必须是字符串');
  const host = val.trim();
  if (!host) throw makeHttpError(400, '目标 SSH 主机不能为空');
  if (host.length > 253 || host.startsWith('-') || !/^[a-zA-Z0-9._:@-]+$/.test(host)) {
    throw makeHttpError(400, '目标 SSH 主机格式无效（不能以 - 开头，仅允许主机名、IP、user@host）');
  }
  return host;
}

function validateBind(val) {
  if (typeof val !== 'string') throw makeHttpError(400, '本地绑定地址必须是字符串');
  const bind = val.trim();
  if (!bind) throw makeHttpError(400, '本地绑定地址不能为空');
  if (bind.length > 128 || bind.startsWith('-') || !/^[a-zA-Z0-9._:[\]-]+$/.test(bind)) {
    throw makeHttpError(400, '本地绑定地址格式无效');
  }
  return bind;
}

function isConfiguredHost(cfg) {
  return Boolean(cfg && typeof cfg.host === 'string' && cfg.host.trim().length > 0);
}

/** 校验并标准化单条端口转发规则 */
function validateForwardInput(input, cfg) {
  const defaultMode = (cfg && cfg.probeMode) || 'http';
  const controlPort = cfg && cfg.controlPort;
  let obj;
  if (typeof input === 'number') {
    obj = { local: input, remote: input };
  } else if (typeof input === 'string') {
    const m = /^(\d+)(?::(\d+))?$/.exec(input.trim());
    if (!m) throw makeHttpError(400, `端口写法无法识别: "${input}"（应形如 8080 或 本地:远端）`);
    obj = { local: parseInt(m[1], 10), remote: parseInt(m[2] || m[1], 10) };
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    obj = input;
  } else {
    throw makeHttpError(400, '端口规则格式无效');
  }

  const local = parsePortNumber(obj.local, '本地端口');
  if (controlPort && local === controlPort) {
    throw makeHttpError(400, `本地端口不能与控制端口 ${controlPort} 相同`);
  }

  const rawRemote = obj.remote;
  const remote = (rawRemote === undefined || rawRemote === null || (typeof rawRemote === 'string' && rawRemote.trim() === ''))
    ? local
    : parsePortNumber(rawRemote, '远端端口');

  let host = '127.0.0.1';
  if (obj.host !== undefined && obj.host !== null && String(obj.host).trim() !== '') {
    host = String(obj.host).trim();
    if (host.length > 128 || host.startsWith('-') || !/^[a-zA-Z0-9._:-]+$/.test(host)) {
      throw makeHttpError(400, '远端地址格式无效（仅支持 IP 或主机名）');
    }
  }

  let probeMode = defaultMode;
  if (obj.probeMode !== undefined && obj.probeMode !== null && String(obj.probeMode).trim() !== '') {
    probeMode = String(obj.probeMode).trim().toLowerCase();
    if (probeMode !== 'http' && probeMode !== 'tcp') {
      throw makeHttpError(400, '探测方式仅支持 http 或 tcp');
    }
  }

  let label = '';
  if (obj.label !== undefined && obj.label !== null) {
    label = String(obj.label).trim();
    if (label.length > 40) {
      throw makeHttpError(400, '备注长度不能超过 40 个字符');
    }
  }

  const enabled = obj.enabled === false ? false : true;
  return { local, remote, host, probeMode, label, enabled };
}

function parseSshConfigHosts(content) {
  if (!content || typeof content !== 'string') return [];
  const hosts = [];
  const seen = new Set();
  for (const rawLine of content.split(/\r?\n/)) {
    const clean = rawLine.replace(/#.*$/, '').trim();
    if (!clean) continue;
    const m = /^Host(?:\s+|=)(.+)$/i.exec(clean);
    if (!m) continue;
    for (const token of m[1].trim().split(/\s+/)) {
      if (!token || token.startsWith('!') || token.includes('*') || token.includes('?')) continue;
      if (!seen.has(token)) {
        seen.add(token);
        hosts.push(token);
      }
    }
  }
  return hosts;
}

function readLocalSshHosts() {
  try {
    const sshCfg = path.join(os.homedir(), '.ssh', 'config');
    if (!fs.existsSync(sshCfg)) return [];
    return parseSshConfigHosts(fs.readFileSync(sshCfg, 'utf8'));
  } catch (_) {
    return [];
  }
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--remote') opts.remote = true;
    else if (a === '--tcp') opts.probeMode = 'tcp';
    else if (a === '--http') opts.probeMode = 'http';
    else if (a === '-n' || a === '--lines') opts.lines = parseInt(argv[++i], 10);
    else if (a === '--host') opts.host = argv[++i];
    else if (a === '--bind') opts.bind = argv[++i];
    else if (a === '--ports') opts.ports = argv[++i];
    else if (a === '--control-port') opts.controlPort = parseInt(argv[++i], 10);
    else if (a === '--interval') opts.healthIntervalMs = parseInt(argv[++i], 10);
    else if (a === '--probe-interval') opts.probeIntervalMs = parseInt(argv[++i], 10);
    else if (a === '--label') opts.label = argv[++i];
    else if (a === '--remote-host') opts.remoteHost = argv[++i];
    else if (a === '--config') opts.config = argv[++i];
    else if (a === '--help' || a === '-h') opts.help = true;
    else opts._.push(a);
  }
  return opts;
}

function loadConfig(opts = {}) {
  const cfg = JSON.parse(JSON.stringify(DEFAULTS));
  const cfgFile = opts.config ? path.resolve(opts.config) : CONFIG_FILE;
  if (fs.existsSync(cfgFile)) {
    try {
      const user = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      Object.assign(cfg, user);
      if (user.sshOptions) cfg.sshOptions = Object.assign({}, DEFAULTS.sshOptions, user.sshOptions);
    } catch (e) {
      console.error(`配置文件解析失败（将使用默认配置）: ${cfgFile}\n  ${e.message}`);
    }
  }
  if (opts.host !== undefined) cfg.host = opts.host;
  if (opts.bind !== undefined) cfg.bind = opts.bind;
  if (opts.controlPort) cfg.controlPort = opts.controlPort;
  if (opts.healthIntervalMs) cfg.healthIntervalMs = opts.healthIntervalMs;
  if (opts.probeIntervalMs) cfg.probeIntervalMs = opts.probeIntervalMs;
  if (opts.ports !== undefined) cfg.ports = opts.ports;
  cfg.file = cfgFile;
  return cfg;
}

function normalizeForwards(cfg) {
  const raw = cfg.ports;
  if (raw === undefined || raw === null || raw === '') return [];
  let list;
  if (typeof raw === 'string') {
    const items = raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (items.length === 0) return [];
    list = items.map((s) => validateForwardInput(s, cfg));
  } else if (Array.isArray(raw)) {
    list = raw.map((p) => validateForwardInput(p, cfg));
  } else {
    throw makeHttpError(400, 'ports 配置格式无效');
  }
  const seen = new Set();
  for (const f of list) {
    if (seen.has(f.local)) throw makeHttpError(409, `存在重复的本地端口: ${f.local}`);
    seen.add(f.local);
  }
  return list;
}

function serializeForwardsForConfig(forwards, cfg) {
  const defaultMode = (cfg && cfg.probeMode) || 'http';
  return forwards.map((f) => {
    if (
      f.local === f.remote &&
      f.host === '127.0.0.1' &&
      (f.probeMode || defaultMode) === defaultMode &&
      !f.label &&
      f.enabled !== false
    ) {
      return f.local;
    }
    const out = { local: f.local, remote: f.remote };
    if (f.host && f.host !== '127.0.0.1') out.host = f.host;
    if (f.probeMode && f.probeMode !== defaultMode) out.probeMode = f.probeMode;
    if (f.label) out.label = f.label;
    if (f.enabled === false) out.enabled = false;
    return out;
  });
}

function saveConfigFile() {
  let doc = null;
  if (fs.existsSync(CFG.file)) {
    try {
      doc = JSON.parse(fs.readFileSync(CFG.file, 'utf8'));
    } catch (_) { doc = null; }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    doc = JSON.parse(JSON.stringify(CFG));
    delete doc.file;
  }
  doc.host = CFG.host || '';
  doc.bind = CFG.bind || '127.0.0.1';
  doc.probeMode = CFG.probeMode || 'http';
  doc.ports = serializeForwardsForConfig(configuredForwards, CFG);
  fs.mkdirSync(path.dirname(CFG.file), { recursive: true });
  writeFileAtomic(CFG.file, JSON.stringify(doc, null, 2) + '\n');
  CFG.ports = doc.ports;
}

function saveConfigPorts() {
  saveConfigFile();
}

// ---------------------------------------------------------------- 状态管理

function makePortState(f) {
  return {
    local: f.local,
    remote: f.remote,
    remoteHost: f.host,
    probeMode: f.probeMode || (CFG && CFG.probeMode) || 'http',
    label: f.label || '',
    enabled: f.enabled !== false,
    listening: false,
    ownerPid: null,
    lastProbe: null,
    consecutiveFailures: 0,
    probeCount: 0,
    okCount: 0,
    conflict: null,
    bindError: null,
    missingSince: null,
    wasOccupied: false,
    foreignPid: null,
    ownerPidMismatch: false,
  };
}

function syncStateWithConfiguredForwards() {
  activeForwards = configuredForwards.filter((f) => f.enabled !== false);
  if (!state) return;
  state.forwards = configuredForwards.map((f) => ({
    local: f.local,
    remote: f.remote,
    host: f.host,
    probeMode: f.probeMode,
    label: f.label || '',
    enabled: f.enabled !== false,
  }));
  const keep = new Set(configuredForwards.map((f) => String(f.local)));
  for (const key of Object.keys(state.ports)) {
    if (!keep.has(key)) delete state.ports[key];
  }
  for (const f of configuredForwards) {
    const key = String(f.local);
    const prev = state.ports[key];
    if (!prev) {
      state.ports[key] = makePortState(f);
      continue;
    }
    const targetChanged =
      prev.remote !== f.remote ||
      prev.remoteHost !== f.host ||
      (prev.probeMode || CFG.probeMode) !== f.probeMode;
    prev.local = f.local;
    prev.remote = f.remote;
    prev.remoteHost = f.host;
    prev.probeMode = f.probeMode;
    prev.label = f.label || '';
    prev.enabled = f.enabled !== false;
    if (targetChanged) {
      prev.lastProbe = null;
      prev.consecutiveFailures = 0;
    }
    if (prev.enabled === false) {
      prev.listening = false;
      prev.ownerPid = null;
      prev.conflict = null;
      prev.bindError = null;
      prev.missingSince = null;
      prev.wasOccupied = false;
      prev.foreignPid = null;
      prev.ownerPidMismatch = false;
    }
  }
  saveState();
}

function initState() {
  activeForwards = configuredForwards.filter((f) => f.enabled !== false);
  const initialStatus = !isConfiguredHost(CFG)
    ? 'unconfigured'
    : (activeForwards.length === 0 ? 'idle' : 'starting');

  state = {
    schema: 1,
    version: VERSION,
    platform: process.platform,
    host: CFG.host || '',
    bind: CFG.bind,
    forwards: configuredForwards.map((f) => ({
      local: f.local,
      remote: f.remote,
      host: f.host,
      probeMode: f.probeMode,
      label: f.label || '',
      enabled: f.enabled !== false,
    })),
    supervisor: {
      pid: process.pid,
      startedAt: isoNow(),
      startedAtMs: Date.now(),
      heartbeatAt: isoNow(),
      controlPort: CFG.controlPort,
      configFile: CFG.file,
      node: process.version,
    },
    ssh: { pid: null, startedAt: null, startedAtMs: null, restartCount: 0, lastExit: null },
    tunnel: { status: initialStatus, since: isoNow(), sinceMs: Date.now(), lastError: null },
    ports: {},
    counters: { restarts: 0, probeRuns: 0, probeFailures: 0, transportFailures: 0 },
    events: [],
    sshStderr: [],
  };
  for (const f of configuredForwards) {
    state.ports[f.local] = makePortState(f);
  }
  saveState();
}

function saveState() {
  if (!state) return;
  try {
    state.supervisor.heartbeatAt = isoNow();
    ensureDirs();
    writeFileAtomic(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (_) { /* ignore */ }
}

function pushEvent(level, msg, opts = {}) {
  if (!state) return;
  state.events.push({ at: isoNow(), level, msg });
  if (state.events.length > 100) state.events = state.events.slice(-100);
  if (opts.log !== false) log(level === 'info' ? 'info' : level, msg, opts.silent);
  saveState();
}

function setTunnelStatus(status, lastError) {
  if (!state) return;
  if (state.tunnel.status !== status) {
    state.tunnel.status = status;
    state.tunnel.since = isoNow();
    state.tunnel.sinceMs = Date.now();
  }
  if (lastError !== undefined) state.tunnel.lastError = lastError;
  saveState();
}

function readStateFile() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (_) { return null; }
}

function isPidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// ---------------------------------------------------------------- 跨平台端口监听与进程归因

function addListener(map, port, pid) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  if (!map.has(port)) map.set(port, new Set());
  if (pid != null) map.get(port).add(pid);
}

function addOccupant(map, port, stateName, pid, procName) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  if (!map.has(port)) {
    map.set(port, { pids: new Set(), states: new Set(), alivePid: null, names: new Map() });
  }
  const rec = map.get(port);
  if (stateName) rec.states.add(stateName.toUpperCase());
  if (pid != null && Number.isInteger(pid) && pid > 0) {
    rec.pids.add(pid);
    rec.alivePid = pid;
    if (procName) rec.names.set(pid, procName);
  }
}

function parseColonPort(addr) {
  const m = /:(\d+)$/.exec(String(addr || '').trim());
  return m ? Number(m[1]) : null;
}

function parseMacNetstatPort(addr) {
  const m = /[.:](\d+)$/.exec(String(addr || '').trim());
  return m ? Number(m[1]) : null;
}

function parseWinNetstatListeners(stdout) {
  const map = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (m) addListener(map, Number(m[1]), Number(m[2]));
  }
  return map;
}

function parseLsofListeners(stdout) {
  const map = new Map();
  let currentPid = null;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);
    if (tag === 'p') {
      const pid = Number(val);
      currentPid = Number.isInteger(pid) && pid > 0 ? pid : null;
    } else if (tag === 'n') {
      const localAddr = val.split('->')[0];
      const port = parseColonPort(localAddr);
      if (port != null) addListener(map, port, currentPid);
    }
  }
  return map;
}

function parseMacNetstatListeners(stdout) {
  const map = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    if (!/^tcp/i.test(parts[0]) || parts[5].toUpperCase() !== 'LISTEN') continue;
    const port = parseMacNetstatPort(parts[3]);
    if (port == null) continue;
    let pid = null;
    if (parts.length >= 9 && /^\d+$/.test(parts[8])) {
      const n = Number(parts[8]);
      pid = n > 0 ? n : -1;
    }
    addListener(map, port, pid);
  }
  return map;
}

function parseLinuxSsListeners(stdout) {
  const map = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4 || parts[0].toUpperCase() !== 'LISTEN') continue;
    const port = parseColonPort(parts[3]);
    if (port == null) continue;
    let foundPid = false;
    const re = /pid=(\d+)/g;
    let m;
    while ((m = re.exec(trimmed)) !== null) {
      foundPid = true;
      addListener(map, port, Number(m[1]));
    }
    if (!foundPid) addListener(map, port, -1);
  }
  return map;
}

function parseLinuxNetstatListeners(stdout) {
  const map = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    if (!/^tcp/i.test(parts[0]) || parts[5].toUpperCase() !== 'LISTEN') continue;
    const port = parseColonPort(parts[3]);
    if (port == null) continue;
    if (parts[6]) {
      const pm = /^(\d+)\//.exec(parts[6]);
      addListener(map, port, pm ? Number(pm[1]) : -1);
    } else {
      addListener(map, port, null);
    }
  }
  return map;
}

function parseWinNetstatOccupants(stdout) {
  const map = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+(\S+)\s+(\d+)\s*$/i.exec(line);
    if (!m) continue;
    addOccupant(map, Number(m[1]), m[2], Number(m[3]), null);
  }
  return map;
}

function parseLsofOccupants(stdout) {
  const map = new Map();
  let curPid = null;
  let curCmd = null;
  let curPort = null;
  let curState = null;

  const flush = () => {
    if (curPort != null) {
      addOccupant(map, curPort, curState || 'ACTIVE', curPid, curCmd);
      curPort = null;
      curState = null;
    }
  };

  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);
    if (tag === 'p') {
      flush();
      const pid = Number(val);
      curPid = Number.isInteger(pid) && pid > 0 ? pid : null;
      curCmd = null;
    } else if (tag === 'c') {
      curCmd = val.trim() || null;
    } else if (tag === 'f') {
      flush();
    } else if (tag === 'n') {
      flush();
      const localAddr = val.split('->')[0];
      curPort = parseColonPort(localAddr);
    } else if (tag === 'T' && val.startsWith('ST=')) {
      curState = val.slice(3).trim().toUpperCase();
    }
  }
  flush();
  return map;
}

function parseLinuxSsOccupants(stdout) {
  const map = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^State\b/i.test(trimmed) || /^Netid\b/i.test(trimmed)) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4) continue;
    const st = parts[0].toUpperCase();
    const port = parseColonPort(parts[3]);
    if (port == null) continue;

    let anyUser = false;
    const userRe = /\("([^"]+)",pid=(\d+)/g;
    let m;
    while ((m = userRe.exec(trimmed)) !== null) {
      anyUser = true;
      addOccupant(map, port, st, Number(m[2]), m[1]);
    }
    if (!anyUser) {
      let anyPid = false;
      const pidRe = /pid=(\d+)/g;
      while ((m = pidRe.exec(trimmed)) !== null) {
        anyPid = true;
        addOccupant(map, port, st, Number(m[1]), null);
      }
      if (!anyPid) addOccupant(map, port, st, null, null);
    }
  }
  return map;
}

/** 返回 { map: Map<port, Set<pid>>, hasPidData: boolean }；无法获取时返回 null */
async function scanListeners() {
  let map = null;
  if (IS_WIN) {
    const out = await execFileP('netstat', ['-ano', '-p', 'tcp']);
    if (!out.err || out.stdout) map = parseWinNetstatListeners(out.stdout);
  } else if (IS_MAC) {
    let out = await execFileP('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pn']);
    if (!out.err || out.stdout) {
      map = parseLsofListeners(out.stdout);
    } else {
      out = await execFileP('netstat', ['-anv', '-p', 'tcp']);
      if (!out.err || out.stdout) map = parseMacNetstatListeners(out.stdout);
    }
  } else {
    let out = await execFileP('ss', ['-ltnp']);
    if (!out.err || out.stdout) {
      map = parseLinuxSsListeners(out.stdout);
    } else {
      out = await execFileP('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pn']);
      if (!out.err || out.stdout) {
        map = parseLsofListeners(out.stdout);
      } else {
        out = await execFileP('netstat', ['-ltnp']);
        if (out.err && !out.stdout) out = await execFileP('netstat', ['-ltn']);
        if (!out.err || out.stdout) map = parseLinuxNetstatListeners(out.stdout);
      }
    }
  }

  if (!map) return null;
  let hasPidData = IS_WIN;
  if (!hasPidData) {
    for (const owners of map.values()) {
      for (const pid of owners) {
        if (pid > 0) { hasPidData = true; break; }
      }
      if (hasPidData) break;
    }
  }
  return { map, hasPidData };
}

/** 扫描所有 TCP 状态（含 ESTABLISHED / TIME_WAIT 等），用于定位端口占用者 */
async function scanPortOccupants() {
  if (IS_WIN) {
    const out = await execFileP('netstat', ['-ano', '-p', 'tcp']);
    if (out.err && !out.stdout) return null;
    return parseWinNetstatOccupants(out.stdout);
  }
  if (IS_MAC) {
    const out = await execFileP('lsof', ['-nP', '-iTCP', '-F', 'pcTn']);
    if (out.err && !out.stdout) return null;
    return parseLsofOccupants(out.stdout);
  }
  let out = await execFileP('ss', ['-atnp']);
  if (!out.err || out.stdout) return parseLinuxSsOccupants(out.stdout);
  out = await execFileP('lsof', ['-nP', '-iTCP', '-F', 'pcTn']);
  if (out.err && !out.stdout) return null;
  return parseLsofOccupants(out.stdout);
}

const pidNameCache = new Map();

async function pidName(pid) {
  if (!pid || pid <= 0) return null;
  const cached = pidNameCache.get(pid);
  if (cached && Date.now() - cached.at < 60000) return cached.name;
  let name = null;
  try {
    if (IS_WIN) {
      const { stdout } = await execFileP('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
      const m = /^"([^"]+)"/.exec(stdout.trim());
      if (m) name = m[1];
    } else {
      const { stdout } = await execFileP('ps', ['-p', String(pid), '-o', 'comm=']);
      const t = stdout.trim();
      if (t) name = path.basename(t);
    }
  } catch (_) { /* ignore */ }
  pidNameCache.set(pid, { name, at: Date.now() });
  return name;
}

/** 诊断某个本地端口为何未能成功绑定 */
async function diagnosePort(port, occupants) {
  const occ = occupants && occupants.get(port);
  if (!occ) {
    return { kind: 'unknown', text: '无法绑定（可能被系统保留或被其它程序独占）' };
  }
  const states = Array.from(occ.states);
  const stateStr = states.join('/');
  if (occ.pids.size === 0) {
    if (states.includes('TIME_WAIT') || states.includes('TIME-WAIT')) {
      return { kind: 'timewait', text: '处于 TIME_WAIT，稍后自动重试' };
    }
    if (states.some((s) => s !== 'CLOSE_WAIT' && s !== 'CLOSED')) {
      return {
        kind: 'occupied',
        pid: null,
        name: '其他用户/系统进程',
        states: stateStr,
        text: `被其他用户或系统进程占用 [${stateStr}]`,
      };
    }
    return { kind: 'unknown', text: '无法绑定（可能被系统保留或被其它程序独占）' };
  }
  const pid = occ.alivePid;
  const name = (occ.names && occ.names.get(pid)) || (await pidName(pid)) || 'unknown';
  return {
    kind: 'occupied',
    pid,
    name,
    states: stateStr,
    text: `被 ${name}(pid ${pid}) 占用 [${stateStr}]`,
  };
}

/**
 * 判断某端口的监听者是不是我们自己的 ssh。
 * 结合控制端口自检（process.pid）防止跨权限工具缺少 PID 时产生误判。
 */
function listenerUsable(scanResult, port, myPidOverride) {
  const map = scanResult && scanResult.map ? scanResult.map : scanResult;
  if (!map) return { up: false, foreign: false, pid: null };
  const owners = map.get(port);
  if (!owners) return { up: false, foreign: false, pid: null };

  const ctrlOwners = CFG && CFG.controlPort ? map.get(CFG.controlPort) : null;
  const pidReliable = (scanResult && typeof scanResult.pidReliable === 'boolean')
    ? scanResult.pidReliable
    : (IS_WIN || !!(ctrlOwners && ctrlOwners.has(process.pid)));

  const myPid = myPidOverride !== undefined ? myPidOverride : (sshChild && sshChild.pid);
  if (myPid && owners.has(myPid)) return { up: true, foreign: false, pid: myPid };

  if (!pidReliable && (owners.size === 0 || owners.has(-1))) {
    return { up: true, foreign: false, pid: null };
  }

  let foreignPid = null;
  for (const id of owners) {
    if (id > 0) { foreignPid = id; break; }
  }
  return { up: false, foreign: true, pid: foreignPid };
}

/** 单端口探活：http 模式发 HEAD 请求，tcp 模式仅建连 */
function probePort(f) {
  return new Promise((resolve) => {
    const started = Date.now();
    const mode = f.probeMode || 'http';
    let settled = false;
    let connected = false;
    const sock = net.connect({ host: CFG.bind, port: f.local });
    sock.setNoDelay(true);

    const finish = (result, detail) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch (_) { /* noop */ }
      resolve({ result, detail, latencyMs: Date.now() - started, at: isoNow(), mode });
    };

    const timer = setTimeout(
      () => finish('timeout', `连接超时(${CFG.probeTimeoutMs}ms)`), CFG.probeTimeoutMs);

    sock.on('connect', () => {
      connected = true;
      if (mode === 'tcp') { clearTimeout(timer); finish('ok', 'TCP 建连成功'); return; }
      sock.write(`HEAD / HTTP/1.0\r\nHost: ${CFG.bind}\r\n` +
                 `User-Agent: ssh-tunnel-manager/${VERSION}\r\nConnection: close\r\n\r\n`);
    });
    sock.on('data', (d) => {
      const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(String(d));
      clearTimeout(timer);
      finish('ok', m ? `HTTP ${m[1]}` : 'HTTP 有响应');
    });
    sock.on('error', (e) => {
      clearTimeout(timer);
      if (e.code === 'ECONNRESET' && connected) {
        finish('reset', '连接被重置(远端服务未就绪或非HTTP?)');
        return;
      }
      finish(e.code === 'ECONNREFUSED' ? 'refused' : 'error', e.code || e.message);
    });
    sock.on('close', () => {
      clearTimeout(timer);
      if (settled) return;
      if (connected) finish('reset', '连接被重置(远端服务未就绪?)');
      else finish('refused', '本地端口无监听');
    });
  });
}

function isTransportFailure(res) { return res === 'timeout' || res === 'error'; }

/** 依据监听表刷新各端口状态，返回未监听的本地端口列表 */
function applyListeners(scanResult) {
  const missing = [];
  for (const f of activeForwards.slice()) {
    const p = state.ports[f.local];
    if (!p || p.enabled === false) continue;
    const res = listenerUsable(scanResult, f.local);
    p.listening = res.up;
    p.ownerPid = res.up ? (res.pid || null) : null;
    p.foreignPid = res.foreign ? res.pid : null;
    p.ownerPidMismatch = res.foreign;
    if (res.up) { p.missingSince = null; p.conflict = null; p.wasOccupied = false; }
    else {
      if (!p.missingSince) p.missingSince = Date.now();
      missing.push(f.local);
    }
  }
  return missing;
}

/** 刷新监听状态；系统工具不可用时退化为连接探测。端口缺失时补充占用归因 */
async function syncListening() {
  const forwards = activeForwards.slice();
  if (forwards.length === 0) return [];
  let missing;
  const scanResult = await scanListeners();
  if (scanResult) {
    missing = applyListeners(scanResult);
  } else {
    const results = await Promise.all(forwards.map(probePort));
    missing = [];
    forwards.forEach((f, i) => {
      const p = state.ports[f.local];
      if (!p || p.enabled === false) return;
      const up = results[i].result !== 'refused';
      p.listening = up;
      p.ownerPid = null;
      p.ownerPidMismatch = false;
      if (up) { p.missingSince = null; p.conflict = null; p.wasOccupied = false; }
      else {
        if (!p.missingSince) p.missingSince = Date.now();
        missing.push(f.local);
      }
    });
  }
  if (missing.length) {
    const occupants = await scanPortOccupants();
    for (const port of missing) {
      const p = state.ports[port];
      if (!p || p.enabled === false) continue;
      const diag = await diagnosePort(port, occupants);
      p.conflict = diag.kind === 'unknown' ? ppBindError(port) : diag;
    }
  }
  return missing;
}

/** 从 ssh stderr 里找出针对某端口的转发失败原因 */
function ppBindError(port) {
  const re = new RegExp(`port:?\\s*${port}\\b|cannot listen to port:?\\s*${port}\\b|bind \\[?[\\d.:]+\\]?:${port}\\b`, 'i');
  for (let i = sshStderr.length - 1; i >= 0; i--) {
    if (re.test(sshStderr[i])) return { kind: 'bindfailed', text: sshStderr[i].replace(/^channel_setup_fwd_listener_tcpip:\s*/, '') };
  }
  return null;
}

// ---------------------------------------------------------------- SSH 隧道

function buildSSHArgs(forwards = activeForwards) {
  const args = ['-N', '-T'];
  for (const [k, v] of Object.entries(CFG.sshOptions || {})) {
    if (v === null || v === undefined || v === '') continue;
    args.push('-o', `${k}=${v}`);
  }
  for (const f of forwards) {
    args.push('-L', `${CFG.bind}:${f.local}:${f.host}:${f.remote}`);
  }
  args.push(CFG.host);
  return args;
}

async function waitForPorts(timeoutMs, gen) {
  const deadline = Date.now() + timeoutMs;
  let lastSig = null;
  let stableSince = 0;
  while (Date.now() < deadline) {
    if (stopping || gen !== sshGeneration || !sshChild || sshChild.exitCode !== null) return false;
    const forwards = activeForwards.slice();
    if (forwards.length === 0) return true;
    const scanResult = await scanListeners();
    if (stopping || gen !== sshGeneration || !sshChild || sshChild.exitCode !== null) return false;
    if (scanResult) {
      const missing = forwards.filter((f) => !listenerUsable(scanResult, f.local).up).map((f) => f.local);
      if (missing.length === 0) return true;
      const sig = missing.join(',');
      if (sig === lastSig) {
        if (!stableSince) stableSince = Date.now();
        if (Date.now() - stableSince > 2500) return true;
      } else {
        lastSig = sig;
        stableSince = 0;
      }
    } else {
      const results = await Promise.all(forwards.map(probePort));
      if (results.every((r) => r.result !== 'refused')) return true;
    }
    await sleep(400);
  }
  return false;
}

function classifyMissing(missing) {
  const attributed = [];
  const unattributed = [];
  for (const port of missing) {
    const p = state.ports[port];
    if (!p || p.enabled === false) continue;
    const c = p.conflict || null;
    if (c && c.kind === 'occupied') {
      p.wasOccupied = true;
      attributed.push(port);
    } else {
      unattributed.push(port);
    }
  }
  return { attributed, unattributed };
}

function handlePartialPorts(missing, opts = {}) {
  const total = activeForwards.length;
  if (total === 0) return { hardFailure: false, detail: '', attributed: [], unattributed: [] };
  const { attributed, unattributed } = classifyMissing(missing);
  if (attributed.length + unattributed.length === 0) {
    return { hardFailure: false, detail: '', attributed: [], unattributed: [] };
  }
  const detail = [...attributed, ...unattributed].map((port) => {
    const c = (state.ports[port] && state.ports[port].conflict) || null;
    return `${port}${c && c.text ? '(' + c.text + ')' : ''}`;
  }).join('; ');

  if (unattributed.length === total) return { hardFailure: true, detail };

  const changed = state.tunnel.status !== 'degraded';
  setTunnelStatus('degraded', `部分端口不可用: ${detail}`);
  if (changed) pushEvent('warn', `部分端口不可用（其余端口继续工作）: ${detail}`);

  const lastTry = state.tunnel.lastPartialRetryAt || 0;
  const canRetry = !restartTimer && !restartInProgress;
  const released = unattributed.filter((port) => state.ports[port] && state.ports[port].wasOccupied === true);
  if (released.length && canRetry && Date.now() - lastTry > CFG.freePortRetryMs) {
    state.tunnel.lastPartialRetryAt = Date.now();
    for (const port of released) {
      if (state.ports[port]) state.ports[port].wasOccupied = false;
    }
    pushEvent('info', `端口占用已释放，立即重新绑定: ${released.join(',')}`);
    scheduleRestart(`占用释放重绑: ${released.join(',')}`, { manual: true, immediate: true });
  } else if (unattributed.length && canRetry && Date.now() - lastTry > CFG.partialRetryMs) {
    state.tunnel.lastPartialRetryAt = Date.now();
    pushEvent('info', `尝试重新绑定缺失端口: ${unattributed.join(',')}`);
    scheduleRestart(`缺失端口重试: ${unattributed.join(',')}`, { manual: true, immediate: true });
  } else if (!unattributed.length && changed && !opts.quiet) {
    pushEvent('info', `${attributed.join(',')} 仍被其它程序占用，保持其余端口不动（占用释放后自动接上）`);
  }
  return { hardFailure: false, detail, attributed, unattributed };
}

async function startSSH(gen) {
  if (gen == null) gen = ++sshGeneration;
  if (stopping || gen !== sshGeneration) return;

  if (!isConfiguredHost(CFG)) {
    consecutiveRestartFailures = 0;
    state.counters.transportFailures = 0;
    state.tunnel.lastPartialRetryAt = 0;
    setTunnelStatus('unconfigured', null);
    pushEvent('info', '尚未配置目标 SSH 主机，请在 Web 控制台或 config.json 中设置 host');
    return;
  }

  const forwards = activeForwards.slice();
  if (forwards.length === 0) {
    consecutiveRestartFailures = 0;
    state.counters.transportFailures = 0;
    state.tunnel.lastPartialRetryAt = 0;
    setTunnelStatus('idle', null);
    pushEvent('info', '当前没有启用的端口映射，隧道进入空闲状态');
    return;
  }

  expectedExit = false;
  const args = buildSSHArgs(forwards);
  setTunnelStatus('connecting');

  let child;
  try {
    child = spawn(CFG.sshExe, args, {
      detached: !IS_WIN,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: process.env,
    });
    sshChild = child;
  } catch (e) {
    pushEvent('error', `无法启动 SSH: ${e.message}`);
    scheduleRestart(`SSH 启动失败: ${e.message}`);
    return;
  }

  const pid = child.pid;
  state.ssh.pid = pid;
  state.ssh.startedAt = isoNow();
  state.ssh.startedAtMs = Date.now();
  sshStderr = [];
  state.sshStderr = [];
  log('info', `已启动隧道: ${CFG.sshExe} ${args.join(' ')}  (ssh pid ${pid})`);
  saveState();

  child.stderr.on('data', (buf) => {
    if (sshChild !== child) return;
    for (const line of String(buf).split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      sshStderr.push(t);
      if (sshStderr.length > 30) sshStderr.shift();
      state.sshStderr = sshStderr.slice();
    }
  });
  child.on('error', (e) => {
    if (sshChild !== child) return;
    sshStderr.push(`spawn error: ${e.message}`);
    state.sshStderr = sshStderr.slice();
    pushEvent('error', `SSH 进程错误: ${e.message}`);
  });
  child.on('exit', (code, signal) => onSSHExit(child, code, signal));

  const ready = await waitForPorts(CFG.startupTimeoutMs, gen);
  if (stopping || gen !== sshGeneration || sshChild !== child) return;
  if (ready && child.exitCode === null) {
    await syncListening();
    if (stopping || gen !== sshGeneration || sshChild !== child) return;
    if (!isConfiguredHost(CFG)) {
      await stopSSH('未配置目标主机');
      setTunnelStatus('unconfigured', null);
      return;
    }
    const currentForwards = activeForwards.slice();
    if (currentForwards.length === 0) {
      await stopSSH('无启用端口');
      setTunnelStatus('idle', null);
      return;
    }
    const missing = currentForwards.filter((f) => !state.ports[f.local] || !state.ports[f.local].listening).map((f) => f.local);
    if (missing.length === 0) {
      markHealthy('本地端口已就绪');
      scheduleQuickProbe(500);
    } else {
      const res = handlePartialPorts(missing, { quiet: true });
      if (res.hardFailure) {
        const detail = sshStderr.length ? sshStderr.slice(-3).join(' | ') : '无 SSH 错误输出';
        pushEvent('warn', `全部本地端口未就绪，重启隧道。${detail}`);
        await stopSSH('启动失败');
        scheduleRestart('启动失败');
      } else {
        scheduleQuickProbe(500);
      }
    }
  } else if (child.exitCode === null && gen === sshGeneration) {
    const detail = sshStderr.length ? sshStderr.slice(-3).join(' | ') : '无 SSH 错误输出';
    pushEvent('warn', `等待本地端口就绪超时(${CFG.startupTimeoutMs}ms)，将重启。${detail}`);
    await stopSSH('启动超时');
    scheduleRestart('启动超时');
  }
}

async function onSSHExit(child, code, signal) {
  if (child !== sshChild) return;
  const wasExpected = expectedExit;
  expectedExit = false;
  sshChild = null;
  if (state) {
    state.ssh.pid = null;
    state.ssh.lastExit = {
      at: isoNow(), code, signal, expected: wasExpected,
      restartCount: state.ssh.restartCount,
    };
  }
  if (stopping) return;
  if (wasExpected) { saveState(); return; }
  if (!isConfiguredHost(CFG)) {
    setTunnelStatus('unconfigured', null);
    return;
  }
  if (activeForwards.length === 0) {
    setTunnelStatus('idle', null);
    return;
  }
  const detail = sshStderr.length ? ` | ${sshStderr.slice(-3).join(' | ')}` : '';
  pushEvent('warn', `SSH 进程退出 code=${code} signal=${signal || '-'}${detail}`);
  scheduleRestart(`SSH 退出(code=${code})`);
}

async function stopSSH(reason) {
  const child = sshChild;
  if (!child) return;
  expectedExit = true;
  const pid = child.pid;
  log('info', `关闭隧道进程 pid ${pid}（原因：${reason}）`);
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    child.once('exit', finish);
    killTree(pid);
    setTimeout(finish, 6000);
  });
  if (sshChild === child) sshChild = null;
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (IS_WIN) {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch (_) { process.kill(pid, 'SIGTERM'); }
      setTimeout(() => {
        try { process.kill(-pid, 'SIGKILL'); } catch (_) {
          try { process.kill(pid, 'SIGKILL'); } catch (_) { /* 已退出 */ }
        }
      }, 3000);
    }
  } catch (_) { /* 进程已不存在 */ }
}

function markHealthy(reason) {
  consecutiveRestartFailures = 0;
  state.counters.transportFailures = 0;
  state.tunnel.lastPartialRetryAt = 0;
  setTunnelStatus('healthy', null);
  for (const key of Object.keys(state.ports)) {
    state.ports[key].consecutiveFailures = 0;
    state.ports[key].conflict = null;
    state.ports[key].missingSince = null;
    state.ports[key].wasOccupied = false;
  }
  pushEvent('info', `隧道就绪：${CFG.bind}:{${activeForwards.map((f) => f.local).join(',')}} -> ${CFG.host}${reason ? `（${reason}）` : ''}`);
}

function scheduleRestart(reason, opts = {}) {
  if (stopping) return;
  if (opts.manual) {
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (restartInProgress) {
      pendingTransition = { reason, manual: true, configChange: !!opts.configChange };
      sshGeneration++;
      saveState();
      return;
    }
  } else if (restartTimer || restartInProgress) {
    return;
  }

  const willStartSSH = isConfiguredHost(CFG) && activeForwards.length > 0;
  if (willStartSSH) {
    state.ssh.restartCount++;
    state.counters.restarts++;
  }

  let delay;
  if (!isConfiguredHost(CFG)) {
    delay = 0;
    pushEvent('info', `${reason}，停止 SSH 隧道`);
    setTunnelStatus('reconnecting', null);
  } else if (!willStartSSH) {
    delay = 0;
    pushEvent('info', `${reason}，停止 SSH 隧道并进入空闲状态`);
    setTunnelStatus('reconnecting', null);
  } else if (opts.manual) {
    delay = opts.immediate ? 0 : Math.min(1000, CFG.backoffMs[0]);
    const tag = opts.configChange ? '配置变更' : '手动触发';
    pushEvent(opts.configChange ? 'info' : 'warn', `计划重启隧道：${reason}；${delay}ms 后执行（${tag}，不计入失败退避）`);
    setTunnelStatus('reconnecting', opts.configChange ? null : reason);
  } else {
    consecutiveRestartFailures++;
    delay = CFG.backoffMs[Math.min(consecutiveRestartFailures - 1, CFG.backoffMs.length - 1)];
    pushEvent('warn', `计划重启隧道：${reason}；${delay}ms 后重试（连续失败 ${consecutiveRestartFailures} 次，累计重启 ${state.counters.restarts} 次）`);
    setTunnelStatus('reconnecting', reason);
  }

  restartTimer = setTimeout(async () => {
    restartTimer = null;
    restartInProgress = true;
    applyingConfig = !!opts.configChange;
    saveState();
    const gen = ++sshGeneration;
    try {
      await stopSSH(opts.configChange ? '配置变更' : '重启');
      if (!stopping && gen === sshGeneration) {
        await startSSH(gen);
      }
    } catch (e) {
      pushEvent('error', `重启过程异常: ${e.message}`);
    } finally {
      restartInProgress = false;
      applyingConfig = false;
      saveState();
      if (pendingTransition && !stopping) {
        const next = pendingTransition;
        pendingTransition = null;
        scheduleRestart(next.reason, {
          manual: next.manual,
          immediate: true,
          configChange: next.configChange,
        });
      } else if (!stopping && !restartTimer && isConfiguredHost(CFG) && activeForwards.length > 0 && (!sshChild || sshChild.exitCode !== null)) {
        scheduleRestart('重启后仍不可用');
      }
    }
  }, delay);
}

// ---------------------------------------------------------------- 保活巡检

async function healthTick() {
  if (stopping) return;
  try {
    if (!isConfiguredHost(CFG)) {
      if (sshChild && sshChild.exitCode === null && !restartInProgress) {
        await stopSSH('未配置目标主机');
      }
      if (state.tunnel.status !== 'unconfigured' && !restartInProgress) {
        setTunnelStatus('unconfigured', null);
      }
      return;
    }
    if (activeForwards.length === 0) {
      if (sshChild && sshChild.exitCode === null && !restartInProgress) {
        await stopSSH('无启用端口');
      }
      if (state.tunnel.status !== 'idle' && !restartInProgress) {
        setTunnelStatus('idle', null);
      }
      return;
    }
    if (!sshChild || sshChild.exitCode !== null) {
      if (!restartTimer && !restartInProgress) scheduleRestart('SSH 进程未运行');
    } else {
      const missing = await syncListening();
      if (missing.length === 0) {
        if (state.tunnel.status !== 'healthy' && !restartInProgress && !pendingTransition) {
          markHealthy('巡检恢复');
        }
      } else {
        const res = handlePartialPorts(missing);
        if (res.hardFailure) {
          const startedAgo = Date.now() - (state.ssh.startedAtMs || 0);
          if (startedAgo > 5000 && state.tunnel.status !== 'starting' && state.tunnel.status !== 'connecting') {
            scheduleRestart(`全部本地端口未监听且无法归因: ${missing.join(',')}`);
          } else if (startedAgo > CFG.startupTimeoutMs) {
            scheduleRestart(`本地端口长时间无法绑定: ${missing.join(',')}`);
          }
        }
      }
    }
  } catch (e) {
    log('error', `巡检异常: ${e.message}`, true);
  } finally {
    saveState();
    if (!stopping) healthTimer = setTimeout(healthTick, CFG.healthIntervalMs);
  }
}

async function runProbe(targetLocal = null) {
  if (stopping || !state || !isConfiguredHost(CFG)) return [];
  let forwards;
  if (targetLocal != null) {
    const f = activeForwards.find((item) => item.local === targetLocal);
    if (!f) return [];
    forwards = [f];
  } else {
    forwards = activeForwards.slice();
  }
  if (forwards.length === 0) return [];

  const results = await Promise.all(forwards.map(async (f) => ({ f, r: await probePort(f) })));
  let allTransportFail = true;
  for (const { f, r } of results) {
    const p = state.ports[f.local];
    if (!p || p.enabled === false) continue;
    p.lastProbe = r;
    p.probeCount++;
    if (r.result === 'ok') {
      p.okCount++;
      p.consecutiveFailures = 0;
      allTransportFail = false;
    } else {
      p.consecutiveFailures++;
      state.counters.probeFailures++;
      if (!isTransportFailure(r.result)) allTransportFail = false;
    }
  }
  if (targetLocal == null) {
    state.counters.probeRuns++;
    if (allTransportFail) {
      state.counters.transportFailures++;
    } else {
      state.counters.transportFailures = 0;
    }
  }
  saveState();

  if (targetLocal == null && state.counters.transportFailures >= CFG.maxConsecutiveProbeFailures) {
    const detail = results.map(({ f, r }) => `${f.local}:${r.result}`).join(' ');
    state.counters.transportFailures = 0;
    scheduleRestart(`传输层连续 ${CFG.maxConsecutiveProbeFailures} 次全端口探测失败 (${detail})`);
  }
  return results;
}

async function probeTick() {
  if (stopping) return;
  try {
    await runProbe(null);
  } catch (e) {
    log('error', `探测异常: ${e.message}`, true);
  } finally {
    if (!stopping) probeTimer = setTimeout(probeTick, CFG.probeIntervalMs);
  }
}

function scheduleQuickProbe(delayMs = 500) {
  if (stopping) return;
  clearTimeout(probeTimer);
  probeTimer = setTimeout(probeTick, delayMs);
}

// ---------------------------------------------------------------- 控制接口与运行时变更

function stateFileToPayload(raw) {
  const now = Date.now();
  const started = (raw.supervisor && raw.supervisor.startedAtMs) || now;
  const since = (raw.tunnel && raw.tunnel.sinceMs) || now;
  const bind = raw.bind || '127.0.0.1';
  const supAlive = isPidAlive(raw.supervisor && raw.supervisor.pid);
  return {
    schema: raw.schema || 1,
    version: raw.version || VERSION,
    platform: raw.platform || process.platform,
    now: isoNow(),
    stale: true,
    supervisor: Object.assign({}, raw.supervisor, {
      alive: supAlive,
      uptimeMs: now - started,
      uptime: formatDuration(now - started),
    }),
    tunnel: Object.assign({}, raw.tunnel, {
      host: raw.host || '',
      bind,
      status: supAlive ? raw.tunnel && raw.tunnel.status : 'stopped',
      applying: false,
      durationMs: now - since,
      duration: formatDuration(now - since),
    }),
    ssh: Object.assign({}, raw.ssh, {
      pid: supAlive ? raw.ssh && raw.ssh.pid : null,
      alive: supAlive && !!(raw.ssh && raw.ssh.pid && isPidAlive(raw.ssh.pid)),
    }),
    ports: Object.values(raw.ports || {}).map((p) => {
      const enabled = p.enabled !== false;
      return Object.assign({}, p, {
        probeMode: p.probeMode || (p.lastProbe && p.lastProbe.mode) || 'http',
        label: p.label || '',
        enabled,
        listening: supAlive && enabled ? !!p.listening : false,
        ownerPid: supAlive && enabled ? p.ownerPid : null,
        lastProbe: p.lastProbe ? Object.assign({}, p.lastProbe, { stale: true }) : null,
        url: `http://${bind}:${p.local}`,
        healthy: supAlive && enabled && !!p.listening && (!p.lastProbe || p.lastProbe.result === 'ok'),
      });
    }),
    counters: raw.counters || { restarts: 0 },
    events: (raw.events || []).slice(-30).reverse(),
    sshStderr: raw.sshStderr || [],
  };
}

function statusPayload(extra) {
  const now = Date.now();
  const payload = {
    schema: 1,
    version: VERSION,
    platform: process.platform,
    now: isoNow(),
    config: {
      file: CFG.file,
      host: CFG.host || '',
      bind: CFG.bind,
      controlPort: CFG.controlPort,
      probeMode: CFG.probeMode,
      healthIntervalMs: CFG.healthIntervalMs,
      probeIntervalMs: CFG.probeIntervalMs,
    },
    supervisor: {
      alive: true,
      pid: state.supervisor.pid,
      startedAt: state.supervisor.startedAt,
      uptimeMs: now - state.supervisor.startedAtMs,
      uptime: formatDuration(now - state.supervisor.startedAtMs),
      heartbeatAt: state.supervisor.heartbeatAt,
      controlPort: CFG.controlPort,
    },
    tunnel: {
      host: CFG.host || '',
      bind: CFG.bind,
      status: state.tunnel.status,
      applying: applyingConfig || (restartInProgress && !!pendingTransition),
      since: state.tunnel.since,
      durationMs: now - state.tunnel.sinceMs,
      duration: formatDuration(now - state.tunnel.sinceMs),
      lastError: state.tunnel.lastError,
    },
    ssh: Object.assign({}, state.ssh, {
      alive: !!(sshChild && sshChild.exitCode === null),
      command: (isConfiguredHost(CFG) && activeForwards.length) ? `${CFG.sshExe} ${buildSSHArgs().join(' ')}` : '-',
    }),
    ports: configuredForwards.map((f) => {
      const p = state.ports[f.local] || makePortState(f);
      const enabled = f.enabled !== false;
      return Object.assign({}, p, {
        local: f.local,
        remote: f.remote,
        remoteHost: f.host,
        probeMode: f.probeMode || CFG.probeMode || 'http',
        label: f.label || '',
        enabled,
        url: `http://${CFG.bind}:${f.local}`,
        healthy: enabled && p.listening && (!p.lastProbe || p.lastProbe.result === 'ok'),
      });
    }),
    counters: state.counters,
    events: state.events.slice(-30).reverse(),
    sshStderr: state.sshStderr.slice(-6),
  };
  if (extra) Object.assign(payload, extra);
  return payload;
}

function updateConnectionConfig(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw makeHttpError(400, '配置格式无效');
  }
  const prevHost = CFG.host || '';
  const prevBind = CFG.bind;
  const prevProbeMode = CFG.probeMode;

  let nextHost = prevHost;
  if (Object.prototype.hasOwnProperty.call(patch, 'host')) {
    const raw = patch.host == null ? '' : String(patch.host).trim();
    nextHost = raw === '' ? '' : validateHost(raw);
  }

  let nextBind = prevBind;
  if (Object.prototype.hasOwnProperty.call(patch, 'bind') && patch.bind !== undefined && patch.bind !== null && String(patch.bind).trim() !== '') {
    nextBind = validateBind(String(patch.bind));
  }

  let nextProbeMode = prevProbeMode;
  if (Object.prototype.hasOwnProperty.call(patch, 'probeMode') && patch.probeMode !== undefined && patch.probeMode !== null && String(patch.probeMode).trim() !== '') {
    const m = String(patch.probeMode).trim().toLowerCase();
    if (m !== 'http' && m !== 'tcp') throw makeHttpError(400, '默认探测方式仅支持 http 或 tcp');
    nextProbeMode = m;
  }

  CFG.host = nextHost;
  CFG.bind = nextBind;
  CFG.probeMode = nextProbeMode;
  try {
    saveConfigFile();
  } catch (e) {
    CFG.host = prevHost;
    CFG.bind = prevBind;
    CFG.probeMode = prevProbeMode;
    throw makeHttpError(500, `保存配置文件失败: ${e.message}`);
  }

  if (state) {
    state.host = CFG.host;
    state.bind = CFG.bind;
    saveState();
  }

  const connChanged = prevHost !== CFG.host || prevBind !== CFG.bind;
  pushEvent('info', `连接配置已更新：host=${CFG.host || '(未配置)'}, bind=${CFG.bind}, probeMode=${CFG.probeMode}`);

  let restarting = false;
  if (!isConfiguredHost(CFG)) {
    if (sshChild || restartInProgress || restartTimer) {
      restarting = true;
      scheduleRestart('目标主机已清空', { manual: true, immediate: true, configChange: true });
    } else {
      setTunnelStatus('unconfigured', null);
    }
  } else if (connChanged) {
    if (activeForwards.length > 0 || sshChild || restartInProgress || restartTimer) {
      restarting = true;
      scheduleRestart(`连接配置变更 (${CFG.bind} -> ${CFG.host})`, { manual: true, immediate: true, configChange: true });
    } else {
      setTunnelStatus('idle', null);
    }
  } else if (prevProbeMode !== CFG.probeMode && activeForwards.length > 0) {
    runProbe(null).catch(() => {});
  }

  return { config: statusPayload().config, restarting };
}

function addPortRule(input) {
  const rule = validateForwardInput(input, CFG);
  if (configuredForwards.some((f) => f.local === rule.local)) {
    throw makeHttpError(409, `本地端口 ${rule.local} 已存在`);
  }
  configuredForwards.push(rule);
  try {
    saveConfigPorts();
  } catch (e) {
    configuredForwards.pop();
    throw makeHttpError(500, `保存配置文件失败: ${e.message}`);
  }
  syncStateWithConfiguredForwards();
  const extra = [rule.probeMode.toUpperCase(), rule.label, rule.enabled ? '' : '已暂停'].filter(Boolean).join(', ');
  pushEvent('info', `新增端口映射: ${rule.local} -> ${rule.host}:${rule.remote} (${extra})`);
  const willRestart = rule.enabled && isConfiguredHost(CFG);
  if (willRestart) {
    scheduleRestart(`新增端口 ${rule.local}`, { manual: true, immediate: true, configChange: true });
  }
  return { rule, restarting: willRestart };
}

function updatePortRule(oldLocal, patch) {
  const idx = configuredForwards.findIndex((f) => f.local === oldLocal);
  if (idx === -1) throw makeHttpError(404, `端口规则 ${oldLocal} 不存在`);
  const existing = configuredForwards[idx];

  const hasRemote = Object.prototype.hasOwnProperty.call(patch, 'remote');
  const merged = {
    local: Object.prototype.hasOwnProperty.call(patch, 'local') ? patch.local : existing.local,
    remote: hasRemote ? patch.remote : existing.remote,
    host: Object.prototype.hasOwnProperty.call(patch, 'host') ? patch.host : existing.host,
    probeMode: Object.prototype.hasOwnProperty.call(patch, 'probeMode') ? patch.probeMode : existing.probeMode,
    label: Object.prototype.hasOwnProperty.call(patch, 'label') ? patch.label : existing.label,
    enabled: Object.prototype.hasOwnProperty.call(patch, 'enabled') ? patch.enabled : existing.enabled,
  };
  if (hasRemote && (patch.remote === '' || patch.remote === null)) {
    merged.remote = undefined;
  }

  const rule = validateForwardInput(merged, CFG);
  if (rule.local !== oldLocal && configuredForwards.some((f) => f.local === rule.local)) {
    throw makeHttpError(409, `本地端口 ${rule.local} 已存在`);
  }

  const activeChanged =
    existing.enabled !== rule.enabled ||
    (rule.enabled && (existing.local !== rule.local || existing.remote !== rule.remote || existing.host !== rule.host));
  const probeChanged = existing.probeMode !== rule.probeMode;

  configuredForwards[idx] = rule;
  try {
    saveConfigPorts();
  } catch (e) {
    configuredForwards[idx] = existing;
    throw makeHttpError(500, `保存配置文件失败: ${e.message}`);
  }

  if (rule.local !== oldLocal && state && state.ports[oldLocal]) {
    state.ports[rule.local] = Object.assign({}, state.ports[oldLocal], { local: rule.local });
    delete state.ports[oldLocal];
  }
  syncStateWithConfiguredForwards();

  if (existing.enabled !== rule.enabled) {
    pushEvent('info', `${rule.enabled ? '恢复' : '暂停'}端口映射: ${rule.local} -> ${rule.host}:${rule.remote}`);
  } else {
    pushEvent('info', `更新端口映射: ${oldLocal === rule.local ? rule.local : `${oldLocal}->${rule.local}`} -> ${rule.host}:${rule.remote} (${rule.probeMode.toUpperCase()})`);
  }

  const willRestart = activeChanged && isConfiguredHost(CFG);
  if (willRestart) {
    const actionLabel = existing.enabled !== rule.enabled
      ? (rule.enabled ? `启用端口 ${rule.local}` : `暂停端口 ${rule.local}`)
      : `更新端口 ${rule.local}`;
    scheduleRestart(actionLabel, { manual: true, immediate: true, configChange: true });
  } else if (probeChanged && rule.enabled && isConfiguredHost(CFG)) {
    runProbe(rule.local).catch(() => {});
  }
  return { rule, restarting: willRestart };
}

function removePortRule(localPort) {
  const idx = configuredForwards.findIndex((f) => f.local === localPort);
  if (idx === -1) throw makeHttpError(404, `端口规则 ${localPort} 不存在`);
  const existing = configuredForwards[idx];

  configuredForwards.splice(idx, 1);
  try {
    saveConfigPorts();
  } catch (e) {
    configuredForwards.splice(idx, 0, existing);
    throw makeHttpError(500, `保存配置文件失败: ${e.message}`);
  }
  if (state && state.ports) delete state.ports[localPort];
  syncStateWithConfiguredForwards();
  pushEvent('info', `移除端口映射: ${localPort} -> ${existing.host}:${existing.remote}`);
  const willRestart = existing.enabled && isConfiguredHost(CFG);
  if (willRestart) {
    scheduleRestart(`移除端口 ${localPort}`, { manual: true, immediate: true, configChange: true });
  }
  return { removed: existing, restarting: willRestart };
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > maxBytes) {
        aborted = true;
        reject(makeHttpError(413, '请求体过大'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(makeHttpError(400, '请求体必须是 JSON 对象'));
        }
        resolve(parsed);
      } catch (_) {
        reject(makeHttpError(400, 'JSON 格式无效'));
      }
    });
    req.on('error', (e) => {
      if (!aborted) reject(makeHttpError(400, e.message));
    });
  });
}

function loadDashboardHtml() {
  try {
    return fs.readFileSync(DASHBOARD_FILE, 'utf8');
  } catch (e) {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>SSH Tunnel Manager</title></head><body style="font-family:sans-serif;padding:32px"><h2>dashboard.html 未找到</h2><p>${e.message}</p><p>查看实时 JSON：<a href="/status">/status</a></p></body></html>`;
  }
}

function startControlServer() {
  return new Promise((resolve, reject) => {
    controlServer = http.createServer(async (req, res) => {
      const url = (req.url || '/').split('?')[0];
      const json = (code, obj) => {
        const body = JSON.stringify(obj, null, 2);
        res.writeHead(code, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store',
        });
        res.end(body);
      };
      try {
        if (req.method === 'GET' && (url === '/status' || url === '/api/status')) {
          return json(200, statusPayload());
        }
        if (req.method === 'GET' && url === '/healthz') {
          const healthy = state.tunnel.status === 'healthy';
          return json(healthy ? 200 : 503, {
            status: state.tunnel.status,
            healthy,
            idle: state.tunnel.status === 'idle',
            unconfigured: state.tunnel.status === 'unconfigured',
          });
        }
        if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
          const body = loadDashboardHtml();
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': Buffer.byteLength(body),
            'Cache-Control': 'no-store',
          });
          return res.end(body);
        }
        if (req.method === 'GET' && url === '/api/config') {
          return json(200, { ok: true, config: statusPayload().config });
        }
        if ((req.method === 'PUT' || req.method === 'PATCH') && url === '/api/config') {
          const body = await readJsonBody(req);
          const result = updateConnectionConfig(body);
          return json(200, { ok: true, config: result.config, restarting: result.restarting, status: statusPayload() });
        }
        if (req.method === 'GET' && url === '/api/ssh-hosts') {
          return json(200, { ok: true, hosts: readLocalSshHosts() });
        }
        if (req.method === 'GET' && url === '/api/ports') {
          return json(200, { ok: true, ports: statusPayload().ports, configFile: CFG.file });
        }
        if (req.method === 'POST' && url === '/api/ports') {
          const body = await readJsonBody(req);
          const result = addPortRule(body);
          return json(201, { ok: true, port: result.rule, restarting: result.restarting, status: statusPayload() });
        }

        const portMatch = /^\/api\/ports\/(\d+)$/.exec(url);
        if (portMatch) {
          const targetLocal = parsePortNumber(portMatch[1], '本地端口');
          if (req.method === 'PUT' || req.method === 'PATCH') {
            const body = await readJsonBody(req);
            const result = updatePortRule(targetLocal, body);
            return json(200, { ok: true, port: result.rule, restarting: result.restarting, status: statusPayload() });
          }
          if (req.method === 'DELETE') {
            const result = removePortRule(targetLocal);
            return json(200, { ok: true, removed: result.removed, restarting: result.restarting, status: statusPayload() });
          }
        }

        const probeMatch = /^\/api\/probe(?:\/(\d+))?$/.exec(url);
        if (req.method === 'POST' && probeMatch) {
          let targetLocal = null;
          if (probeMatch[1]) {
            targetLocal = parsePortNumber(probeMatch[1], '本地端口');
          } else {
            const body = await readJsonBody(req);
            if (body.local !== undefined && body.local !== null && body.local !== '') {
              targetLocal = parsePortNumber(body.local, '本地端口');
            }
          }
          if (targetLocal != null) {
            const rule = configuredForwards.find((f) => f.local === targetLocal);
            if (!rule) throw makeHttpError(404, `端口规则 ${targetLocal} 不存在`);
            if (rule.enabled === false) throw makeHttpError(400, `端口 ${targetLocal} 已暂停，无法探测`);
          }
          await runProbe(targetLocal);
          return json(200, { ok: true, status: statusPayload() });
        }

        if (req.method === 'POST' && url === '/restart') {
          pushEvent('warn', '收到手动重启请求');
          scheduleRestart('手动重启请求', { manual: true, immediate: true });
          return json(200, { ok: true, action: 'restart', status: statusPayload() });
        }
        if (req.method === 'POST' && url === '/stop') {
          json(200, { ok: true, action: 'stop' });
          setTimeout(() => shutdown('控制接口停止请求'), 150);
          return;
        }
        return json(404, {
          ok: false,
          error: 'not found',
          endpoints: [
            '/', '/status', '/healthz', '/api/config', '/api/ssh-hosts', '/api/ports',
            'POST /api/ports', 'PUT /api/ports/:local', 'PATCH /api/ports/:local', 'DELETE /api/ports/:local',
            'POST /api/probe', 'POST /api/probe/:local', 'POST /restart', 'POST /stop',
          ],
        });
      } catch (e) {
        return json(e.statusCode || 500, { ok: false, error: e.message });
      }
    });
    controlServer.on('error', (e) => reject(e));
    controlServer.listen(CFG.controlPort, '127.0.0.1', () => resolve(controlServer));
  });
}

function fetchStatus(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/status', timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (_) { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function httpJsonRequest(port, method, reqPath, bodyObj, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const raw = bodyObj !== undefined && bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const headers = raw ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(raw) } : {};
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers, timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed = data;
        try { parsed = JSON.parse(data); } catch (_) { /* keep text */ }
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          statusCode: res.statusCode,
          body: parsed,
          error: parsed && parsed.error ? parsed.error : (res.statusCode >= 400 ? `HTTP ${res.statusCode}` : null),
        });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    if (raw) req.write(raw);
    req.end();
  });
}

function postControl(port, action, timeoutMs = 8000) {
  return httpJsonRequest(port, 'POST', `/${action}`, null, timeoutMs);
}

// ---------------------------------------------------------------- 关闭流程

async function shutdown(reason) {
  if (stopping) return;
  stopping = true;
  log('info', `正在停止隧道（原因：${reason}）`);
  clearTimeout(restartTimer); restartTimer = null;
  clearTimeout(healthTimer); clearTimeout(probeTimer); clearInterval(heartbeatTimer);
  await stopSSH('停止');
  if (state) {
    state.tunnel.status = 'stopped';
    state.tunnel.since = isoNow();
    state.tunnel.sinceMs = Date.now();
    state.ssh.pid = null;
    pushEvent('info', `隧道已停止（${reason}）`, { silent: true });
    saveState();
  }
  if (controlServer) { try { controlServer.close(); } catch (_) { /* noop */ } }
  await sleep(120);
  process.exit(exitCodeForProcess);
}

// ---------------------------------------------------------------- 命令实现

function printHelp() {
  console.log(`ssh-tunnel-manager v${VERSION} —— 跨平台 SSH 端口转发守护与 Web 控制台

命令:
  start                  后台常驻启动（自动保活）
  open                   确保隧道在运行，并打开 Web 控制台
  run                    前台运行（调试用，或交由 launchd / systemd / 任务计划托管）
  status [--json]        查询运行状态
  check [--remote]       一次性探活（--remote 额外通过 ssh 检查远端监听）
  restart                重启隧道（不结束守护进程）
  stop                   停止守护进程并释放本地端口
  logs [-n 50]           查看最近日志
  ports                  查看已配置的端口映射列表
  add <端口|本地:远端>    新增端口映射（支持 --label / --tcp / --http / --remote-host）
  remove <本地端口>       移除端口映射（别名 rm / del）

常用参数:
  --host <主机>           目标 SSH 主机别名（来自 ~/.ssh/config）或 user@host
  --ports <列表>          端口，如 8080,5432 或 15432:5432（本地:远端）
  --bind <地址>           本地绑定地址（默认 127.0.0.1）
  --control-port <端口>   Web 控制台与 API 端口（默认 47654）
  --interval <毫秒>       存活检查周期（默认 10000）
  --label <备注>          add 命令附带的备注名称
  --tcp / --http          add 命令指定探测方式
  --remote-host <地址>    add 命令指定远端目标地址（默认 127.0.0.1）
  --config <文件>         指定配置文件（默认同目录 config.json）

示例:
  node tunnel.js open
  node tunnel.js start --host my-server --ports 8080,15432:5432
  node tunnel.js add 3000 --label "Frontend"
  node tunnel.js add 16379:6379 --tcp --label "Redis"
  node tunnel.js remove 3000
  curl http://127.0.0.1:47654/status`);
}

function printStatusText(st, staleInfo) {
  const lines = [];
  lines.push('');
  lines.push(`SSH 端口隧道状态${staleInfo ? '  [守护进程未运行，以下为上次状态]' : ''}`);
  lines.push('─'.repeat(66));

  if (st.supervisor) {
    const aliveText = st.supervisor.alive === false ? '未运行' : '运行中';
    lines.push(`  守护进程 : ${aliveText}  pid=${st.supervisor.pid || '-'}  已运行 ${st.supervisor.uptime || '-'}`);
  }
  const t = st.tunnel || {};
  lines.push(`  隧道状态 : ${t.status || '未知'}${t.duration ? ` (持续 ${t.duration})` : ''}`);
  lines.push(`  目标主机 : ${t.host || '(未配置)'}   本地绑定 ${t.bind || '-'}`);
  if (st.ssh) {
    lines.push(`  SSH 进程 : ${st.ssh.alive ? `运行中 pid=${st.ssh.pid}` : '未运行'}` +
               `   累计重启 ${(st.counters && st.counters.restarts) || 0} 次`);
    if (st.ssh.lastExit && !st.ssh.alive) {
      lines.push(`  上次退出 : code=${st.ssh.lastExit.code} signal=${st.ssh.lastExit.signal || '-'} @ ${tsLocal(st.ssh.lastExit.at)}`);
    }
  }
  if (t.lastError) lines.push(`  最近错误 : ${t.lastError}`);

  lines.push('');
  lines.push('  端口映射:');
  lines.push('    本地端口    远端            监听      最近探测');
  const portList = Array.isArray(st.ports) ? st.ports : Object.values(st.ports || {});
  if (portList.length === 0) {
    lines.push('    (暂无已配置端口，可在 Web 面板或使用 node tunnel.js add <端口> 添加)');
  }
  for (const p of portList) {
    const pr = p.lastProbe;
    const enabled = p.enabled !== false;
    const probeText = !enabled
      ? '已暂停'
      : (pr
        ? `${pr.stale ? '历史 ' : ''}${pr.result}${pr.detail ? '(' + pr.detail + ')' : ''} ${pr.latencyMs}ms @ ${tsLocal(pr.at)}`
        : '尚未探测');
    const listenText = !enabled ? '已暂停' : (p.listening ? '监听中' : (staleInfo ? '已释放' : '未监听'));
    const flag = !enabled ? '-' : (p.healthy ? '✔' : (p.listening ? '!' : '✘'));
    const labelText = p.label ? ` [${p.label}]` : '';
    const conflictText = (enabled && !p.listening && p.conflict && p.conflict.text) ? `  ← ${p.conflict.text}` : '';
    lines.push(`    ${flag} ${String(p.local).padEnd(10)} ${String((t.host || '-') + ':' + p.remote).padEnd(15)} ${listenText.padEnd(8)} ${probeText}${labelText}${conflictText}`);
  }

  if (st.events && st.events.length) {
    lines.push('');
    lines.push('  最近事件:');
    for (const e of st.events.slice(0, 8)) {
      lines.push(`    ${tsLocal(e.at)}  [${e.level}] ${e.msg}`);
    }
  }
  if (st.sshStderr && st.sshStderr.length) {
    lines.push('');
    lines.push('  SSH 输出:');
    for (const s of st.sshStderr.slice(-4)) lines.push(`    ${s}`);
  }
  if (staleInfo) {
    lines.push('');
    lines.push('  提示: 守护进程未运行，端口已释放。启动命令 -> node tunnel.js start');
  }
  lines.push('');
  return lines.join('\n');
}

async function cmdRun(opts) {
  CFG = loadConfig(opts);
  configuredForwards = normalizeForwards(CFG);
  activeForwards = configuredForwards.filter((f) => f.enabled !== false);
  ensureDirs();

  const existing = await fetchStatus(CFG.controlPort, 800);
  if (existing) {
    console.error(`已有守护进程在运行（pid ${existing.supervisor.pid}，控制端口 ${CFG.controlPort}）。`);
    console.error(`如需重启请执行: node tunnel.js restart`);
    process.exitCode = 2;
    return;
  }

  initState();
  try {
    await startControlServer();
  } catch (e) {
    if (e.code === 'EADDRINUSE') {
      console.error(`控制端口 ${CFG.controlPort} 已被占用，可能是另一个守护进程或其它程序。`);
      console.error(`可用 --control-port 指定其它端口，或结束占用进程。`);
      process.exitCode = 2;
      return;
    }
    throw e;
  }
  log('info', `守护进程启动 pid=${process.pid}，控制口 http://127.0.0.1:${CFG.controlPort}/`);
  if (!isConfiguredHost(CFG)) {
    log('info', '映射规则: (尚未配置目标主机，等待在 Web 控制台或 config.json 中设置)');
  } else if (activeForwards.length) {
    log('info', `映射规则: ${activeForwards.map((f) => `${CFG.bind}:${f.local}->${CFG.host}:${f.remote}`).join(', ')}`);
  } else {
    log('info', '映射规则: (暂无启用端口，处于空闲状态)');
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  if (!IS_WIN) process.on('SIGHUP', () => shutdown('SIGHUP'));

  await startSSH();
  healthTimer = setTimeout(healthTick, CFG.healthIntervalMs);
  probeTimer = setTimeout(probeTick, 2000);
  heartbeatTimer = setInterval(() => saveState(), 5000);
}

async function cmdStart(opts) {
  const res = await ensureStarted(opts, false);
  if (!res.ok) process.exitCode = 1;
  else process.exitCode = 0;
}

async function ensureStarted(opts, quiet) {
  CFG = loadConfig(opts);
  configuredForwards = normalizeForwards(CFG);
  activeForwards = configuredForwards.filter((f) => f.enabled !== false);
  ensureDirs();
  state = state || null;

  const existing = await fetchStatus(CFG.controlPort, 1200);
  if (existing && isPidAlive(existing.supervisor && existing.supervisor.pid)) {
    if (!quiet) {
      console.log(`守护进程已在运行（pid ${existing.supervisor.pid}），无需重复启动。`);
      console.log(printStatusText(existing, false));
    }
    return {
      ok: true,
      healthy: existing.tunnel.status === 'healthy',
      st: existing,
      already: true,
    };
  }

  const stale = readStateFile();
  if (stale && stale.supervisor && !isPidAlive(stale.supervisor.pid)) {
    log('info', `清理上次残留状态（pid ${stale.supervisor.pid} 已不存在）`, true);
  }

  rotateLogIfNeeded();
  const logFd = fs.openSync(LOG_FILE, 'a');
  const childArgs = [__filename, 'run'];
  if (opts.config) childArgs.push('--config', path.resolve(opts.config));
  if (opts.host !== undefined) childArgs.push('--host', opts.host);
  if (opts.bind !== undefined) childArgs.push('--bind', opts.bind);
  if (opts.ports !== undefined) childArgs.push('--ports', opts.ports);
  if (opts.controlPort) childArgs.push('--control-port', String(opts.controlPort));
  if (opts.healthIntervalMs) childArgs.push('--interval', String(opts.healthIntervalMs));
  if (opts.probeIntervalMs) childArgs.push('--probe-interval', String(opts.probeIntervalMs));

  const child = spawn(process.execPath, childArgs, {
    detached: true, windowsHide: true, cwd: SCRIPT_DIR,
    stdio: ['ignore', logFd, logFd],
    env: Object.assign({}, process.env, { SSH_TUNNEL_DETACHED: '1' }),
  });
  child.unref();
  fs.closeSync(logFd);

  let earlyExit = null;
  child.once('exit', (code) => { earlyExit = code; });

  const deadline = Date.now() + Math.max(CFG.startupTimeoutMs + 15000, 30000);
  const startedAt = Date.now();
  let st = null;
  const readyStates = new Set(['healthy', 'degraded', 'idle', 'unconfigured']);
  while (Date.now() < deadline) {
    await sleep(500);
    st = await fetchStatus(CFG.controlPort, 800);
    if (st && st.tunnel && readyStates.has(st.tunnel.status)) break;
    if (earlyExit !== null && !st) break;
    if (st && Date.now() - startedAt > 12000
        && st.counters && st.counters.restarts >= 2
        && !(st.ports || []).some((p) => p.listening)) {
      break;
    }
  }

  if (st && st.tunnel && readyStates.has(st.tunnel.status)) {
    const healthy = st.tunnel.status === 'healthy';
    if (!quiet) {
      if (st.tunnel.status === 'unconfigured') {
        console.log(`✔ 隧道守护进程已启动（pid ${st.supervisor.pid}，尚未配置目标主机，请访问面板完成设置）`);
      } else if (st.tunnel.status === 'idle') {
        console.log(`✔ 隧道守护进程已启动（pid ${st.supervisor.pid}，当前无启用端口，处于空闲状态）`);
      } else {
        console.log(healthy
          ? `✔ 隧道已启动并保活（守护进程 pid ${st.supervisor.pid}）`
          : `✔ 隧道已启动（守护进程 pid ${st.supervisor.pid}），但有端口被占用未映射成功`);
      }
      console.log(printStatusText(st, false));
      if (st.tunnel.status === 'degraded') {
        console.log(`  说明: 未监听的端口是被别的程序占用了（占用期间不会反复重连，以免打断其它端口）；`);
        console.log(`        占用一释放就会自动接上，其余端口不受影响。`);
      }
      console.log(`  状态页: http://127.0.0.1:${CFG.controlPort}/   日志: ${LOG_FILE}`);
    }
    return { ok: true, healthy, st, already: false };
  }

  if (!quiet) {
    console.error('✘ 启动未确认成功。');
    if (earlyExit !== null) console.error(`  守护进程提前退出，code=${earlyExit}`);
    if (st) console.error(printStatusText(st, false));
    const tail = readLogTail(12);
    if (tail) console.error(`  日志尾部:\n${tail}`);
  }
  return { ok: false, healthy: false, st, already: false, earlyExit };
}

function readLogTail(n) {
  try {
    const lines = fs.readFileSync(LOG_FILE, 'utf8').replace(/^\ufeff/, '')
      .split(/\r?\n/).filter(Boolean);
    return lines.slice(-n).map((l) => '    ' + l).join('\n');
  } catch (_) { return ''; }
}

function openUrl(url) {
  try {
    if (IS_WIN) {
      const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return true;
    }
    const cmd = IS_MAC ? 'open' : 'xdg-open';
    const child = spawn(cmd, [url], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch (e) {
    log('error', `打开浏览器失败: ${e.message}`);
    return false;
  }
}

async function cmdOpen(opts) {
  try { fs.unlinkSync(ERROR_FILE); } catch (_) { /* noop */ }
  const res = await ensureStarted(opts, true);
  if (!res.ok) {
    console.error('✘ SSH 隧道未能启动，详见日志: ' + LOG_FILE);
    const tail = readLogTail(5);
    if (tail) console.error(tail);
    writeErrorSummary('SSH 隧道启动失败',
      ['守护进程没能启动（SSH 建链反复失败）。', '',
       '常见原因：目标主机不可达、SSH 密钥或跳板机认证失败、本机网络异常。',
       `日志文件：${LOG_FILE}`].concat(tail ? ['', '最近日志：', tail] : []));
    process.exitCode = 1;
    return;
  }
  const st = res.st;
  const ports = (Array.isArray(st.ports) ? st.ports : Object.values(st.ports || {}));
  const enabledPorts = ports.filter((p) => p.enabled !== false);
  const okPorts = enabledPorts.filter((p) => p.listening);
  const badPorts = enabledPorts.filter((p) => !p.listening);

  console.log(`✔ 隧道服务${res.already ? '已在运行' : '已启动'}：` +
    (st.tunnel.status === 'unconfigured'
      ? '待在面板中配置目标主机'
      : (ports.length
        ? ports.map((p) => `127.0.0.1:${p.local}${p.enabled === false ? ' 已暂停' : (p.listening ? ' 正常' : ' 未映射')}`).join('  ')
        : '当前无配置端口')));
  if (badPorts.length) {
    console.log(`  ⚠ 以下端口被其它程序占用，暂未映射（其余端口不受影响）：`);
    for (const p of badPorts) {
      console.log(`     ${p.local}  ${p.conflict && p.conflict.text ? p.conflict.text : '原因未知'}`);
    }
  }
  const url = `http://127.0.0.1:${st.supervisor.controlPort}/`;
  console.log(`  正在打开状态面板 ${url}`);
  openUrl(url);
  process.exitCode = (st.tunnel.status === 'idle' || st.tunnel.status === 'unconfigured' || okPorts.length > 0) ? 0 : 1;
}

function writeErrorSummary(title, lines) {
  try {
    ensureDirs();
    const text = ['【' + title + '】', ''].concat(lines).join('\r\n');
    const buf = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')]);
    fs.writeFileSync(ERROR_FILE, buf);
  } catch (_) { /* ignore */ }
}

async function cmdStatus(opts) {
  CFG = loadConfig(opts);
  configuredForwards = normalizeForwards(CFG);
  activeForwards = configuredForwards.filter((f) => f.enabled !== false);
  const live = await fetchStatus(CFG.controlPort, 1500);
  if (live) {
    if (opts.json) console.log(JSON.stringify(live, null, 2));
    else console.log(printStatusText(live, false));
    const okStates = new Set(['healthy', 'idle', 'unconfigured']);
    process.exitCode = okStates.has(live.tunnel.status) ? 0 : 1;
    return;
  }
  const stale = readStateFile();
  if (stale) {
    const payload = stateFileToPayload(stale);
    if (opts.json) console.log(JSON.stringify(payload, null, 2));
    else console.log(printStatusText(payload, true));
    process.exitCode = 1;
    return;
  }
  if (opts.json) {
    console.log(JSON.stringify({ running: false, controlPort: CFG.controlPort, host: CFG.host || '' }, null, 2));
  } else {
    console.log(`\nSSH 隧道服务未运行（控制端口 ${CFG.controlPort} 无响应，且无历史状态文件）。`);
    console.log(`  启动: node tunnel.js start\n`);
  }
  process.exitCode = 1;
}

async function cmdCheck(opts) {
  CFG = loadConfig(opts);
  configuredForwards = normalizeForwards(CFG);
  activeForwards = configuredForwards.filter((f) => f.enabled !== false);
  if (!isConfiguredHost(CFG)) {
    console.error('\n尚未配置目标主机（host）。请先在 config.json 或命令行通过 --host 指定。\n');
    process.exitCode = 1;
    return;
  }
  if (activeForwards.length === 0) {
    console.log('\n当前没有已启用的端口映射。\n');
    process.exitCode = 0;
    return;
  }
  const scanResult = await scanListeners();
  const listenersMap = scanResult ? scanResult.map : null;
  const results = await Promise.all(activeForwards.map(async (f) => ({ f, r: await probePort(f) })));
  const out = [];
  out.push('');
  out.push(`一次性探活 —— ${CFG.host}  ${tsLocal()}`);
  out.push('─'.repeat(66));
  let allOk = true;
  for (const { f, r } of results) {
    const listening = listenersMap ? !!listenersMap.get(f.local) : null;
    const good = r.result === 'ok';
    allOk = allOk && good;
    out.push(`  ${good ? '✔' : '✘'} 本地 ${CFG.bind}:${f.local} -> ${CFG.host}:${f.host === '127.0.0.1' ? '' : f.host + ':'}${f.remote}` +
             `  监听=${listening === null ? '未知' : (listening ? '是' : '否')}  探测=${r.result}` +
             `${r.detail ? '(' + r.detail + ')' : ''} ${r.latencyMs}ms`);
  }
  if (opts.remote) {
    out.push('');
    out.push('  远端监听检查 (通过 ssh):');
    const cmd = `for p in ${activeForwards.map((f) => f.remote).join(' ')}; do ` +
      `if ss -ltn 2>/dev/null | awk '{print $4}' | grep -q ":$p$"; then echo "  port $p LISTENING"; else echo "  port $p NOT-LISTENING"; fi; done`;
    const { err, stdout, stderr } = await execFileP(CFG.sshExe,
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', CFG.host, cmd], 60000);
    if (stdout.trim()) out.push(stdout.trimEnd());
    if (err && !stdout.trim()) out.push(`  ssh 检查失败: ${(stderr || err.message).trim()}`);
  }
  out.push('');
  out.push(allOk ? `  结论: 全部 ${results.length} 个本地端口均可用。` : '  结论: 存在异常端口，请查看上面明细。');
  out.push('');
  console.log(out.join('\n'));
  process.exitCode = allOk ? 0 : 1;
}

async function cmdStop(opts) {
  CFG = loadConfig(opts);
  const live = await fetchStatus(CFG.controlPort, 1500);
  if (live) {
    const pid = live.supervisor && live.supervisor.pid;
    const res = await postControl(CFG.controlPort, 'stop');
    if (!res.ok) {
      console.error(`停止请求失败: ${res.error}`);
      process.exitCode = 1;
      return;
    }
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      if (!isPidAlive(pid) && !(await fetchStatus(CFG.controlPort, 400))) break;
    }
    if (isPidAlive(pid)) {
      console.error(`守护进程 pid ${pid} 未在预期时间内退出，尝试强制结束。`);
      killTree(pid);
    } else {
      console.log(`✔ 已停止隧道并释放本地端口（守护进程 pid ${pid}）。`);
    }
    return;
  }
  const stale = readStateFile();
  const pid = stale && stale.supervisor && stale.supervisor.pid;
  if (pid && isPidAlive(pid)) {
    console.log(`控制口无响应，直接结束残留守护进程 pid ${pid}。`);
    killTree(pid);
    await sleep(1500);
    console.log('✔ 已发送结束信号。');
    return;
  }
  console.log('隧道未在运行，无需停止。');
}

async function cmdRestart(opts) {
  CFG = loadConfig(opts);
  const live = await fetchStatus(CFG.controlPort, 1500);
  if (!live) {
    console.log('守护进程未运行，改为直接启动……');
    return cmdStart(opts);
  }
  const res = await postControl(CFG.controlPort, 'restart');
  if (!res.ok) {
    console.error(`重启请求失败: ${res.error}`);
    process.exitCode = 1;
    return;
  }
  const doneStates = new Set(['healthy', 'degraded', 'idle', 'unconfigured']);
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    const st = await fetchStatus(CFG.controlPort, 800);
    if (st && doneStates.has(st.tunnel.status)) {
      const msgMap = {
        healthy: '✔ 隧道已重启并恢复。',
        idle: '✔ 隧道已重启（当前无启用端口，处于空闲状态）。',
        unconfigured: '✔ 隧道已重启（尚未配置目标主机）。',
        degraded: '✔ 隧道已重启（部分端口被占用，处于降级状态）。',
      };
      console.log(msgMap[st.tunnel.status]);
      console.log(printStatusText(st, false));
      return;
    }
  }
  console.error('重启后未在预期时间内恢复为 healthy，请查看日志。');
  process.exitCode = 1;
}

async function cmdAdd(opts) {
  const spec = opts._[1];
  if (!spec) {
    console.error('用法: node tunnel.js add <端口|本地:远端> [--label <备注>] [--tcp|--http] [--remote-host <ip>]');
    process.exitCode = 2;
    return;
  }
  CFG = loadConfig(opts);
  const m = /^(\d+)(?::(\d+))?$/.exec(String(spec).trim());
  if (!m) {
    console.error(`端口写法无法识别: "${spec}"（应形如 8080 或 15432:5432）`);
    process.exitCode = 2;
    return;
  }
  const payload = {
    local: Number(m[1]),
    remote: Number(m[2] || m[1]),
  };
  if (opts.label !== undefined) payload.label = opts.label;
  if (opts.remoteHost !== undefined) payload.host = opts.remoteHost;
  if (opts.probeMode !== undefined) payload.probeMode = opts.probeMode;

  const live = await fetchStatus(CFG.controlPort, 1200);
  if (live) {
    const res = await httpJsonRequest(CFG.controlPort, 'POST', '/api/ports', payload);
    if (!res.ok) {
      console.error(`✘ 添加端口失败: ${res.error}`);
      process.exitCode = 1;
      return;
    }
    const r = res.body.port;
    console.log(`✔ 已新增端口映射: ${CFG.bind}:${r.local} -> ${CFG.host || '(待配置主机)'}:${r.remote} (${r.probeMode.toUpperCase()}${r.label ? ' / ' + r.label : ''})${res.body.restarting ? '，正在热重载 SSH 隧道' : ''}。`);
    return;
  }

  configuredForwards = normalizeForwards(CFG);
  const rule = validateForwardInput(payload, CFG);
  if (configuredForwards.some((f) => f.local === rule.local)) {
    console.error(`✘ 本地端口 ${rule.local} 已存在。`);
    process.exitCode = 1;
    return;
  }
  configuredForwards.push(rule);
  saveConfigPorts();
  console.log(`✔ 已写入配置 ${CFG.file}: ${CFG.bind}:${rule.local} -> ${CFG.host || '(待配置主机)'}:${rule.remote}（守护进程未运行，下次启动时生效）`);
}

async function cmdRemove(opts) {
  const portArg = opts._[1];
  if (!portArg) {
    console.error('用法: node tunnel.js remove <本地端口>');
    process.exitCode = 2;
    return;
  }
  const local = parsePortNumber(portArg, '本地端口');
  CFG = loadConfig(opts);

  const live = await fetchStatus(CFG.controlPort, 1200);
  if (live) {
    const res = await httpJsonRequest(CFG.controlPort, 'DELETE', `/api/ports/${local}`);
    if (!res.ok) {
      console.error(`✘ 移除端口失败: ${res.error}`);
      process.exitCode = 1;
      return;
    }
    console.log(`✔ 已移除端口映射: ${local}${res.body.restarting ? '，正在热重载 SSH 隧道' : ''}。`);
    return;
  }

  configuredForwards = normalizeForwards(CFG);
  const idx = configuredForwards.findIndex((f) => f.local === local);
  if (idx === -1) {
    console.error(`✘ 端口规则 ${local} 不存在。`);
    process.exitCode = 1;
    return;
  }
  configuredForwards.splice(idx, 1);
  saveConfigPorts();
  console.log(`✔ 已从配置 ${CFG.file} 移除端口 ${local}（守护进程未运行，下次启动时生效）。`);
}

async function cmdPorts(opts) {
  CFG = loadConfig(opts);
  const live = await fetchStatus(CFG.controlPort, 1200);
  const list = live
    ? (live.ports || [])
    : normalizeForwards(CFG).map((f) => ({
        local: f.local,
        remote: f.remote,
        remoteHost: f.host,
        probeMode: f.probeMode,
        label: f.label,
        enabled: f.enabled,
        listening: false,
      }));
  console.log(`\n已配置端口映射（共 ${list.length} 条，配置文件: ${CFG.file}）`);
  console.log('─'.repeat(66));
  if (list.length === 0) {
    console.log('  (空)');
  } else {
    for (const p of list) {
      const statusText = p.enabled === false ? '已暂停' : (live ? (p.listening ? '监听中' : '未监听') : '未启动');
      const labelText = p.label ? `  备注: ${p.label}` : '';
      const modeText = String(p.probeMode || 'http').toUpperCase();
      console.log(`  ${String(p.local).padEnd(6)} -> ${String((p.remoteHost || '127.0.0.1') + ':' + p.remote).padEnd(18)} [${modeText}]  ${statusText}${labelText}`);
    }
  }
  console.log('');
}

function cmdLogs(opts) {
  CFG = loadConfig(opts);
  const n = opts.lines || 50;
  try {
    const lines = fs.readFileSync(LOG_FILE, 'utf8').replace(/^\ufeff/, '')
      .split(/\r?\n/).filter(Boolean);
    console.log(`日志文件: ${LOG_FILE}（共 ${lines.length} 行，显示最近 ${Math.min(n, lines.length)} 行）\n`);
    console.log(lines.slice(-n).join('\n'));
  } catch (_) {
    console.log(`暂无日志文件: ${LOG_FILE}`);
  }
}

// ---------------------------------------------------------------- 入口与导出

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cmd = opts._[0] || (opts.help ? 'help' : 'status');

  if (opts.help || cmd === 'help') return printHelp();

  switch (cmd) {
    case 'run': return cmdRun(opts);
    case 'start': return cmdStart(opts);
    case 'open': return cmdOpen(opts);
    case 'stop': return cmdStop(opts);
    case 'status': return cmdStatus(opts);
    case 'check': return cmdCheck(opts);
    case 'restart': return cmdRestart(opts);
    case 'logs': return cmdLogs(opts);
    case 'add': return cmdAdd(opts);
    case 'remove':
    case 'rm':
    case 'del': return cmdRemove(opts);
    case 'ports': return cmdPorts(opts);
    default:
      console.error(`未知命令: ${cmd}\n`);
      printHelp();
      process.exitCode = 2;
  }
}

module.exports = {
  DEFAULTS,
  parsePortNumber,
  validateHost,
  validateBind,
  validateForwardInput,
  normalizeForwards,
  serializeForwardsForConfig,
  parseSshConfigHosts,
  parseWinNetstatListeners,
  parseLsofListeners,
  parseMacNetstatListeners,
  parseLinuxSsListeners,
  parseLinuxNetstatListeners,
  parseWinNetstatOccupants,
  parseLsofOccupants,
  parseLinuxSsOccupants,
  listenerUsable,
};

if (require.main === module) {
  main().catch((e) => {
    console.error(`运行失败: ${e && e.stack ? e.stack : e}`);
    process.exitCode = 1;
  });
}
