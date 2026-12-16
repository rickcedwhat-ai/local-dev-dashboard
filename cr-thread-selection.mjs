import {randomUUID, createHash} from 'node:crypto';
import {parseAutofixStatus} from './cr-autofix.mjs';

const query = `query($owner:String!, $repo:String!, $number:Int!) {
  repository(owner:$owner,name:$repo) {
    nameWithOwner
    pullRequest(number:$number) {
      number state isDraft headRefOid
      comments(last:100) { nodes {author{login} body createdAt updatedAt} }
      reviewThreads(first:100) {
        pageInfo {hasNextPage}
        nodes { id isResolved path line
          comments(first:1) { totalCount nodes {author{login} createdAt updatedAt body} }
          latest:comments(last:1) { nodes {id updatedAt} }
        }
      }
    }
  }
}`;
const mutation = 'mutation($id:ID!) { resolveReviewThread(input:{threadId:$id}) { thread { id isResolved } } }';
const conflict = message => Object.assign(Error(message), {status:409});

// A preview is valid only for the exact set of findings shown, including
// follow-up activity. No thread text is written to disk.
export function threadSelection({gh, isCrAuthor, update, now = Date.now}) {
  const previews = new Map();
  return async function select(repo, ref, {action, previewId, threadIds}) {
    const {prNumber, headSha} = ref;
    for (const [id,p] of previews) if (p.expires <= now()) previews.delete(id);
    const preview = previews.get(previewId);
    if (action !== 'preview' && (action !== 'resolve' || !preview || !Array.isArray(threadIds) ||
        !threadIds.length || threadIds.length > 100 || new Set(threadIds).size !== threadIds.length ||
        threadIds.some(id=>typeof id !== 'string'))) throw conflict('Preview and select the threads to resolve.');
    const result = await gh(['api','graphql','-f','query='+query,'-f','owner='+repo.owner,
      '-f','repo='+repo.name,'-F','number='+prNumber]);
    const repository = result.data?.repository;
    const pr = repository?.pullRequest;
    if (!result.ok || result.err || result.errors?.length || repository?.nameWithOwner?.toLowerCase() !== repo.slug.toLowerCase() ||
        pr?.number !== prNumber || pr.state !== 'OPEN' || pr.isDraft !== false || pr.headRefOid !== headSha ||
        !pr.comments?.nodes || !pr.reviewThreads?.nodes || pr.reviewThreads.pageInfo?.hasNextPage !== false) {
      throw conflict('PR changed or thread list incomplete. Check GitHub.');
    }
    const status = parseAutofixStatus(pr.comments.nodes.filter(c=>isCrAuthor(c.author?.login)));
    if (status?.phase !== 'completed') throw conflict('Could not verify a completed CodeRabbit Autofix.');
    const open = pr.reviewThreads.nodes.filter(t=>t.isResolved === false && isCrAuthor(t.comments.nodes[0]?.author?.login));
    const candidates = open.filter(t=>Date.parse(t.comments.nodes[0].createdAt) <= status.at);
    const fingerprint = createHash('sha256').update(JSON.stringify([ref,status.at,candidates])).digest('hex');
    if (action === 'preview') {
      const id = randomUUID();
      if (previews.size >= 100) previews.delete(previews.keys().next().value);
      previews.set(id,{fingerprint, expires:now()+300000});
      return {ok:true, previewId:id, threads:candidates.map(t=>({
        id:t.id, path:t.path, line:t.line, replies:t.comments.totalCount-1,
        excerpt:t.comments.nodes[0].body.replace(/<!--[^]*?-->/g,'').trim().slice(0,500)
      }))};
    }
    if (preview.expires <= now() || preview.fingerprint !== fingerprint ||
        !threadIds.every(id=>candidates.some(t=>t.id===id))) throw conflict('Threads changed. Preview them again.');
    previews.delete(previewId);
    let resolved = 0;
    for (const id of threadIds) {
      const r = await gh(['api','graphql','-f','query='+mutation,'-f','id='+id]);
      const thread = r.data?.resolveReviewThread?.thread;
      if (!r.ok || r.err || r.errors?.length || thread?.id !== id || thread.isResolved !== true) {
        throw conflict('Confirmed '+resolved+' of '+threadIds.length+' resolutions. Refresh before retrying.');
      }
      resolved++;
    }
    const remainingNew = open.length-candidates.length;
    update(repo,ref,candidates.length-resolved,remainingNew);
    return {ok:true,resolved,remainingNew};
  };
}
