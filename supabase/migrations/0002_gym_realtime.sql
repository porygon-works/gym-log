-- 他の端末の変更をすぐ画面に出すため、記録の表を Realtime の配信対象にする。何度実行しても壊れない。
-- 流していなくてもアプリは動く(その場合、他の端末の変更は、開き直したときに反映される)。
do $$
declare t text;
begin
  foreach t in array array['machines','sets'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'gym' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table gym.%I', t);
    end if;
  end loop;
end $$;
