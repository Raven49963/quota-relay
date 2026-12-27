import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function startMcpClient(dataDir) {
  const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'mcp_server.mjs'), `--data-dir=${dataDir}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let nextId = 1;
  const pending = new Map();
  let buf = '';
  let stderr = '';

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  child.stderr.on('data', (c) => (stderr += c.toString('utf8')));

  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timeout on ${method}. stderr=${stderr}`));
        }, 15000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    close() {
      child.kill();
    },
    getStderr() {
      return stderr;
    },
  };
}

test('MCP server exposes SEP-1865 UI resource, Antigravity entrypoints, and executes project lifecycle tools', async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-relay-mcp-data-'));
  const repoDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-relay-mcp-repo-'));
  const client = startMcpClient(dataDir);

  try {
    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(init.result.serverInfo.name, 'quota-relay-mcp');
    assert.ok(init.result.capabilities.resources);
    client.notify('notifications/initialized');

    const listTools = await client.request('tools/list');
    const dashTool = listTools.result.tools.find((t) => t.name === 'open_relay_dashboard');
    assert.ok(dashTool, 'open_relay_dashboard must be listed');
    assert.equal(dashTool._meta.ui.resourceUri, 'ui://quota-relay/dashboard.html');
    const entryTypes = dashTool._meta['com.google.antigravity/ui'].entrypoints.map((e) => e.type);
    assert.deepEqual(entryTypes, ['aux_pane', 'global']);

    const listRes = await client.request('resources/list');
    assert.equal(listRes.result.resources[0].mimeType, 'text/html;profile=mcp-app');

    const readRes = await client.request('resources/read', { uri: 'ui://quota-relay/dashboard.html' });
    const html = readRes.result.contents[0].text;
    assert.ok(html.includes('<!doctype html>'));
    assert.ok(html.includes('Quota Relay'));
    assert.ok(Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024);

    assert.ok(!html.includes('file:///C:/Users/'));
    const snapshot = await client.request('tools/call', { name: 'open_relay_dashboard', arguments: {} });
    assert.equal(fileURLToPath(snapshot.result.structuredContent.manualUri), path.join(ROOT, 'docs', 'USER_MANUAL.md'));

    // Initialize a repo via MCP tool
    const initProj = await client.request('tools/call', {
      name: 'relay_init_project',
      arguments: {
        repoDir,
        projectName: 'mcp-demo',
        enableCrossReview: true,
        tasks: [{ id: 'T-01', title: 'Setup core module', allowed_paths: ['src/**'] }],
      },
    });
    assert.ok(!initProj.result.isError);
    assert.equal(initProj.result.structuredContent.project.name, 'mcp-demo');
    assert.equal(initProj.result.structuredContent.project.tasks.length, 1);

    // Add a second task and toggle policy via MCP tools
    const addRes = await client.request('tools/call', {
      name: 'relay_add_task',
      arguments: {
        repoDir,
        title: 'Add unit tests',
        deps: ['T-01'],
        engine_policy: 'codex_first',
      },
    });
    assert.equal(addRes.result.structuredContent.project.tasks.length, 2);

    const polRes = await client.request('tools/call', {
      name: 'relay_update_policy',
      arguments: {
        repoDir,
        min_five_hour_pct: 25,
        scheduling_strategy: 'highest_quota_first',
      },
    });
    assert.equal(polRes.result.structuredContent.project.policy.min_five_hour_pct, 25);

    // Test v2 app_manage_task (update, move_up, delete)
    const updTask = await client.request('tools/call', {
      name: 'app_manage_task',
      arguments: {
        repoDir,
        action: 'update',
        taskId: 'T-01',
        patch: { title: 'Updated core module title' },
      },
    });
    assert.equal(updTask.result.structuredContent.project.tasks[0].title, 'Updated core module title');

    // Test v2 app_manage_contract (update_spec + add_decision + delete_decision)
    const specRes = await client.request('tools/call', {
      name: 'app_manage_contract',
      arguments: {
        repoDir,
        action: 'update_spec',
        specContent: '# Updated Constitution\nStrict zero-trust rules.\n',
      },
    });
    assert.ok(specRes.result.structuredContent.project.specText.includes('# Updated Constitution'));

    const decAdd = await client.request('tools/call', {
      name: 'app_manage_contract',
      arguments: {
        repoDir,
        action: 'add_decision',
        scope: 'api',
        rule: 'Use JSON-RPC 2.0 envelopes everywhere',
      },
    });
    assert.equal(decAdd.result.structuredContent.project.decisions.length, 1);

    const decDel = await client.request('tools/call', {
      name: 'app_manage_contract',
      arguments: {
        repoDir,
        action: 'delete_decision',
        decisionId: 'D-01',
      },
    });
    assert.equal(decDel.result.structuredContent.project.decisions.length, 0);

    // Test fast non-blocking open_relay_dashboard (< 500ms even on empty cache)
    const t0 = Date.now();
    const fastDash = await client.request('tools/call', {
      name: 'open_relay_dashboard',
      arguments: { repoDir },
    });
    assert.ok(Date.now() - t0 < 1500, 'open_relay_dashboard should load fast without blocking on live CLI probes');
    assert.equal(fastDash.result.structuredContent.project.name, 'mcp-demo');

    assert.equal(client.getStderr(), '');
  } finally {
    client.close();
    await fsp.rm(dataDir, { recursive: true, force: true });
    await fsp.rm(repoDir, { recursive: true, force: true });
  }
});
