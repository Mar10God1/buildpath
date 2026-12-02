-- Blueprint ingestion: let people who may upload documents to a job also remove that job's plan files, so removing
-- a plan set takes its files with it instead of leaving them in storage. Additive: one storage policy.
create policy "authorized remove plan files" on storage.objects for delete to authenticated
  using (bucket_id = 'project-plans' and private.can_project(((storage.foldername(name))[1])::uuid, 'upload_documents'));
