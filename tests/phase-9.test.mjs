import test from 'node:test';
import assert from 'node:assert/strict';
import {isReadOnlyToken} from '../lib/core/demo.ts';
import {handlePlanEvent, PLAN_KIND} from '../lib/core/billing-webhook.ts';
import {stripeErrorSummary} from '../lib/core/stripe-error.ts';
import {scrubEvent} from '../lib/core/error-tracking.ts';
const token = m => 'x.' + Buffer.from(JSON.stringify({app_metadata: m})).toString('base64url') + '.y';
test('demo tokens', () => {
  assert.equal(isReadOnlyToken(token({bp_read_only: true})), true);
  for (const t of [token({}), token({bp_read_only: 'true'}), null, '', 'junk']) assert.equal(isReadOnlyToken(t), false);
});
const sub = {id: 'sub_1', status: 'past_due', items: {data: [{quantity: 4, current_period_end: 1800000000}]}};
const api = {subscriptions: {retrieve: async () => sub}};
const db = (error = null) => ({calls: [], async rpc(n, a) { this.calls.push([n, a]); return {error}; }});
const checkout = m => ({type: 'checkout.session.completed', livemode: false, data: {object: {id: 'cs_1', subscription: 'sub_1', customer: 'cus_1', metadata: m}}});
test('a checkout is saved as Stripe has it now', async () => {
  const d = db();
  assert.equal(await handlePlanEvent(checkout({kind: PLAN_KIND, organization_id: 'o', user_id: 'u', plan: 'crew'}), api, d), null);
  assert.deepEqual([d.calls[0][0], d.calls[0][1].p_seats, d.calls[0][1].p_status], ['record_company_checkout', 4, 'past_due']);
});
test('other checkouts are ignored; failures are retried', async () => {
  for (const m of [null, {kind: 'x'}, {kind: PLAN_KIND, organization_id: 'o', plan: 'toString'}]) { const d = db(); assert.equal(await handlePlanEvent(checkout(m), api, d), null); assert.equal(d.calls.length, 0); }
  const m = {kind: PLAN_KIND, organization_id: 'o', plan: 'crew'};
  assert.match(await handlePlanEvent(checkout(m), api, db({message: 'down'})), /down/);
  assert.equal(await handlePlanEvent(checkout(m), api, db({code: '23503', message: 'gone'})), null);
  assert.match(await handlePlanEvent(checkout(m), {subscriptions: {retrieve: async () => { throw {type: 'T', message: 'sk_live_secret'}; }}}, db()), /^stripe: type=T$/);
});
test('a late update event cannot bring back an old state', async () => {
  const d = db();
  await handlePlanEvent({type: 'customer.subscription.updated', data: {object: {...sub, status: 'active'}}}, api, d);
  assert.equal(d.calls[0][1].p_status, 'past_due');
});
test('a plan switched in Stripe is saved; an unknown price keeps the plan', async () => {
  process.env.STRIPE_PRICE_COMPANY = 'price_c';
  for (const [price, plan] of [['price_c', 'company'], ['price_x', null]]) {
    const d = db(), now = {...sub, items: {data: [{...sub.items.data[0], price: {id: price}}]}};
    await handlePlanEvent({type: 'customer.subscription.updated', data: {object: sub}}, {subscriptions: {retrieve: async () => now}}, d);
    assert.equal(d.calls[0][1].p_plan, plan);
  }
});
test('logs carry no secrets or people', () => {
  assert.equal(stripeErrorSummary({message: 'sk_live_x'}), 'non-Stripe error');
  const e = scrubEvent({user: {email: 'a@b.co'}, request: {url: '/x?t=1', headers: {}}, exception: {values: [{value: 'bad a@b.co'}]}});
  assert.equal(e.user, undefined); assert.equal(e.request.url, '/x'); assert.equal(e.exception.values[0].value, 'bad [email]');
});
