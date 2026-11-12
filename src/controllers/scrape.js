/*
 * Copyright 2025 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import {
  found,
  notFound,
  forbidden,
  badRequest,
  ok,
  internalServerError,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { composeBaseURL, isNonEmptyObject, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { buildS3Prefix, ErrorWithStatusCode } from '../support/utils.js';
import AccessControlUtil from '../support/access-control-util.js';
import { retryableUnavailableResponse } from '../support/public-fetch.js';

// Short-lived: callers follow the redirect immediately (LLMO-8475).
const PRE_SIGNED_URL_TTL_SECONDS = 15 * 60;

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

// Results of jobs created through the scrape job API: content-scraper writes them
// under the scrape job id (`scrapes/{jobId}/…`, prerender `prerender/scrapes/{jobId}/…`),
// not the site id.
const JOB_KEYED_ARTIFACT = new RegExp(`^(prerender/)?scrapes/(${UUID_PATTERN})/.+`);

// The prerender audit writes this per site, under the site's own id, recording the
// scrape job that produced each page's artifacts. Only workers write it.
const prerenderStatusKey = (siteId) => `prerender/scrapes/${siteId}/status.json`;

// Key families bound to a site by an exact, slash-terminated site segment.
const siteKeyPrefixes = (siteId) => [
  `scrapes/${siteId}/`,
  `imports/${siteId}/`,
  `accessibility/${siteId}/`,
  `prerender/scrapes/${siteId}/`,
];

// The base URL a scrape job of this site carries, derived the way the scrape client
// derives it (`composeBaseURL` of the first URL's host). Null for an invalid site URL.
function scrapeBaseURLOf(site) {
  try {
    return composeBaseURL(new URL(site.getBaseURL()).host);
  } catch {
    return null;
  }
}

// Rejects keys a template could misread: control characters, backslashes, empty or
// dot segments, and over-long keys.
function isWellFormedKey(key) {
  return typeof key === 'string'
    && key.length <= 1024
    && !/[\p{Cc}\\]/u.test(key)
    && key.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

// Strips CR/LF/control chars and caps length to prevent log-line injection/forging.
function sanitizeForLog(value) {
  return String(value).replace(/[\r\n\t\p{Cc}]/gu, ' ').slice(0, 500);
}

/**
 * Scrape Controller provides functionality to handle scrape operations.
 * @param {object} ctx - Context object containing required services and configuration.
 * @param {object} ctx.s3 - S3 service containing client and utilities.
 * @param {object} ctx.s3.s3Client - The S3 client instance.
 * @param {function} ctx.s3.getSignedUrl - The function to generate pre-signed URLs.
 * @param {object} ctx.s3.GetObjectCommand - The S3 GetObjectCommand constructor.
 * @param {object} ctx.s3.HeadObjectCommand - The S3 HeadObjectCommand constructor.
 * @param {object} ctx.log - The logger instance.
 * @param {object} ctx.env - Environment configuration.
 * @param {string} ctx.env.S3_SCRAPER_BUCKET - The S3 bucket name.
 * @returns {object} The scrape controller object.
 */
