import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_PASSES, upgradePerks } from './config/passes.js';
import { ticketTier } from './models/Booking.js';

test('old string perks get icons; untouched seed placeholders become the published perks', () => {
  assert.deepEqual(upgradePerks('normal', ['Full-day workshop access', 'Workshop materials', 'Tea & snacks']), DEFAULT_PASSES.normal.perks);
  assert.deepEqual(upgradePerks('premium', ['Lunch', 'Signed book']), [
    { icon: 'check', text: 'Lunch' },
    { icon: 'check', text: 'Signed book' },
  ]);
  const done = [{ icon: 'gift', text: 'Keepsake' }];
  assert.deepEqual(upgradePerks('standard', done), done);
  assert.deepEqual(upgradePerks('standard', []), []);
});

test('one ticket: the tier on sale (cheapest first), else the one saved last', () => {
  const t = (tierId: string, active: boolean, at: number) => ({ tierId, active, updatedAt: new Date(at) });
  assert.equal(ticketTier([t('normal', false, 1), t('standard', true, 0), t('premium', true, 2)])?.tierId, 'standard');
  assert.equal(ticketTier([t('normal', false, 1), t('standard', false, 3), t('premium', false, 2)])?.tierId, 'standard');
  assert.equal(ticketTier([]), undefined);
});

test('pass update: no perks is fine, icons are optional, blank rows are dropped', async () => {
  const { passUpdate } = await import('./controllers/adminController.js');
  assert.deepEqual(passUpdate.parse({ perks: [] }).perks, []);
  assert.deepEqual(
    passUpdate.parse({
      perks: [
        { icon: 'coffee', text: ' Tea ' },
        { icon: '', text: 'Plain line' },
        { icon: null, text: 'Also plain' },
        { text: 'No icon key' },
        { icon: 'gift', text: '   ' },
      ],
    }).perks,
    [
      { icon: 'coffee', text: 'Tea' },
      { icon: '', text: 'Plain line' },
      { icon: '', text: 'Also plain' },
      { icon: '', text: 'No icon key' },
    ],
  );
  assert.throws(() => passUpdate.parse({ perks: [{ icon: 'Bad Icon!', text: 'x' }] }));
  assert.throws(() => passUpdate.parse({ perks: [{ icon: 'gift', text: 'x', extra: 1 }] }));
});
