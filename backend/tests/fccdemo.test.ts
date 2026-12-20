import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as engine from '../src/domain/fcc/engine.ts';
import * as fccRegisters from '../src/domain/fcc/registers.ts';
import * as fccSettings from '../src/domain/fcc/settings.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { getOrCreateConsoleSession } from '../src/api/routes.ts';
import { authOf, DEMO_TENANCY, ensureDemonstrationExtras, ensureFinancialControlDemonstration, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * The Financial Control Centre on the Meridian demonstration.
 *
 * Without this record the screen opened on "No data yet" across six of its eight
 * tiles — correct, and useless to anybody judging the product. The record is
 * written by `seed/fccdemo.ts` through the same domain functions a customer's
 * people use, so every figure on the screen is computed by the engine from
 * records, never typed in.
 *
 * Like the delivery record, this pins that the record exists and computes, not
 * the figures themselves: they move as soon as somebody uses the demonstration.
 */

let platform: Platform;
let seed: SeedResult;
let owner: PlatformUser;

const governance = (user: PlatformUser) => platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB' });
const byEmail = (email: string) => {
  const user = platform.users(seed.tenantId).find((candidate) => candidate.email === email);
  assert.ok(user, `${email} is no longer in the demonstration`);
  return user;
};

before(async () => {
  // The path every demonstration boot takes, not the fixture seed on its own.
  platform = new Platform();
  await getOrCreateConsoleSession(platform);
  const tenantId = platform.tenants().find((tenant) => tenant.legalName === DEMO_TENANCY.legalName)?.id;
  assert.ok(tenantId, 'the console session seeded no demonstration company');
  seed = { tenantId } as SeedResult;
  owner = byEmail('owner@meridian.example');
});

describe('the Financial Control demonstration record', () => {
  it('fills every one of the eight tiles with a measured figure', () => {
    const summary = engine.summary(platform, governance(owner), engine.DEFAULT_QUERY);
    assert.equal(summary.tiles.length, 8);
    const unmeasured = summary.tiles.filter((tile) => tile.headline.status !== 'MEASURED').map((tile) => `${tile.lens}: ${tile.headline.status} ${tile.headline.reason ?? ''}`);
    assert.deepEqual(unmeasured, [], 'a tile still reads as no data on the demonstration');
    assert.deepEqual(summary.withheld, [], 'the owner was refused a source');
  });

  it('is the company’s own set-up, not the starter template', () => {
    assert.equal(fccSettings.settingsOf(governance(owner)).source, 'ACCOUNT');
  });

  it('shows a project whose margin has faded below its tender margin, without a loss', () => {
    const ctx = governance(owner);
    const model = engine.buildModel(platform, ctx);
    const values = engine.metricsAt(model, 'BUSINESS', [...model.reachable.keys()], 'profitability');
    const forecast = values.find((value) => value.id === 'profit.forecast_margin_pct');
    const tender = values.find((value) => value.id === 'profit.tender_margin_pct');
    assert.equal(forecast?.status, 'MEASURED');
    assert.equal(tender?.status, 'MEASURED');
    assert.ok((forecast.value ?? 0) > 0, `the demonstration forecasts a loss (${forecast.value}%)`);
    assert.ok((forecast.value ?? 0) < (tender.value ?? 0), 'the demonstration shows no margin fade for the screen to catch');
  });

  it('labels what it wrote as demonstration', () => {
    const ctx = governance(owner);
    const notes = [
      ...fccRegisters.timeEntriesOf(ctx).map((entry) => entry.note),
      ...fccRegisters.commitmentsOf(ctx).map((commitment) => commitment.note),
    ].map((note) => String(note ?? ''));
    assert.ok(notes.length > 0, 'nothing was recorded');
    assert.deepEqual(notes.filter((note) => !note.startsWith('Demonstration:')), []);
  });

  /**
   * `ensureDemonstrationExtras` runs on every boot of a deployment that keeps
   * its journal, so this record has to be safe to repeat.
   */
  it('adds nothing on a second and third pass', async () => {
    const before = platform.ledger.events({ tenantId: seed.tenantId }).length;
    await ensureDemonstrationExtras(platform);
    assert.deepEqual(ensureFinancialControlDemonstration(platform), [], 'a repeat pass wrote the record again');
    await ensureDemonstrationExtras(platform);
    assert.deepEqual(ensureFinancialControlDemonstration(platform), []);
    assert.equal(platform.ledger.events({ tenantId: seed.tenantId }).length, before, 'a repeat pass wrote events again');
  });

  it('is written only to the demonstration company', () => {
    const tenant = platform.tenants().find((candidate) => candidate.legalName === DEMO_TENANCY.legalName);
    assert.equal(tenant?.id, seed.tenantId);
  });

  /**
   * `seedDemoProject` is also the fixture the commercial, liquidity and
   * Financial Control tests work their figures from, by hand, on a company with
   * nothing recorded. The record must not reach it.
   */
  it('is not part of the fixture seed', async () => {
    const fixture = new Platform();
    const seeded = await seedDemoProject(fixture);
    const someone = fixture.users(seeded.tenantId).find((user) => user.email === 'owner@meridian.example');
    assert.ok(someone);
    const ctx = fixture.context(authOf(fixture, someone.id), `${seeded.tenantId}-governance`, { source: 'WEB' });
    assert.equal(fccSettings.settingsOf(ctx).source, 'STARTER_TEMPLATE');
  });
});
