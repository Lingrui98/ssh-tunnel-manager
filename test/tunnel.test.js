'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');

const tunnel = require('../tunnel.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const TUNNEL_JS = path.join(REPO_ROOT, 'tunnel.js');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function httpReq(port, method, reqPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const raw = bodyObj !== undefined ? JSON.stringify(bodyObj) : null;
    const headers = raw
      ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) }
      : {};
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) { json = null; }
        resolve({ status: res.statusCode, text: data, json });
      });
    });
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}

// ------------------------------------------------------------------ 跨平台解析器单测

test('parseWinNetstatListeners parses IPv4 and IPv6 LISTENING sockets', () => {
  const sample = [
    'Active Connections',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       1234',
    '  TCP    [::1]:9000             [::]:0                 LISTENING       5678',
    '  TCP    127.0.0.1:50000        127.0.0.1:8080         ESTABLISHED     4321',
  ].join('\r\n');

  const map = tunnel.parseWinNetstatListeners(sample);
  assert.equal(map.size, 2);
  assert.deepEqual(Array.from(map.get(8080)), [1234]);
  assert.deepEqual(Array.from(map.get(9000)), [5678]);
});

test('parseWinNetstatOccupants captures states and PIDs across IPv4/IPv6', () => {
  const sample = [
    '  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       1234',
    '  TCP    127.0.0.1:8080         127.0.0.1:51000        ESTABLISHED     4321',
    '  TCP    [::1]:9000             [::1]:52000            TIME_WAIT       0',
  ].join('\r\n');

  const map = tunnel.parseWinNetstatOccupants(sample);
  const rec8080 = map.get(8080);
  assert.ok(rec8080.states.has('LISTENING'));
  assert.ok(rec8080.states.has('ESTABLISHED'));
  assert.deepEqual(Array.from(rec8080.pids), [1234, 4321]);
  assert.equal(rec8080.alivePid, 4321);

  const rec9000 = map.get(9000);
  assert.equal(rec9000.pids.size, 0);
  assert.ok(rec9000.states.has('TIME_WAIT'));
});

test('parseLinuxSsListeners parses PIDs and marks root/unreadable PIDs as -1', () => {
  const sample = [
    'State   Recv-Q Send-Q Local Address:Port  Peer Address:Port Process',
    'LISTEN  0      128    127.0.0.1:8080      0.0.0.0:*         users:(("ssh",pid=2222,fd=5))',
    'LISTEN  0      128    [::1]:9000          [::]:*            users:(("node",pid=3333,fd=12))',
    'LISTEN  0      128    0.0.0.0:22          0.0.0.0:*',
  ].join('\n');

  const map = tunnel.parseLinuxSsListeners(sample);
  assert.deepEqual(Array.from(map.get(8080)), [2222]);
  assert.deepEqual(Array.from(map.get(9000)), [3333]);
  assert.deepEqual(Array.from(map.get(22)), [-1]);
});

test('parseLinuxSsOccupants extracts process names, PIDs, and root-owned sockets', () => {
  const sample = [
    'State      Recv-Q Send-Q Local Address:Port  Peer Address:Port Process',
    'LISTEN     0      128    127.0.0.1:8080      0.0.0.0:*         users:(("nginx",pid=111,fd=6))',
    'ESTAB      0      0      127.0.0.1:8080      127.0.0.1:41000   users:(("curl",pid=222,fd=3))',
    'LISTEN     0      128    127.0.0.1:443       0.0.0.0:*',
  ].join('\n');

  const map = tunnel.parseLinuxSsOccupants(sample);
  const rec8080 = map.get(8080);
  assert.ok(rec8080.states.has('LISTEN'));
  assert.ok(rec8080.states.has('ESTAB'));
  assert.equal(rec8080.names.get(111), 'nginx');
  assert.equal(rec8080.names.get(222), 'curl');

  const rec443 = map.get(443);
  assert.equal(rec443.pids.size, 0);
  assert.ok(rec443.states.has('LISTEN'));
});

test('parseLinuxNetstatListeners parses netstat -ltnp output', () => {
  const sample = [
    'Active Internet connections (only servers)',
    'Proto Recv-Q Send-Q Local Address           Foreign Address         State       PID/Program name',
    'tcp        0      0 127.0.0.1:8080          0.0.0.0:*               LISTEN      1456/ssh',
    'tcp6       0      0 :::22                   :::*                    LISTEN      -',
  ].join('\n');

  const map = tunnel.parseLinuxNetstatListeners(sample);
  assert.deepEqual(Array.from(map.get(8080)), [1456]);
  assert.deepEqual(Array.from(map.get(22)), [-1]);
});

