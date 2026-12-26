// Run with node --test test/settlement.test.js and a disposable local
// MongoDB replica set on port 27088. Never load the application's DB config.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const express = require('express');
const User = require('../src/model/user');
const Group = require('../src/model/group');
const Expense = require('../src/model/expense');
const Payment = require('../src/model/settlementPayment');

test('UPI settlement via protected HTTP routes', async t => {
    process.env.JWT_SECRET = randomUUID();
    const db = 'settlement_test_' + randomUUID().replaceAll('-', '');
    await mongoose.connect('mongodb://127.0.0.1:27088/' + db, { serverSelectionTimeoutMS: 3000 });
    t.after(async () => {
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    });
    await Payment.init();
    const app = express();
    app.use(express.json(), require('cookie-parser')());
    app.use('/groups', require('../src/routes/groupRoutes'));
    app.use('/auth', require('../src/routes/authRoutes'));
    app.use('/profile', require('../src/routes/profileRoutes'));
    app.use('/expenses', require('../src/routes/expenseRoutes'));
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await require('node:events').once(server, 'listening');
    const denied = await fetch('http://127.0.0.1:' + server.address().port + '/expenses/settlement/test');
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('cache-control'), 'private, no-store');
    const password = randomUUID();
    const passwordHash = await require('bcryptjs').hash(password, 4);
    const payer = 'Payer@example.com';
    const payee = 'John+Test@example.com';
    const membersEmail = [payer.toLowerCase(), payee.toUpperCase()];
    await User.create([payer, payee].map(email => ({ email, name: 'Test User', password: passwordHash })));
    const group = await Group.create({ name: 'Test & Split', adminEmail: payer, membersEmail });
    const groupId = group.id;
    const expense = await Expense.create({
        groupId, title: 'Dinner', paidBy: payee, createdBy: payee, amount: 625.25,
        splits: [{ memberEmail: payer.toUpperCase(), amountOwed: 625.25 }]
    });
    async function login(email) {
        const base = 'http://127.0.0.1:' + server.address().port;
        const res = await fetch(base + '/auth/login', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: email.toLowerCase(), password })
        });
        assert.equal(res.status, 200);
        const cookie = res.headers.get('set-cookie');
        assert.ok(cookie.includes('HttpOnly'));
        return async (path, body, expected = 200) => {
            const result = await fetch(base + path, {
                method: body ? (path === '/profile/upi' ? 'PUT' : 'POST') : 'GET',
                headers: { 'Content-Type': 'application/json', cookie: cookie.split(';')[0] },
                body: JSON.stringify(body)
            });
            const data = await result.json();
            if (expected !== null) assert.equal(result.status, expected, path + ': ' + data.message);
            return { ...data, code: result.status };
        };
    }
    const from = await login(payer);
    const to = await login(payee);
    const summary = async () => (await from('/expenses/settlement/' + groupId)).settlement.settlements;
    const path = '/expenses/settlement-payment/';
    const create = (amount, status) => from(path + 'create', { groupId, payeeEmail: payee, amount }, status);
    const ref = { upiTransactionRef: 'DemoRef001' };
    assert.equal((await require('../src/dao/groupDao').getGroupsPaginated(payer, 5, 0)).totalCount, 1);
    assert.equal((await summary())[0].payeeHasUpi, false);
    await create(625.25, 400);
    await to('/profile/upi', { upiId: 'invalid' }, 400);
    await to('/profile/upi', { upiId: 'first@bank' });
    await to('/profile/upi', { upiId: ' test@bank ' });
    assert.equal((await to('/profile/get-user-info')).user.upiId, 'test@bank');
    assert.equal((await summary())[0].payeeUpiId, 'test@bank');
    await create(625.26, 400);
    await create(0.001, 400);
    const race = path + (await create(10, 201)).payment._id;
    const actions = await Promise.all([
        from(race + '/submit', { upiTransactionRef: 'RaceRef001' }, null),
        from(race + '/reject', {}, null)
    ]);
    assert.equal(actions.filter(r => r.code === 200).length, 1);
    if (actions[0].code === 200) await to(race + '/reject', {});
    const attempts = await Promise.all([create(625.25, null), create(625.25, null)]);
    assert.deepEqual(attempts.map(a => a.code).sort(), [201, 400]);
    const { payment, upiLink } = attempts.find(a => a.code === 201);
    const params = new URL(upiLink).searchParams;
    assert.equal(params.get('pa'), 'test@bank');
    assert.equal(params.get('am'), '625.25');
    assert.equal(params.get('cu'), 'INR');
    const first = path + payment._id;
    await to(first + '/submit', ref, 403);
    await to(first + '/confirm', {}, 409);
    await from(first + '/submit', ref);
    await from(first + '/confirm', {}, 403);
    await from(first + '/reject', {}, 400);
    assert.equal((await summary())[0].amount, 625.25);
    await to(first + '/reject', {});
    assert.equal((await summary())[0].amount, 625.25);
    const second = path + (await create(625.25, 201)).payment._id;
    await from(second + '/submit', { upiTransactionRef: 'demoref001' }, 400);
    await from(second + '/submit', { upiTransactionRef: 'DemoRef002' });
    await Expense.updateOne({ _id: expense._id }, { amount: 1 });
    await to(second + '/confirm', {}, 409);
    await Expense.updateOne({ _id: expense._id }, { amount: 625.25 });
    const confirm = () => to(second + '/confirm', {}, null);
    assert.deepEqual((await Promise.all([confirm(), confirm()])).map(r => r.code).sort(), [200, 409]);
    assert.deepEqual(await summary(), []);
    await to('/profile/upi', { upiId: '' });
    assert.equal((await to('/profile/get-user-info')).user.upiId, undefined);

    // Simulate a direct account deletion while a group and a draft still reference it.
    const former = 'Former@example.com';
    const account = await User.create({ email: former, name: 'Former' });
    await Group.updateOne({ _id: groupId }, { $push: { membersEmail: former.toUpperCase() } });
    const trip = {
        groupId, title: 'Transport', amount: 1999.98, paidBy: payer,
        splits: [payer.toLowerCase(), former].map(memberEmail => ({ memberEmail, amountOwed: 999.99 }))
    };
    await from('/expenses/create', trip, 201);
    await User.deleteOne({ _id: account._id });
    const detail = await from('/groups/' + groupId);
    assert.deepEqual(detail.expenseMembers, [payer.toLowerCase(), payee.toLowerCase()]);
    await from('/expenses/create', trip, 400);
    await from('/expenses/create', { ...trip, paidBy: former }, 400);
    await from('/expenses/create', {
        ...trip, splits: [payer, payee].map(memberEmail => ({ memberEmail, amountOwed: 999.99 }))
    }, 201);
    const balances = (await from('/expenses/settlement/' + groupId)).settlement.balances;
    assert.equal(balances.find(b => b.member === former.toLowerCase()).balance, -999.99);
    assert.equal(balances.find(b => b.member === payer.toLowerCase()).balance, 1999.98);
});
