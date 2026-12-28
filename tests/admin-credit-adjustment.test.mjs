import assert from 'node:assert/strict';
import test from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { grantAdminCredit } from '../db/repositories.js';
import { creditAccounts, creditTransactions } from '../db/schema.js';

const accountId = 'wallet-fixture';
const dialect = new PgDialect();

function creditFixture(balance, reserved) {
  const wallet = { accountId, balance, reserved, purchased: 0, spent: 0 };
  const ledger = new Map();
  let previous = Promise.resolve();

  const executor = {
    transaction(callback) {
      const operation = previous.then(async function adjustWallet() {
        const lockedWallet = { ...wallet };
        const stagedLedger = new Map(ledger);
        let locked = false;
        const tx = {
          select: () => ({
            from: table => ({
              where: filter => {
                const parameters = dialect.sqlToQuery(filter).params;
                if (table === creditAccounts) {
                  assert.deepEqual(parameters, [accountId]);
                  return { for: mode => {
                    assert.equal(mode, 'update');
                    locked = true;
                    return { limit: async () => [{ ...lockedWallet }] };
                  } };
                }
                assert.equal(table, creditTransactions);
                assert.equal(parameters[0], 'admin_grant');
                return { limit: async () => [stagedLedger.get(parameters[1])].filter(Boolean) };
              },
            }),
          }),
          insert: table => {
            assert.equal(table, creditTransactions);
            assert.equal(locked, true, 'the wallet row must be locked before claiming a ledger entry');
            return { values: entry => ({
              onConflictDoNothing: () => ({ returning: async () => {
                assert.equal(entry.accountId, accountId);
                if (stagedLedger.has(entry.sourceId)) return [];
                stagedLedger.set(entry.sourceId, entry);
                return [entry];
              } }),
            }) };
          },
          update: table => {
            assert.equal(table, creditAccounts);
            assert.equal(locked, true, 'the wallet row must be locked before a balance update');
            return { set: changes => ({ where: async filter => {
              assert.deepEqual(dialect.sqlToQuery(filter).params, [accountId]);
              Object.assign(lockedWallet, changes);
            } }) };
          },
        };
        const result = await callback(tx);
        Object.assign(wallet, lockedWallet);
        for (const [key, entry] of stagedLedger) ledger.set(key, entry);
        return result;
      });
      previous = operation.catch(() => {});
      return operation;
    },
  };

  return {
    adjust: (amount, idempotencyKey) => grantAdminCredit({ accountId, amount, idempotencyKey, executor }),
    wallet,
    ledger,
  };
}

test('an adjustment may remove only unreserved credits and a rejection leaves no ledger claim', async () => {
  const fixture = creditFixture(100, 70);
  await assert.rejects(fixture.adjust(-31, 'reduce'), { statusCode: 409, message: /reserved for active renders/ });
  assert.equal(fixture.wallet.balance, 100);
  assert.equal(fixture.ledger.size, 0);

  assert.deepEqual(await fixture.adjust(-30, 'reduce'), { applied: true, duplicate: false, balanceAfter: 70 });
  assert.equal(fixture.wallet.balance, fixture.wallet.reserved);
  assert.equal(fixture.ledger.size, 1);
});

test('a committed reduction replays at its original balance even after render settlement', async () => {
  const fixture = creditFixture(100, 70);
  await fixture.adjust(-30, 'reduce');
  // The render settlement consumes its hold and balance together.
  Object.assign(fixture.wallet, { balance: 0, reserved: 0, spent: 70 });

  assert.deepEqual(await fixture.adjust(-30, 'reduce'), { applied: false, duplicate: true, balanceAfter: 70 });
  await assert.rejects(fixture.adjust(-29, 'reduce'), { statusCode: 409, failureCategory: 'RECONCILIATION' });
  await assert.rejects(fixture.adjust(-1, 'below-zero'), { statusCode: 400, message: /below zero/ });
  assert.equal(fixture.wallet.balance, 0);
  assert.equal(fixture.ledger.size, 1);
});

test('legacy underfunded reservations reject reductions and permit incremental repair', async () => {
  const fixture = creditFixture(10, 40);
  await assert.rejects(fixture.adjust(-1, 'reduce'), { statusCode: 409 });
  assert.equal((await fixture.adjust(15, 'grant-first')).balanceAfter, 25);
  assert.equal((await fixture.adjust(15, 'grant-second')).balanceAfter, 40);
  assert.equal(fixture.wallet.reserved, 40);
  assert.equal(fixture.wallet.purchased, 0);
  assert.equal(fixture.ledger.size, 2);
});

test('competing reductions read the wallet after the first ledger transaction commits', async () => {
  const fixture = creditFixture(100, 70);
  const [first, second] = await Promise.allSettled([fixture.adjust(-20, 'first'), fixture.adjust(-20, 'second')]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.equal(second.reason.statusCode, 409);
  assert.equal(fixture.wallet.balance, 80);
  assert.equal(fixture.ledger.size, 1);
});