test('parseLsofListeners and parseLsofOccupants parse macOS/Linux lsof -F output', () => {
  const listenerOut = [
    'p4455',
    'n127.0.0.1:8080',
    'n[::1]:9000',
    'p7788',
    'n*:5432',
  ].join('\n');

  const lMap = tunnel.parseLsofListeners(listenerOut);
  assert.deepEqual(Array.from(lMap.get(8080)), [4455]);
  assert.deepEqual(Array.from(lMap.get(9000)), [4455]);
  assert.deepEqual(Array.from(lMap.get(5432)), [7788]);

  const occOut = [
    'p4455',
    'cssh',
    'f5',
    'n127.0.0.1:8080',
    'TST=LISTEN',
    'f6',
    'n127.0.0.1:8080->127.0.0.1:51234',
    'TST=ESTABLISHED',
  ].join('\n');

  const oMap = tunnel.parseLsofOccupants(occOut);
  const rec = oMap.get(8080);
  assert.equal(rec.alivePid, 4455);
  assert.equal(rec.names.get(4455), 'ssh');
  assert.ok(rec.states.has('LISTEN'));
  assert.ok(rec.states.has('ESTABLISHED'));
});

test('parseMacNetstatListeners handles macOS netstat -anv -p tcp output', () => {
  const sample = [
    'Active Internet connections (including servers)',
    'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)      rhiwat shiwat    pid   epid  state',
    'tcp4       0      0  127.0.0.1.8080         *.*                    LISTEN      131072 131072   3210      0 00102',
    'tcp46      0      0  *.9000                 *.*                    LISTEN      131072 131072   3210      0 00102',
  ].join('\n');

  const map = tunnel.parseMacNetstatListeners(sample);
  assert.deepEqual(Array.from(map.get(8080)), [3210]);
  assert.deepEqual(Array.from(map.get(9000)), [3210]);
});

test('listenerUsable handles own PID, foreign PID, and reliable vs unreliable fallback', () => {
  const map = new Map([
    [8080, new Set([500])],
    [9000, new Set([999])],
    [22, new Set([-1])],
  ]);

  assert.deepEqual(tunnel.listenerUsable({ map, pidReliable: true }, 8080, 500), { up: true, foreign: false, pid: 500 });
  assert.deepEqual(tunnel.listenerUsable({ map, pidReliable: true }, 9000, 500), { up: false, foreign: true, pid: 999 });
  assert.deepEqual(tunnel.listenerUsable({ map, pidReliable: true }, 22, 500), { up: false, foreign: true, pid: null });
  assert.deepEqual(tunnel.listenerUsable({ map, pidReliable: false }, 22, 500), { up: true, foreign: false, pid: null });
  assert.deepEqual(tunnel.listenerUsable({ map, pidReliable: true }, 1234, 500), { up: false, foreign: false, pid: null });
});

// ------------------------------------------------------------------ SSH Config 与校验单测

test('parseSshConfigHosts extracts aliases, handles Host=, strips comments and wildcards', () => {
  const cfg = [
    '# Sample SSH config',
    'Host *',
    '  ServerAliveInterval 60',
    '',
    'Host dev-box dev-alias # primary dev server',
    '  HostName 10.0.0.10',
    '',
    'Host=prod-bastion !excluded *.internal ?-box',
    '  User deploy',
    '',
    'Host dev-box',
  ].join('\n');

  assert.deepEqual(tunnel.parseSshConfigHosts(cfg), ['dev-box', 'dev-alias', 'prod-bastion']);
});

test('validateHost and validateBind reject unsafe inputs', () => {
  assert.equal(tunnel.validateHost('my-server'), 'my-server');
  assert.equal(tunnel.validateHost('user@example.com'), 'user@example.com');
  assert.throws(() => tunnel.validateHost(''), /不能为空/);
  assert.throws(() => tunnel.validateHost('-oProxyCommand=calc'), /格式无效/);
  assert.throws(() => tunnel.validateHost('host with spaces'), /格式无效/);

  assert.equal(tunnel.validateBind('127.0.0.1'), '127.0.0.1');
  assert.equal(tunnel.validateBind('0.0.0.0'), '0.0.0.0');
  assert.throws(() => tunnel.validateBind('-bad'), /格式无效/);
});

