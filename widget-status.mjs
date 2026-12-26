// Reuse the dashboard's decorated PRs, including queued reviews and optimistic
// marks. Avoid loading tasks, health checks, service logs or project config
// for each visible widget. Unknown views keep the full dashboard contract.
export function widgetProject(view,project,repoSlug,prs,chats,recentChats,activity){
  if(view!=='cards' && view!=='workspace')return null;
  const {id,name,repo}=project;
  const row={id,name,repo,repoSlug,prs};
  if(view==='workspace'){
    row.agent=activity(id);
    row.recentChats=chats;
    row.prChats=recentChats.forPullRequests(id,prs,chats);
  }
  return row;
}
