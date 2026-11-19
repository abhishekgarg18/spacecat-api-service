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

import { expect } from 'chai';
import { createRequire } from 'node:module';
import sinon from 'sinon';
import {
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  ListObjectVersionsCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { llmoStrategy } from '@adobe-aem-sites/spacecat-shared-utils';
import { createDelegatedUserToken, createFacsSubjectToken } from '../auth.js';
import { createHttpClient } from '../http-client.js';
import {
  FACS_LLMO_CONFIGURE_ONLY_SUBJECT, // llmo/can_configure on BRAND_1 (anchored to SITE_1)
  FACS_LLMO_VIEWER_SUBJECT, // llmo/can_view on BRAND_1
  SITE_1_ID, // ORG_1, LLMO-enabled — the caller's own site; delegated to ORG_3 for LLMO
  SITE_3_ID, // ORG_2, LLMO-enabled — another tenant's site
  TRIAL_USER_2_EMAIL,
} from '../seed-ids.js';

// FACS owns a separately pinned LaunchDarkly dependency: stub the instance it actually uses,
// and the repository's own copy (see facs-list-reads.js).
const httpUtilsRequire = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
const { LaunchDarklyClient } = await import(httpUtilsRequire.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client'));
const { LaunchDarklyClient: RepoLaunchDarklyClient } = await import('@adobe-aem-sites/spacecat-shared-launchdarkly-client');

const BUCKET = 'spacecat-it-test';
const PATH = (siteId) => `/sites/${siteId}/llmo/strategy`;

const strategyFor = (name) => ({
  opportunities: [
    {
      id: 'opp-1', name: 'Improve page speed', description: 'Private description', category: 'Performance',
    },
  ],
  strategies: [
    {
      id: 'strategy-1',
      name,
      status: 'new',
      url: 'https://example.com/products',
      description: 'Private strategy',
      topic: 'Performance',
      opportunities: [{ opportunityId: 'opp-1', status: 'new', assignee: 'owner@example.com' }],
      createdAt: '2026-10-01T00:00:00.000Z',
    },
  ],
});

/**
 * VULN-40061: GET/PUT /sites/:siteId/llmo/strategy must reject a caller whose organization
 * does not own the site, before the strategy is read or written. Own-org members and
 * delegated callers keep read access; writing needs the LLMO capability for the site.
 *
 * @param {() => object} getHttpClient - Getter for the persona HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 * @param {{ getContext: () => {baseUrl: string, tokens: object},
 *   seedFacsFixture: () => Promise<void> }} options - Dev server context getter and the
 *   FACS bindings fixture (BRAND_1 viewer / configure-only subjects)
 */
export default function llmoStrategyTests(getHttpClient, resetData, {
  getContext, seedFacsFixture,
}) {
  describe('LLMO strategy tenant authorization (VULN-40061)', () => {
    let client;
    let priorVersioning;
    const ownKey = llmoStrategy.strategyPath(SITE_1_ID);
    const victimKey = llmoStrategy.strategyPath(SITE_3_ID);
    const ownStrategy = strategyFor('Own strategy');
    const victimStrategy = strategyFor('Victim strategy');
    const seededVersions = {};

    async function seed(key, body) {
      const res = await client.send(new PutObjectCommand({
        Bucket: BUCKET,
        Key: key,
        Body: JSON.stringify(body),
        ContentType: 'application/json',
      }));
      // Without a real version id, expectUnchanged() would compare undefined to undefined.
      expect(res.VersionId, `versioning not applied to ${key}`).to.be.a('string').and.not.equal('null');
      seededVersions[key] = res.VersionId;
    }

    // DeleteObject on a versioned bucket only adds a delete marker; remove every
    // version and marker so no strategy data outlives the suite.
    async function purgeAllVersions(key) {
      const listed = await client.send(new ListObjectVersionsCommand({
        Bucket: BUCKET, Prefix: key,
      }));
      const entries = [...(listed.Versions || []), ...(listed.DeleteMarkers || [])]
        .filter((entry) => entry.Key === key);
      await Promise.all(entries.map((entry) => client.send(new DeleteObjectCommand({
        Bucket: BUCKET, Key: key, VersionId: entry.VersionId,
      }))));
    }

    async function expectUnchanged(key, expected) {
      const stored = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
      expect(stored.VersionId).to.equal(seededVersions[key]);
      expect(JSON.parse(await stored.Body.transformToString())).to.deep.equal(expected);
    }

    /** A client for one token, sending `x-product: LLMO` on every request. */
    function clientFor(token) {
      const { baseUrl, tokens } = getContext();
      const { user } = createHttpClient(baseUrl, { ...tokens, user: token });
      const headers = { 'x-product': 'LLMO' };
      return {
        get: (path) => user.get(path, headers),
        put: (path, body) => user.put(path, body, headers),
      };
    }

    before(async () => {
      await resetData();
      await seedFacsFixture();
      client = new S3Client({
        region: 'us-east-1',
        endpoint: `http://localhost:${process.env.IT_MINIO_PORT || '9100'}`,
        forcePathStyle: true,
        credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
      });
      // writeStrategy requires a version ID, which MinIO only returns on a versioned bucket.
      priorVersioning = await client.send(new GetBucketVersioningCommand({ Bucket: BUCKET }));
      await client.send(new PutBucketVersioningCommand({
        Bucket: BUCKET,
        VersioningConfiguration: { Status: 'Enabled' },
      }));
    });

    beforeEach(async () => {
      await seed(ownKey, ownStrategy);
      await seed(victimKey, victimStrategy);
    });

    after(async () => {
      if (client && priorVersioning) {
        await purgeAllVersions(ownKey);
        await purgeAllVersions(victimKey);
        await client.send(new PutBucketVersioningCommand({
          Bucket: BUCKET,
          VersioningConfiguration: { Status: priorVersioning.Status || 'Suspended' },
        }));
        client.destroy();
      }
    });

    describe('own organization', () => {
      it('lets an LLMO administrator save and read back their own site strategy', async () => {
        const http = getHttpClient().llmoAdmin;
        const updated = strategyFor('Updated own strategy');

        const saved = await http.put(PATH(SITE_1_ID), updated);
        expect(saved.status).to.equal(200);

        const read = await http.get(PATH(SITE_1_ID));
        expect(read.status).to.equal(200);
        expect(read.body.version).to.equal(saved.body.version);
        expect(read.body.data.strategies[0].name).to.equal('Updated own strategy');
      });

      it('lets an ordinary own-org member read their site strategy', async () => {
        const res = await getHttpClient().trialUser.get(PATH(SITE_1_ID));

        expect(res.status).to.equal(200);
        expect(res.body.version).to.equal(seededVersions[ownKey]);
        expect(res.body.data.strategies[0].name).to.equal('Own strategy');
      });

      it('rejects an own-org member without the LLMO capability saving and leaves it unchanged', async () => {
        const res = await getHttpClient().trialUser.put(
          PATH(SITE_1_ID),
          strategyFor('Unauthorized edit'),
        );

        expect(res.status).to.equal(403);
        await expectUnchanged(ownKey, ownStrategy);
      });
    });

    describe('another organization', () => {
      it('rejects reading another organization\'s strategy', async () => {
        const res = await getHttpClient().llmoAdmin.get(PATH(SITE_3_ID));

        expect(res.status).to.equal(403);
        expect(JSON.stringify(res.body)).to.not.include('Victim strategy');
      });

      it('rejects reading a specific version of another organization\'s strategy', async () => {
        const res = await getHttpClient().llmoAdmin.get(
          `${PATH(SITE_3_ID)}?version=${encodeURIComponent(seededVersions[victimKey])}`,
        );

        expect(res.status).to.equal(403);
        expect(JSON.stringify(res.body)).to.not.include('Victim strategy');
      });

      it('rejects overwriting another organization\'s strategy and leaves it unchanged', async () => {
        const res = await getHttpClient().llmoAdmin.put(
          PATH(SITE_3_ID),
          strategyFor('Attacker strategy'),
        );

        expect(res.status).to.equal(403);
        await expectUnchanged(victimKey, victimStrategy);
      });
    });

    describe('delegated (agency) access', () => {
      // ORG_3 holds an active LLMO delegation on SITE_1 (seed-data/site-ims-org-accesses.js).
      // The same delegated LLMO admin can read but not write: the own-org admin claim must
      // not carry over to a delegated site.
      it('lets a delegated LLMO admin read the delegated site strategy', async () => {
        const token = await createDelegatedUserToken({ llmoAdministrator: true });

        const res = await clientFor(token).get(PATH(SITE_1_ID));

        expect(res.status).to.equal(200);
        expect(res.body.data.strategies[0].name).to.equal('Own strategy');
      });

      it('rejects a delegated LLMO admin saving and leaves the strategy unchanged', async () => {
        const token = await createDelegatedUserToken({ llmoAdministrator: true });

        const res = await clientFor(token).put(PATH(SITE_1_ID), strategyFor('Agency edit'));

        expect(res.status).to.equal(403);
        await expectUnchanged(ownKey, ownStrategy);
      });
    });

    describe('FACS-enrolled organization', () => {
      let sandbox;
      let environment;

      beforeEach(() => {
        sandbox = sinon.createSandbox();
        const overrides = { FACS_EXCEPTION_INTERNAL_ORGS: '' };
        environment = Object.fromEntries(
          Object.keys(overrides).map((key) => [key, process.env[key]]),
        );
        Object.assign(process.env, overrides);
        const flag = sandbox.stub().resolves(true);
        // `init` is part of the client contract the wrapper may call before it evaluates the flag.
        const ldClient = { init: sandbox.stub().resolves(), isFlagEnabledForIMSOrg: flag };
        sandbox.stub(LaunchDarklyClient, 'createFrom').returns(ldClient);
        if (RepoLaunchDarklyClient !== LaunchDarklyClient) {
          sandbox.stub(RepoLaunchDarklyClient, 'createFrom').returns(ldClient);
        }
      });

      afterEach(() => {
        sandbox.restore();
        Object.entries(environment).forEach(([key, value]) => {
          if (value === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        });
      });

      // PUT keeps the legacy LLMO administrator gate: hasLlmoCapabilityForSite() admits FACS
      // sessions the wrapper left undecided (LLMO-8807). Until that helper fails closed, a FACS
      // capability without the legacy claim must not be enough to save.
      it('rejects a subject holding llmo/can_configure without the legacy LLMO admin claim', async () => {
        const token = await createFacsSubjectToken({
          sub: FACS_LLMO_CONFIGURE_ONLY_SUBJECT, trialEmail: TRIAL_USER_2_EMAIL, facsEnabled: true,
        });

        const res = await clientFor(token).put(PATH(SITE_1_ID), strategyFor('Configured edit'));

        expect(res.status).to.equal(403);
        await expectUnchanged(ownKey, ownStrategy);
      });

      it('rejects a subject holding only llmo/can_view saving and leaves it unchanged', async () => {
        const token = await createFacsSubjectToken({
          sub: FACS_LLMO_VIEWER_SUBJECT, trialEmail: TRIAL_USER_2_EMAIL, facsEnabled: true,
        });

        const res = await clientFor(token).put(PATH(SITE_1_ID), strategyFor('Viewer edit'));

        expect(res.status).to.equal(403);
        await expectUnchanged(ownKey, ownStrategy);
      });
    });

    describe('atomic strategy goal default (LLMO-10212)', () => {
      // Atomic strategies created before LLMO-10212 have no goalType in S3. GET returns
      // goalType citations for them without writing the stored object.
      const legacyStrategies = {
        opportunities: [],
        strategies: [
          {
            id: 'strategy-atomic',
            type: 'atomic',
            experimentId: '11111111-1111-4111-8111-111111111111',
            name: 'Atomic strategy',
            status: 'in_progress',
            url: 'https://example.com/products',
            description: 'Edge-deploy experiment',
            topic: 'Performance',
            opportunities: [],
            createdAt: '2026-10-01T00:00:00.000Z',
          },
          {
            id: 'strategy-evolving',
            name: 'Evolving strategy',
            status: 'new',
            url: 'https://example.com/products',
            description: 'Evolving strategy',
            topic: 'Performance',
            opportunities: [],
            createdAt: '2026-10-01T00:00:00.000Z',
          },
        ],
      };
      const strategyById = (res, id) => res.body.data.strategies.find((s) => s.id === id);

      beforeEach(async () => {
        await seed(ownKey, legacyStrategies);
      });

      it('returns goalType citations on an Atomic strategy without one and leaves it unchanged', async () => {
        const res = await getHttpClient().llmoAdmin.get(PATH(SITE_1_ID));

        expect(res.status).to.equal(200);
        expect(res.body.version).to.equal(seededVersions[ownKey]);
        expect(strategyById(res, 'strategy-atomic').goalType).to.equal('citations');
        expect(strategyById(res, 'strategy-evolving')).to.not.have.property('goalType');
        await expectUnchanged(ownKey, legacyStrategies);
      });

      it('returns goalType citations when reading an older version and leaves it unchanged', async () => {
        const legacyVersion = seededVersions[ownKey];
        await seed(ownKey, ownStrategy);

        const res = await getHttpClient().llmoAdmin.get(
          `${PATH(SITE_1_ID)}?version=${encodeURIComponent(legacyVersion)}`,
        );

        expect(res.status).to.equal(200);
        expect(res.body.version).to.equal(legacyVersion);
        expect(strategyById(res, 'strategy-atomic').goalType).to.equal('citations');
        expect(strategyById(res, 'strategy-evolving')).to.not.have.property('goalType');
        await expectUnchanged(ownKey, ownStrategy);
      });
    });
  });
}
