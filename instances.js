'use strict';

/**
 * InstanceStore — the app's per-installation records, keyed by the Wix
 * app instanceId (one record per site that installed the app).
 *
 * A record is created by the AppInstalled webhook, enriched with the
 * site's chosen business by POST /api/instances/config (called from the
 * settings panel), and deleted by the AppRemoved webhook — which is also
 * what lets the app-removed handler purge that business's cached review
 * payload, as the privacy policy promises.
 *
 * Same storage pattern as cache.js: in-memory map with best-effort JSON
 * file persistence. Standard library only. Persistence failures are
 * swallowed: bookkeeping must never fail a request.
 *
 * Record shape:
 *   { instanceId, placeId, businessName, installedAt, updatedAt }
 * placeId/businessName are null until the site owner picks a business.
 */

const fs = require('node:fs');
const path = require('node:path');

class InstanceStore {
  constructor({ file }) {
    this.file = file || null;
    this.map = new Map();
    this.load();
  }

  load() {
    if (!this.file) return;
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const obj = JSON.parse(raw);
      for (const [key, rec] of Object.entries(obj)) {
        if (rec && typeof rec === 'object') this.map.set(key, rec);
      }
    } catch (e) {
      // Missing or unreadable file: start empty.
    }
  }

  persist() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const obj = {};
      for (const [key, rec] of this.map) obj[key] = rec;
      fs.writeFileSync(this.file, JSON.stringify(obj, null, 2));
    } catch (e) {
      // Best effort only.
    }
  }

  get(instanceId) {
    return this.map.get(instanceId) || null;
  }

  /** Create the record if absent (app-installed); returns the record. */
  ensure(instanceId) {
    let rec = this.map.get(instanceId);
    if (!rec) {
      const now = new Date().toISOString();
      rec = {
        instanceId,
        placeId: null,
        businessName: null,
        installedAt: now,
        updatedAt: now
      };
      this.map.set(instanceId, rec);
      this.persist();
    }
    return rec;
  }

  /** Record (or update) the business a site picked in the settings panel. */
  setConfig(instanceId, { placeId, businessName }) {
    const rec = this.ensure(instanceId);
    if (placeId !== undefined) rec.placeId = placeId || null;
    if (businessName !== undefined) rec.businessName = businessName || null;
    rec.updatedAt = new Date().toISOString();
    this.persist();
    return rec;
  }

  /** Delete the record (app-removed); returns the removed record or null. */
  delete(instanceId) {
    const rec = this.map.get(instanceId) || null;
    if (rec) {
      this.map.delete(instanceId);
      this.persist();
    }
    return rec;
  }
}

module.exports = { InstanceStore };