test('validateForwardInput, normalizeForwards, and serializeForwardsForConfig', () => {
  const cfg = { controlPort: 47654, probeMode: 'http', ports: [] };
  assert.deepEqual(tunnel.normalizeForwards(cfg), []);

  const r1 = tunnel.validateForwardInput(8080, cfg);
  assert.deepEqual(r1, { local: 8080, remote: 8080, host: '127.0.0.1', probeMode: 'http', label: '', enabled: true });

  const r2 = tunnel.validateForwardInput('15432:5432', cfg);
  assert.deepEqual(r2, { local: 15432, remote: 5432, host: '127.0.0.1', probeMode: 'http', label: '', enabled: true });

  assert.throws(() => tunnel.validateForwardInput({ local: 47654 }, cfg), /控制端口/);
  assert.throws(() => tunnel.validateForwardInput({ local: 8080, host: '-oProxyCommand=x' }, cfg), /远端地址/);
  assert.throws(() => tunnel.normalizeForwards({ controlPort: 47654, ports: [8080, 8080] }), /重复/);

  const serialized = tunnel.serializeForwardsForConfig([
    r1,
    { local: 15432, remote: 5432, host: '127.0.0.1', probeMode: 'tcp', label: 'DB', enabled: false },
  ], cfg);
  assert.deepEqual(serialized, [
    8080,
    { local: 15432, remote: 5432, probeMode: 'tcp', label: 'DB', enabled: false },
  ]);
});

// ------------------------------------------------------------------ HTTP API 集成测试

test('HTTP control server lifecycle, unconfigured state, config & port CRUD persistence', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-tunnel-test-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  const controlPort = await getFreePort();

  const child = spawn(process.execPath, [
    TUNNEL_JS, 'run',
    '--config', cfgPath,
    '--control-port', String(controlPort),
  ], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stderrBuf = '';
  child.stderr.on('data', (c) => { stderrBuf += String(c); });

  const waitUntilReady = async () => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`Daemon exited early (${child.exitCode}): ${stderrBuf}`);
      }
      try {
        const res = await httpReq(controlPort, 'GET', '/status');
        if (res.status === 200) return res.json;
      } catch (_) { /* retry */ }
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error('Timed out waiting for control server');
  };

  try {
    const initial = await waitUntilReady();
    assert.equal(initial.tunnel.status, 'unconfigured');
    assert.equal(initial.ports.length, 0);

    const htmlRes = await httpReq(controlPort, 'GET', '/');
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes('SSH 端口隧道'));

    const sshHostsRes = await httpReq(controlPort, 'GET', '/api/ssh-hosts');
    assert.equal(sshHostsRes.status, 200);
    assert.ok(Array.isArray(sshHostsRes.json.hosts));

    const badHost = await httpReq(controlPort, 'PATCH', '/api/config', { host: '-oProxyCommand=bad' });
    assert.equal(badHost.status, 400);

    const cfgRes = await httpReq(controlPort, 'PATCH', '/api/config', { host: 'demo-host', bind: '127.0.0.1' });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.json.status.tunnel.status, 'idle');
    const savedCfg1 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(savedCfg1.host, 'demo-host');

    const ctrlConflict = await httpReq(controlPort, 'POST', '/api/ports', { local: controlPort, enabled: false });
    assert.equal(ctrlConflict.status, 400);

    const addRes = await httpReq(controlPort, 'POST', '/api/ports', {
      local: 18080,
      remote: 8080,
      probeMode: 'tcp',
      label: 'Demo App',
      enabled: false,
    });
    assert.equal(addRes.status, 201);
    assert.equal(addRes.json.ok, true);

    const dupRes = await httpReq(controlPort, 'POST', '/api/ports', { local: 18080, enabled: false });
    assert.equal(dupRes.status, 409);

    const patchRes = await httpReq(controlPort, 'PATCH', '/api/ports/18080', { label: 'Updated Label' });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.port.label, 'Updated Label');

    const putRes = await httpReq(controlPort, 'PUT', '/api/ports/18080', {
      local: 18081,
      remote: 8080,
      probeMode: 'http',
      label: 'Renamed',
      enabled: false,
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.json.port.local, 18081);

    const savedCfg2 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(savedCfg2.ports.length, 1);
    assert.equal(savedCfg2.ports[0].local, 18081);
    assert.equal(savedCfg2.ports[0].label, 'Renamed');

    const delRes = await httpReq(controlPort, 'DELETE', '/api/ports/18081');
    assert.equal(delRes.status, 200);
    const savedCfg3 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.deepEqual(savedCfg3.ports, []);

    const stopRes = await httpReq(controlPort, 'POST', '/stop');
    assert.equal(stopRes.status, 200);

    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(() => { try { child.kill(); } catch (_) {} resolve(); }, 4000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  } finally {
    if (child.exitCode === null) {
      try { child.kill(); } catch (_) {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