function ScrapeController(ctx) {
  if (!isNonEmptyObject(ctx)) {
    throw new Error('Context required');
  }

  const {
    dataAccess,
    s3,
    log,
    env,
  } = ctx;

  const {
    s3Client, getSignedUrl, GetObjectCommand, HeadObjectCommand,
  } = s3;
  const { S3_SCRAPER_BUCKET: bucketName } = env;
  const { Site, ScrapeJob } = dataAccess;
  const accessControlUtil = AccessControlUtil.fromContext(ctx);

  // Scrape job ids the prerender audit recorded for this site.
  // - `{ ids }`: the recorded ids; empty when the status is missing or malformed
  //   (denies, fails closed).
  // - `{ unavailable: true }`: the status could not be fetched (throttling, 5xx,
  //   access denied); the caller answers with a retryable 503, which also fails closed.
  // Bridge until scrape jobs record a server-resolved owner site (spacecat-shared
  // follow-up); remove it then. The object grows with the site's page count; it is
  // read only for job-keyed prerender downloads by site members.
  async function prerenderJobIdsOf(siteId) {
    let response;
    try {
      response = await s3Client.send(new GetObjectCommand({
        Bucket: bucketName,
        Key: prerenderStatusKey(siteId),
      }));
    } catch (err) {
      if (err.name === 'NoSuchKey') {
        return { ids: new Set() };
      }
      log.warn(`Could not fetch prerender status for siteId=${sanitizeForLog(siteId)}: ${err.name}`);
      return { unavailable: true };
    }
    try {
      const status = JSON.parse(await response.Body.transformToString());
      const pages = Array.isArray(status?.pages) ? status.pages : [];
      return {
        ids: new Set([status?.scrapeJobId, ...pages.map((page) => page?.scrapeJobId)]
          .filter((id) => typeof id === 'string')),
      };
    } catch (err) {
      log.warn(`Could not read prerender status for siteId=${sanitizeForLog(siteId)}: ${err.name}`);
      return { ids: new Set() };
    }
  }

  /**
   * Whether a job-keyed artifact belongs to the site. A scrape job records no owner
   * site, and its base URL identifies only a host, which several sites (other
   * paths, other orgs) may share. So:
   * - a site member gets only prerender artifacts of a job that the site's own
   *   audit-written prerender status records, and that is on the site's host;
   * - a scrape operator (`AccessControlUtil#scrapeOperatorAccess`; this route itself
   *   only requires `site:read`) gets artifacts of any existing job. Operators may
   *   already read every scrape job, and their jobs may scrape third-party hosts
   *   (e.g. Brand Claims fact checking), so the site's host binds nothing for them.
   *
   * @returns {Promise<{allowed: true} | {reason: string, access?: object}
   *   | {unavailable: true}>} `access` is the operator check, for the denial log.
   */
  async function checkJobArtifact(site, isPrerender, jobId) {
    const access = await accessControlUtil.scrapeOperatorAccess({ read: true });
    if (!access.allowed) {
      if (!isPrerender) {
        return { reason: 'job-artifact-operator-only', access };
      }
      const status = await prerenderJobIdsOf(site.getId());
      if (status.unavailable) {
        return status;
      }
      if (!status.ids.has(jobId)) {
        return { reason: 'job-not-in-site-status', access };
      }
    }
    let job;
    try {
      job = await ScrapeJob.findById(jobId);
    } catch (err) {
      // Same as an unreadable status: retryable, and still fails closed.
      log.error(`Could not look up scrape job for siteId=${sanitizeForLog(site.getId())}: ${err.name}`);
      return { unavailable: true };
    }
    if (!job) {
      return { reason: 'job-not-found', access };
    }
    if (!access.allowed) {
      const siteBaseURL = scrapeBaseURLOf(site);
      if (!siteBaseURL || job.getBaseURL() !== siteBaseURL) {
        return { reason: 'job-host-mismatch', access };
      }
    }
    return { allowed: true };
  }

  /**
   * Whether `key` belongs to the site. The key is a selector, never ownership
   * evidence: it must match a site-bound template, or name a scrape job that a
   * server-written record ties to the site. Unknown and ambiguous keys are denied.
   * Caller-writable data, such as suggestion `data`, is never consulted.
   *
   * @returns {Promise<{allowed: true} | {reason: string} | {unavailable: true}>}
   */
  async function checkKeyOwnership(site, key) {
    if (!isWellFormedKey(key)) {
      return { reason: 'malformed-key' };
    }
    if (siteKeyPrefixes(site.getId()).some((prefix) => key.startsWith(prefix))) {
      return { allowed: true };
    }
    const match = JOB_KEYED_ARTIFACT.exec(key);
    if (!match) {
      return { reason: 'not-site-bound' };
    }
    const [, prerenderPrefix, jobId] = match;
    return checkJobArtifact(site, Boolean(prerenderPrefix), jobId);
  }

  /**
   * Get a file by its storage key.
   * @param {object} context - Context of the request.
   * @param {string} context.data.key - The S3 object key of the file to retrieve.
   * @returns {Promise<Response>} 302 Redirect to pre-signed URL for file access.
   */
  async function getFileByKey(context) {
    const { siteId } = context.params;
    const { key, verifyKeyExists } = context.data;

    const site = await Site.findById(siteId);
    if (!site) {
      return notFound('Site not found');
    }

    if (!await accessControlUtil.hasAccess(site)) {
      return forbidden('Only users belonging to the organization can get files');
    }

    if (!key) {
      throw new ErrorWithStatusCode('File key is required', 400);
    }

    // Bind the exact key to the authorized site before any probe or signing
    // (LLMO-8475): the site ACL above says nothing about which object is asked for.
    const ownership = await checkKeyOwnership(site, key);
    if (ownership.unavailable) {
      return retryableUnavailableResponse('Could not verify file ownership; retry later');
    }
    if (!ownership.allowed) {
      // The reason and the caller, never the key: the reason tells schema drift
      // (job-not-in-site-status) apart from probing (not-site-bound, job-host-mismatch).
      const { access } = ownership;
      const caller = access
        ? ` operator=${access.reason} clientId=${access.clientId || 'n/a'} consumerId=${access.consumerId || 'n/a'}`
        : '';
      log.warn(`[acl] Denied GET /sites/:siteId/files - reason=${ownership.reason} siteId=${sanitizeForLog(siteId)}${caller}`);
      return forbidden('File does not belong to this site');
    }

    // Only HEAD-check existence when opted in, so high-volume background
    // "file exists?" probes (normal 404s) aren't taxed/logged like this.
    if (verifyKeyExists === 'true') {
      try {
        await s3Client.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }));
      } catch (err) {
        if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) {
          log.error(`FILE_NOT_FOUND siteId=${sanitizeForLog(siteId)} baseURL=${sanitizeForLog(site.getBaseURL())} key=${sanitizeForLog(key)}`);
          return notFound('File not found');
        }
        log.warn(`Failed to verify S3 object existence for key: ${sanitizeForLog(key)}`, err);
      }
    }

    try {
      const command = new GetObjectCommand({
        Bucket: bucketName,
        Key: key,
      });
      const presignedUrl = await getSignedUrl(
        s3Client,
        command,
        { expiresIn: PRE_SIGNED_URL_TTL_SECONDS },
      );

      return found(presignedUrl);
    } catch (err) {
      log.error(`Failed to generate pre-signed S3 URL for key: ${sanitizeForLog(key)}`, err);
      if (err.name === 'NoSuchKey') {
        throw new ErrorWithStatusCode('File not found', 404);
      }
      throw new ErrorWithStatusCode('Error occurred generating a pre-signed URL', 500);
    }
  }

  async function listScrapedContentFiles(context) {
    try {
      const { siteId, type } = context.params ?? {};

      if (!isValidUUID(siteId)) {
        return badRequest('Site ID required');
      }
      const site = await Site.findById(siteId);
      if (!site) {
        return notFound('Site not found');
      }

      if (!await accessControlUtil.hasAccess(site)) {
        return forbidden('Only users belonging to the organization can get scraped content files');
      }

      if (!['scrapes', 'imports', 'accessibility'].includes(type)) {
        return badRequest('Type must be either "scrapes" or "imports" or "accessibility"');
      }

      // Query params
      const data = context.data || {};
      const path = data.path || '';
      const rootOnly = data.rootOnly === 'true';
      const pageSize = parseInt(data.pageSize, 10) || 100;
      const { pageToken } = data;

      // Build S3 prefix and params
      const s3Prefix = buildS3Prefix(type, siteId, path);
      const params = {
        Bucket: bucketName,
        Prefix: s3Prefix,
        MaxKeys: rootOnly ? 100 : pageSize,
        ...(rootOnly ? { Delimiter: '/' } : {}),
        ...(pageToken ? { ContinuationToken: decodeURIComponent(pageToken) } : {}),
      };

      // Execute S3 list command
      const { ListObjectsV2Command } = s3;
      const listCommand = new ListObjectsV2Command(params);

      const result = await s3Client.send(listCommand).catch((error) => {
        log.error(`Failed to list S3 objects for site ${siteId}: ${error.message}`);
        throw new Error('S3 error: Failed to list files');
      });

      if (!result?.Contents) {
        return ok({ items: [], nextPageToken: null });
      }

      // Process files
      const files = result.Contents.map((obj) => ({
        name: obj.Key.replace(s3Prefix, ''),
        type: obj.Key.split('.').pop(),
        size: obj.Size,
        lastModified: obj.LastModified,
        key: obj.Key,
      })).filter((file) => file.name);

      return ok({
        items: files,
        nextPageToken: result.NextContinuationToken
          ? encodeURIComponent(result.NextContinuationToken)
          : null,
      });
    } catch (error) {
      log.error(`Error in listScrapedContentFiles for site ${context.params?.siteId}: ${error.message}`);
      throw error;
    }
  }

  /**
   * Get scraped metadata (title, description, h1) for a site's pages.
   * Reads scrape.json objects from S3 for the given site.
   * Accepts an optional query parameter `path` to fetch metadata for a specific page.
   * If no path is provided, returns metadata for the homepage.
   * @param {object} context - Context of the request.
   * @returns {Promise<Response>} JSON response with page metadata.
   */
  async function getMetadata(context) {
    const { siteId } = context.params;

    if (!isValidUUID(siteId)) {
      return badRequest('Site ID required');
    }

    const site = await Site.findById(siteId);
    if (!site) {
      return notFound('Site not found');
    }

    if (!await accessControlUtil.hasAccess(site)) {
      return forbidden('Only users belonging to the organization can access site metadata');
    }

    const data = context.data || {};
    const pagePath = data.path || '';
    const normalizedPath = pagePath.replace(/\/$/, '');
    const s3Key = `scrapes/${siteId}${normalizedPath}/scrape.json`;

    try {
      const command = new GetObjectCommand({
        Bucket: bucketName,
        Key: s3Key,
      });
      const response = await s3Client.send(command);
      const body = await response.Body.transformToString();
      const scrapeData = JSON.parse(body);

      const tags = scrapeData?.scrapeResult?.tags;
      if (!tags) {
        return notFound('No metadata found for the requested page');
      }

      return ok({
        title: tags.title || null,
        description: tags.description || null,
        h1: tags.h1 || null,
      });
    } catch (err) {
      if (err.name === 'NoSuchKey') {
        return notFound('No scraped data found for the requested page');
      }
      log.error(`Failed to fetch metadata from S3 for site ${siteId}, key: ${s3Key}`, err);
      return internalServerError('Failed to retrieve metadata');
    }
  }

  return {
    getFileByKey,
    getMetadata,
    listScrapedContentFiles,
  };
}

export default ScrapeController;
