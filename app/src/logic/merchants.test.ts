import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameMerchant, normName } from './merchants.ts';

test('normalizes away punctuation and case', () => {
  assert.equal(normName('AMAZON.COM*2V4XY'), 'amazoncom2v4xy');
  assert.equal(normName('Ground News'), 'groundnews');
});

test('the same merchant with a trailing store code still matches', () => {
  assert.ok(sameMerchant('Amazon Prime', 'AMAZON PRIME*2V4XY'));
  assert.ok(sameMerchant('Ground News', 'GROUND NEWS 991'));
  assert.ok(sameMerchant('Venture X Fee', 'VENTURE X FEE'));
});

test('a generic merchant does NOT match a specific subscription', () => {
  // The regression: "amazon" is a prefix of "amazonprime", so a plain prefix
  // rule badged every Amazon order as the user's Amazon Prime subscription.
  assert.equal(sameMerchant('Amazon Prime', 'Amazon'), false);
  assert.equal(sameMerchant('Amazon', 'Amazon Prime'), false);
  assert.equal(sameMerchant('Apple', 'Apple Music'), false);
  assert.equal(sameMerchant('Google', 'Google Storage'), false);
});

test('unrelated merchants never match', () => {
  assert.equal(sameMerchant('Chipotle', 'Trader Joes'), false);
  assert.equal(sameMerchant('', 'Amazon'), false);
});

test('short names are not prefix-matched at all', () => {
  // Under 5 chars, a prefix relation is too weak to trust.
  assert.equal(sameMerchant('CVS', 'CVS Pharmacy 4412'), false);
  assert.ok(sameMerchant('CVS', 'cvs'), 'exact match still works');
});
