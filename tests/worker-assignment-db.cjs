const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../supabase/common-auth.sql'), 'utf8');
const guard = source.match(/create or replace function business_private\.black_garlic_write_guard\(\)[\s\S]*?revoke all on function business_private\.black_garlic_write_guard\(\) from public, anon, authenticated;/)?.[0];
assert.ok(guard, 'Could not find the write guard in common-auth.sql');
const deployment = `begin;
set local lock_timeout = '5s';
${guard}
commit;
select 'Worker assignment enabled' as result,
  position('business_login_users' in pg_get_functiondef('business_private.black_garlic_write_guard()'::regprocedure)) > 0 as installed;`;

if (process.argv[2]) {
  fs.writeFileSync(process.argv[2], deployment);
} else {
  require('node:test')('worker assignments use the login candidate list without granting its permissions', async () => {
    const { PGlite } = require(process.env.PGLITE_PACKAGE || '@electric-sql/pglite');
    const db = new PGlite();
    try {
      await db.exec(`
        create role anon; create role authenticated; create schema business_private;
        create table public.black_garlic_entries(id int primary key, worker_id text, note text, inventory_qty int);
        create table public.black_garlic_storage_entries(id int primary key, worker_id text, note text);
        create table public.black_garlic_rooms(id int primary key, label text);
        grant select, insert, update on all tables in schema public to anon;
        create function public.business_can(app text, minimum text) returns boolean language sql as $$
          select app='black_garlic' and (current_setting('fixture.role',true)='admin'
            or (minimum='operator' and current_setting('fixture.role',true)='operator'));
        $$;
        create function public.business_login_users(app text) returns jsonb language sql as $$
          select case when app='black_garlic' then '[{"workerId":"delegate"},{"workerId":"actor"}]'::jsonb else '[]' end;
        $$;
        insert into public.black_garlic_entries values(1,'historic','previous',3);
        insert into public.black_garlic_storage_entries values(1,'historic','previous');
        insert into public.black_garlic_rooms values(1,'previous');
      `);
      await db.exec(deployment);
      for (const [table, role] of [['black_garlic_entries','operator'], ['black_garlic_storage_entries','operator'], ['black_garlic_rooms','admin']]) {
        await db.exec(`create trigger guard before insert or update or delete on public.${table}
          for each row execute function business_private.black_garlic_write_guard('${role}');`);
      }
      const as = (actor, run) => db.transaction(async tx => {
        await tx.exec("set local role anon; set local request.jwt.claims = '{\"role\":\"anon\"}';");
        await tx.query("select set_config('fixture.role',$1,true)", [actor]);
        return run(tx);
      });
      const denied = { code: '42501' };
      for (const table of ['black_garlic_entries','black_garlic_storage_entries']) {
        const assign = (role, worker) => as(role, tx => tx.query(`insert into public.${table}(id,worker_id,note) values(2,$1,'new')`, [worker]));
        await assert.rejects(assign('viewer', 'delegate'), denied);
        await assert.rejects(assign('', 'delegate'), denied);
        await assert.rejects(assign('operator', 'historic'), denied);
        await assign('operator', 'delegate');
        await assert.rejects(as('operator', tx => tx.query(`update public.${table} set worker_id='not-eligible' where id=2`)), denied);
        await as('operator', tx => tx.query(`update public.${table} set note='edited' where id=1`));
        assert.deepEqual((await db.query(`select worker_id,note from public.${table} order by id`)).rows,
          [{ worker_id: 'historic', note: 'edited' }, { worker_id: 'delegate', note: 'new' }]);
      }
      await as('operator', tx => tx.query('update public.black_garlic_entries set inventory_qty=4 where id=1'));
      assert.equal((await db.query('select worker_id from public.black_garlic_entries where id=1')).rows[0].worker_id, 'historic');
      await assert.rejects(as('operator', tx => tx.query("update public.black_garlic_rooms set label='edited' where id=1")), denied);
      await as('admin', tx => tx.query("update public.black_garlic_rooms set label='edited' where id=1"));
    } finally {
      await db.close();
    }
  });
}
