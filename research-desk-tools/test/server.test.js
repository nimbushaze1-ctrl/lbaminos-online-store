'use strict';
const test = require('node:test');
const assert = require('node:assert');
process.env.ACCESS_CODE = 'SPRING';
process.env.ADMIN_TOKEN = 'admintoken';
process.env.DATA_FILE = require('node:path').join(require('node:os').tmpdir(), `rd-test-${process.pid}.json`);
const { server } = require('../server');

test('gate, data and admin upload', async () => {
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(base + '/api/data')).status, 401);
    const calc = await fetch(base + '/vial-math');
    assert.equal(calc.status, 200);
    assert.match(await calc.text(), /Vial math calculator/);
    assert.equal((await fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ code: 'nope' }) })).status, 401);
    assert.equal((await fetch(base + '/api/admin/data', { method: 'POST', body: '{}' })).status, 401);
    const up = await fetch(base + '/api/admin/data', { method: 'POST', headers: { Authorization: 'Bearer admintoken' }, body: JSON.stringify({ updated: 'x', vendors: [{ id: 'a' }], offers: [] }) });
    assert.equal(up.status, 200);
    const login = await fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ code: 'spring' }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const data = await fetch(base + '/api/data', { headers: { cookie } });
    assert.equal(data.status, 200);
    assert.equal((await data.json()).vendors[0].id, 'a');
    assert.equal((await fetch(base + '/api/data', { headers: { cookie: 'rd=forged.sig' } })).status, 401);
  } finally { server.close(); }
});
