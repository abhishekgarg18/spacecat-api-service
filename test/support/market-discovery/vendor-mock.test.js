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
import {
  MOCK_EVENT_SENTIMENT, MOCK_MENTIONS, MOCK_PROJECT_EVENTS, startBrand24Mock,
} from '../../it/shared/helpers/market-discovery-mock.js';

describe('Market Discovery vendor mock', () => {
  let mock;

  beforeEach(async () => {
    mock = await startBrand24Mock(0, { projectId: '7', apiKey: 'test-key' });
  });

  afterEach(async () => {
    await mock.stop();
  });

  const getMentions = async (query = '') => {
    const response = await fetch(`${mock.baseUrl}/api-data/v1/project/7/mentions${query}`, {
      headers: { 'X-Api-Key': 'test-key' },
    });
    expect(response.status).to.equal(200);
    return (await response.json()).data;
  };

  it('returns only the requested domain and terminates the filtered page', async () => {
    const body = await getMentions('?domains=example-review.com');

    expect(body.results.map((row) => row.host)).to.deep.equal(['example-review.com']);
    expect(body.has_more_mentions).to.equal(false);
    expect(body.cursor).to.equal('');
    expect(mock.lastRequest().query).to.deep.equal({ domains: 'example-review.com' });
  });

  it('returns no sources for a domain outside the fixture', async () => {
    const body = await getMentions('?domains=missing.example.com');

    expect(body.results).to.deep.equal([]);
    expect(body.has_more_mentions).to.equal(false);
  });

  it('preserves the unfiltered mentions fixture', async () => {
    expect(await getMentions()).to.deep.equal(MOCK_MENTIONS);
  });

  it('serves event-sentiment for the project event, matchable by description', async () => {
    const response = await fetch(`${mock.baseUrl}/api-data/v1/project/7/event-sentiment?event_date=2026-01-14`, {
      headers: { 'X-Api-Key': 'test-key' },
    });
    expect(response.status).to.equal(200);
    expect((await response.json()).data).to.deep.equal(MOCK_EVENT_SENTIMENT);
    expect(mock.lastRequest().query).to.deep.equal({ event_date: '2026-01-14' });
    // The IT suite pairs the two by description, so the fixtures must stay in step.
    expect(MOCK_EVENT_SENTIMENT.event_date).to.equal(MOCK_PROJECT_EVENTS.anomalies[0].anomaly_date);
    expect(MOCK_EVENT_SENTIMENT.events[0].description)
      .to.equal(MOCK_PROJECT_EVENTS.anomalies[0].description);
  });
});
