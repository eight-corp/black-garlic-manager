const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../supabase/common-auth.sql'), 'utf8');
const registrantMigration = fs.readFileSync(path.join(__dirname, '../supabase/entry-registrants.sql'), 'utf8');
const guard = source.match(/create or replace function business_private\.black_garlic_write_guard\(\)[\s\S]*?revoke all on function business_private\.black_garlic_write_guard\(\) from public, anon, authenticated;/)?.[0];
assert.ok(guard, 'Could not find the write guard in common-auth.sql');
const activeWorkers=source.match(/create or replace function public\.black_garlic_active_workers\(\)[\s\S]*?grant execute on function public\.black_garlic_active_workers\(\) to anon,authenticated;/)?.[0];
assert.ok(activeWorkers, 'Could not find the active workers function');
const deployment = `begin;
set local lock_timeout = '5s';
${activeWorkers}
${guard}
commit;
select 'Worker assignment enabled' as result,
  position('black_garlic_active_workers' in pg_get_functiondef('business_private.black_garlic_write_guard()'::regprocedure)) > 0 as installed;`;

if (process.argv[2]) {
  fs.writeFileSync(process.argv[2], deployment);
} else {
  require('node:test')('authorized entries store a worker and preserve the original login registrant separately', async () => {
    const { PGlite } = require(process.env.PGLITE_PACKAGE || '@electric-sql/pglite');
    const db = new PGlite();
    const historicId = '00000000-0000-4000-8000-000000000001';
    const newId = '00000000-0000-4000-8000-000000000002';
    const historicAdminId = '00000000-0000-4000-8000-000000000003';
    const entryTables = [
      ['black_garlic_entries', 'black_garlic_entry_registrants'],
      ['black_garlic_storage_entries', 'black_garlic_storage_registrants']
    ];
    try {
      await db.exec(`
        create role anon; create role authenticated; create schema business_private;
        create table public.workers(worker_id text primary key, worker_name text, display_order integer);
        insert into public.workers(worker_id, worker_name, display_order) values ('historic','Historic',1), ('delegate','Delegate',2), ('actor','Actor',3), ('admin','Admin',4), ('','',5), (E' \\t','',6);
        create table business_private.users(worker_id text primary key, enabled boolean);
        create table business_private.permissions(worker_id text, app_id text);
        insert into business_private.users values ('historic',false),('delegate',true),('actor',true),('admin',true);
        insert into business_private.permissions values ('historic','black_garlic'),('delegate','black_garlic'),('actor','black_garlic'),('admin','black_garlic');
        create table public.black_garlic_entries(id uuid primary key, worker_id text not null references public.workers, note text, inventory_qty int);
        create table public.black_garlic_storage_entries(id uuid primary key, worker_id text not null references public.workers, note text);
        create table public.black_garlic_rooms(id int primary key, label text);
        grant select, insert, update, delete on all tables in schema public to anon, authenticated;
        create function business_private.actor() returns text language sql as $$
          select nullif(current_setting('fixture.actor',true),'');
        $$;
        create function public.business_can(app text, minimum text) returns boolean language sql as $$
          select app='black_garlic' and (current_setting('fixture.role',true)='admin'
            or (minimum='operator' and current_setting('fixture.role',true)='operator'));
        $$;
        create function public.business_login_users(app text) returns jsonb language sql as $$
          -- "actor" switched to the new sign-in and is absent from the PIN candidates.
          select case when app='black_garlic' then '[{"workerId":"delegate"},{"workerId":"admin"}]'::jsonb else '[]' end;
        $$;
        insert into public.black_garlic_entries values('${historicId}','historic','previous',3);
        insert into public.black_garlic_storage_entries values('${historicId}','historic','previous');
        insert into public.black_garlic_entries values('${historicAdminId}','admin','previous admin',0);
        insert into public.black_garlic_storage_entries values('${historicAdminId}','admin','previous admin');
        insert into public.black_garlic_rooms values(1,'previous');
      `);
      await db.exec(deployment);
      for (const [table, role] of [['black_garlic_entries','operator'], ['black_garlic_storage_entries','operator'], ['black_garlic_rooms','admin']]) {
        await db.exec(`create trigger guard before insert or update or delete on public.${table}
          for each row execute function business_private.black_garlic_write_guard('${role}');`);
      }
      const before = await Promise.all(entryTables.map(([table]) => db.query(`select * from public.${table}`)));
      await db.exec(registrantMigration);
      for (const [index, [table, registrants]] of entryTables.entries()) {
        assert.deepEqual((await db.query(`select * from public.${table}`)).rows, before[index].rows);
        assert.deepEqual((await db.query(`select * from business_private.${registrants} order by entry_id`)).rows,
          [{ entry_id: historicId, registrant_id: 'historic' }, { entry_id: historicAdminId, registrant_id: 'admin' }]);
      }
      const as = (role, run, worker = 'actor', jwtRole = 'anon') => db.transaction(async tx => {
        await tx.exec(`set local role ${jwtRole}; set local request.jwt.claims = '{"role":"${jwtRole}"}';`);
        await tx.query("select set_config('fixture.role',$1,true), set_config('fixture.actor',$2,true)", [role, worker]);
        return run(tx);
      });
      const denied = { code: '42501' };
      const candidates = tx => tx.query('select public.black_garlic_active_workers() as data');
      await assert.rejects(as('viewer', candidates), denied);
      const { rows } = await as('operator', candidates);
      assert.deepEqual(rows[0].data.map(worker => worker.workerId), ['delegate','actor','admin']);
      for (const [table, registrants] of entryTables) {
        const assign = (role, worker, actor, jwtRole) => as(role,
          tx => tx.query(`insert into public.${table}(id,worker_id,note) values($1,$2,'new')`, [newId, worker]), actor, jwtRole);
        const lookup = () => db.query(`select * from business_private.${registrants} order by entry_id`);
        await assert.rejects(assign('viewer', 'delegate'), denied);
        await assert.rejects(assign('', 'delegate', ''), denied);
        await assert.rejects(assign('operator', 'delegate', ''), denied);
        await assert.rejects(assign('operator', 'historic'), denied);
        await assert.rejects(assign('admin', 'admin', 'admin'), { code: '23514' });
        for (const blank of [null, '', ' \t']) {
          await assert.rejects(assign('operator', blank), denied);
          await assert.rejects(db.query(`insert into public.${table} (id, worker_id) values ($1, $2)`, [newId, blank]), { code: blank === null ? '23502' : '23514' });
        }
        await assign('admin', 'delegate', 'admin', 'authenticated');
        assert.deepEqual((await lookup()).rows, [
          { entry_id: historicId, registrant_id: 'historic' }, { entry_id: newId, registrant_id: 'admin' },
          { entry_id: historicAdminId, registrant_id: 'admin' }
        ]);
        await assert.rejects(as('operator', tx => tx.query(`select * from business_private.${registrants}`)), denied);
        await assert.rejects(as('operator', tx => tx.query(`update business_private.${registrants} set registrant_id='delegate'`)), denied);
        await assert.rejects(as('operator', tx => tx.query(`update public.${table} set worker_id='not-eligible' where id=$1`, [newId])), denied);
        await assert.rejects(as('operator', tx => tx.query(`update public.${table} set worker_id='admin' where id=$1`, [newId])), { code: '23514' });
        await as('operator', tx => tx.query(`update public.${table} set worker_id='admin', note='kept admin' where id=$1`, [historicAdminId]));
        await as('operator', tx => tx.query(`update public.${table} set note='edited' where id=$1`, [historicId]), 'delegate');
        await as('operator', tx => tx.query(`insert into public.${table} (id, worker_id, note) values ($1, 'actor', 'upserted')
          on conflict (id) do update set worker_id=excluded.worker_id, note=excluded.note`, [newId]), 'delegate');
        assert.deepEqual((await db.query(`select worker_id, note from public.${table} order by id`)).rows,
          [{ worker_id: 'historic', note: 'edited' }, { worker_id: 'actor', note: 'upserted' }, { worker_id: 'admin', note: 'kept admin' }]);
        await as('operator', tx => tx.query(`update public.${table} set worker_id='delegate' where id=$1`, [newId]), 'delegate');
        assert.equal((await lookup()).rows[1].registrant_id, 'admin');
      }
      await db.exec(registrantMigration);
      for (const [table, registrants] of entryTables) {
        assert.equal((await db.query(`select registrant_id from business_private.${registrants} where entry_id=$1`, [newId])).rows[0].registrant_id, 'admin');
        await as('operator', tx => tx.query(`delete from public.${table} where id=$1`, [newId]), 'delegate');
        assert.equal((await db.query(`select entry_id from business_private.${registrants}`)).rows.length, 2);
      }
      await as('operator', tx => tx.query('update public.black_garlic_entries set inventory_qty=4 where id=$1', [historicId]));
      assert.equal((await db.query('select worker_id from public.black_garlic_entries where id=$1', [historicId])).rows[0].worker_id, 'historic');
      await assert.rejects(as('operator', tx => tx.query("update public.black_garlic_rooms set label='edited' where id=1")), denied);
      await as('admin', tx => tx.query("update public.black_garlic_rooms set label='edited' where id=1"));
    } finally {
      await db.close();
    }
  });
}
