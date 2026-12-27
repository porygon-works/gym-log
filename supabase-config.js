// Supabase の接続設定。anon(publishable)キーは公開されても問題のない値です。
// データを守っているのは、DB の RLS(supabase/migrations/0001_gym_schema.sql)です。
// service_role / sb_secret_ で始まるキーと、DB のパスワードは、絶対にここに書かないでください。
window.GYMLOG_SUPABASE_CONFIG = {
  url: 'https://ipwrkyjmvrmhwhurhuly.supabase.co',
  anonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imlwd3JreWptdnJtaHdodXJodWx5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTE2MzQyNTYsImV4cCI6MjEwNzIxMDI1Nn0.mfqqgxxOHHqa6rfEU9KkNHWh9gYOm4gnKRVxTLGs7ho', // ← Supabase の Settings → API Keys の anon / publishable キーに置き換える
};
