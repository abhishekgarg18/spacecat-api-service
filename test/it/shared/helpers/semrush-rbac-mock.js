/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

const TOKEN_PATH = '/apis/v4-raw/auth/v0/oauth2/access_token';
const MEMBERS_PATH = '/apis/v4/entsol/user-manager/v0/workspaces/';

function createTestCertificate() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'semrush-rbac-mock-'));
  const keyPath = path.join(directory, 'key.pem');
  const certPath = path.join(directory, 'cert.pem');
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath,
      '-out', certPath,
      '-days', '1',
      '-subj', '/CN=localhost',
    ], { stdio: 'ignore' });
    return {
      directory,
      key: readFileSync(keyPath),
      cert: readFileSync(certPath),
    };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

export function trustSemrushRbacMock(sandbox) {
  const tlsConnect = tls.connect.bind(tls);
  const port = Number(process.env.IT_SEMRUSH_RBAC_PORT || 8446);
  sandbox.stub(tls, 'connect').callsFake((...args) => {
    const [optionsOrPort, host, options] = args;
    const isLocalMock = (optionsOrPort?.host === 'localhost'
      || optionsOrPort?.hostname === 'localhost')
      && Number(optionsOrPort?.port) === port;
    const isLegacyLocalMock = (typeof optionsOrPort === 'number' || typeof optionsOrPort === 'string')
      && Number(optionsOrPort) === port && host === 'localhost';
    if (isLocalMock) {
      return tlsConnect({ ...optionsOrPort, rejectUnauthorized: false }, ...args.slice(1));
    }
    if (isLegacyLocalMock) {
      return tlsConnect(
        optionsOrPort,
        host,
        { ...options, rejectUnauthorized: false },
        ...args.slice(3),
      );
    }
    return tlsConnect(...args);
  });
}

/**
 * Starts a local HTTPS mock for the shared Semrush RBAC client.
 *
 * @returns {Promise<{reset: () => void, failNextMemberOperation: (status: number) => void,
 *  requests: object[], close: () => Promise<void>}>}
 */
export async function startSemrushRbacMock() {
  const requests = [];
  const membersByWorkspace = new Map();
  const inheritedAdminsByWorkspace = new Map();
  let nextMemberOperationStatus;
  const certificate = createTestCertificate();
  const server = createServer({
    key: certificate.key,
    cert: certificate.cert,
  }, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    const body = chunks.length ? Buffer.concat(chunks).toString() : '';
    const url = new URL(request.url, 'https://localhost');

    if (url.pathname === TOKEN_PATH && request.method === 'POST') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        access_token: 'it-semrush-rbac-token',
        token_type: 'Bearer',
        expires_in: 3600,
      }));
      return;
    }

    if (!url.pathname.startsWith(MEMBERS_PATH)) {
      response.writeHead(404).end();
      return;
    }

    const [, encodedWorkspaceId, resource] = url.pathname.slice(MEMBERS_PATH.length - 1).split('/');
    const workspaceId = decodeURIComponent(encodedWorkspaceId ?? '');
    const workspaceMembers = membersByWorkspace.get(workspaceId) ?? new Map();
    const parsedBody = body ? JSON.parse(body) : undefined;
    requests.push({
      method: request.method,
      pathname: url.pathname,
      search: url.search,
      body: parsedBody,
      authorization: request.headers.authorization,
    });

    if (nextMemberOperationStatus) {
      const { status } = nextMemberOperationStatus;
      nextMemberOperationStatus = undefined;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'Synthetic Semrush RBAC failure' }));
      return;
    }

    if (resource !== 'members' && resource !== 'role') {
      response.writeHead(404).end();
      return;
    }

    const sendJson = (status, data) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(data));
    };

    if (resource === 'members' && request.method === 'POST') {
      const existing = parsedBody.members.some((email) => workspaceMembers.has(email));
      if (existing) {
        sendJson(409, { error: 'Member already exists' });
        return;
      }
      parsedBody.members.forEach((email) => workspaceMembers.set(email, parsedBody.role));
      membersByWorkspace.set(workspaceId, workspaceMembers);
      sendJson(201, { added: parsedBody.members });
      return;
    }

    if (resource === 'role' && request.method === 'GET') {
      const email = url.searchParams.get('email');
      const role = inheritedAdminsByWorkspace.get(workspaceId)?.has(email)
        ? 'role/workspace/admin' : workspaceMembers.get(email);
      if (!role) {
        sendJson(200, { meta: { success: true, status_code: 200 }, data: { role: null } });
        return;
      }
      sendJson(200, { meta: { success: true, status_code: 200 }, data: { role } });
      return;
    }

    if (resource === 'members' && request.method === 'GET') {
      const items = [...workspaceMembers].map(([email, role]) => ({ email, role }));
      sendJson(200, {
        meta: { success: true, status_code: 200 },
        data: { page: 1, total: items.length, items },
      });
      return;
    }

    if (resource === 'members' && request.method === 'PATCH') {
      workspaceMembers.set(parsedBody.member, parsedBody.role);
      membersByWorkspace.set(workspaceId, workspaceMembers);
      sendJson(200, { updated: parsedBody.member });
      return;
    }

    if (resource === 'members' && request.method === 'DELETE') {
      parsedBody.members.forEach((email) => workspaceMembers.delete(email));
      response.writeHead(204).end();
      return;
    }

    response.writeHead(405).end();
  });

  const port = Number(process.env.IT_SEMRUSH_RBAC_PORT ?? 8446);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, 'localhost', resolve);
    });
  } catch (error) {
    rmSync(certificate.directory, { recursive: true, force: true });
    throw error;
  }

  return {
    requests,
    seedInheritedAdmin(workspaceId, email) {
      const admins = inheritedAdminsByWorkspace.get(workspaceId) ?? new Set();
      admins.add(email);
      inheritedAdminsByWorkspace.set(workspaceId, admins);
    },
    seedMember(workspaceId, email, role) {
      const workspaceMembers = membersByWorkspace.get(workspaceId) ?? new Map();
      workspaceMembers.set(email, role);
      membersByWorkspace.set(workspaceId, workspaceMembers);
    },
    reset() {
      requests.length = 0;
      membersByWorkspace.clear();
      inheritedAdminsByWorkspace.clear();
      nextMemberOperationStatus = undefined;
    },
    failNextMemberOperation(status) {
      nextMemberOperationStatus = { status };
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => {
          rmSync(certificate.directory, { recursive: true, force: true });
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    },
  };
}
