const API = "https://api.github.com";
function headers(env) {
  if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN_secret_missing");
  return { authorization: "Bearer " + env.GITHUB_TOKEN, accept: "application/vnd.github+json", "content-type": "application/json", "x-github-api-version": "2022-11-28", "user-agent": "openmanus-v2" };
}
async function gh(env, path, init = {}) {
  const response = await fetch(API + path, { ...init, headers: { ...headers(env), ...init.headers } });
  if (!response.ok) throw new Error("github_http_" + response.status + ":" + (await response.text()).slice(0, 900));
  return response.status === 204 ? null : response.json();
}
export async function getBranch(env, repo, branch) { return gh(env, "/repos/" + repo + "/branches/" + encodeURIComponent(branch)); }
async function repositoryTree(env,repo,commitSha) {
  const commit=await gh(env,"/repos/"+repo+"/git/commits/"+commitSha);
  const tree=await gh(env,"/repos/"+repo+"/git/trees/"+commit.tree.sha+"?recursive=1");
  if(tree.truncated) throw new Error("repository_tree_truncated");
  return tree.tree.filter((item)=>item.type==="blob").map((item)=>({path:item.path,sha:item.sha,size:item.size||0,mode:item.mode}));
}
export async function listRepositoryFiles(env,repo,commitSha) {
  const files=await repositoryTree(env,repo,commitSha);
  return files.slice(0,500).map(({path,size})=>({path,size}));
}
async function readBlobChunks(env, repo, sha) {
  const blob = await gh(env, "/repos/" + repo + "/git/blobs/" + sha);
  if(blob.encoding!=="base64"||typeof blob.content!=="string") throw new Error("unsupported_blob_encoding");
  const encoded=blob.content.replace(/\s/g,""),chunks=[];
  for(let i=0;i<encoded.length;i+=87380) {
    const part=encoded.slice(i,i+87380);
    const bytes=Uint8Array.from(atob(part),c=>c.charCodeAt(0));
    chunks.push(bytes);
  }
  const length=chunks.reduce((n,c)=>n+c.length,0),joined=new Uint8Array(length);
  let offset=0; for(const chunk of chunks){joined.set(chunk,offset);offset+=chunk.length;}
  return new TextDecoder("utf-8",{fatal:true}).decode(joined);
}
export async function readRepositoryFiles(env,repo,commitSha,paths) {
  if(!Array.isArray(paths)||paths.length>8) throw new Error("read_path_limit_exceeded");
  const tree=await repositoryTree(env,repo,commitSha),result=[];
  for(const path of [...new Set(paths)]) {
    if(typeof path!=="string"||path.startsWith("/")||path.includes("\\")||path.split("/").includes("..")) throw new Error("invalid_repository_path");
    const entry=tree.find(item=>item.path===path);
    if(!entry) throw new Error("file_not_found:"+path);
    if(entry.size>160000) throw new Error("file_context_limit_exceeded:"+path);
    result.push({path,content:await readBlobChunks(env,repo,entry.sha)});
  }
  if(result.reduce((n,f)=>n+f.content.length,0)>240000) throw new Error("total_context_limit_exceeded");
  return result;
}
export async function createBranch(env, repo, branch, sha) {
  if(branch==="main"||branch.startsWith("main/")) throw new Error("protected_branch_write_denied");
  await gh(env, "/repos/" + repo + "/git/refs", { method: "POST", body: JSON.stringify({ ref: "refs/heads/" + branch, sha }) });
}
export async function patchFiles(env, repo, baseSha, branch, patches) {
  if(branch==="main"||branch.startsWith("main/")) throw new Error("protected_branch_write_denied");
  if(!Array.isArray(patches)||patches.length<1||patches.length>20) throw new Error("patch_count_out_of_range");
  const commit = await gh(env, "/repos/" + repo + "/git/commits/" + baseSha);
  const tree = await gh(env, "/repos/" + repo + "/git/trees/" + commit.tree.sha + "?recursive=1");
  if(tree.truncated) throw new Error("repository_tree_truncated");
  const entries = [], changes = [], seen = new Set();
  for (const patch of patches) {
    if(typeof patch.path!=="string"||patch.path.startsWith("/")||patch.path.includes("\\")||patch.path.split("/").includes("..")||seen.has(patch.path)) throw new Error("invalid_or_duplicate_patch_path");
    seen.add(patch.path);
    const existing = tree.tree.find((item) => item.path === patch.path && item.type === "blob");
    if (patch.action === "create" && existing) throw new Error("file_already_exists:" + patch.path);
    if (patch.action !== "create" && patch.action !== "patch") throw new Error("unsupported_patch_action");
    if (patch.action === "patch" && !existing) throw new Error("file_not_found:" + patch.path);
    const before = existing ? await readBlobChunks(env, repo, existing.sha) : "";
    let after;
    if (patch.action === "create") after = patch.content;
    else {
      if (typeof patch.search !== "string" || !patch.search || typeof patch.replace!=="string") throw new Error("exact_search_and_replace_required:" + patch.path);
      const count = before.split(patch.search).length - 1;
      if (count !== 1) throw new Error("patch_match_count_" + count + ":" + patch.path);
      after = before.replace(patch.search, patch.replace);
    }
    if (typeof after !== "string") throw new Error("patch_content_required:" + patch.path);
    const lines = after ? after.split(/\r?\n/).length - (after.endsWith("\n") ? 1 : 0) : 0;
    if (lines > 500) throw new Error("file_line_limit_exceeded:" + patch.path + ":" + lines);
    if (/\bgh[pousr]_[A-Za-z0-9]{30,}\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(after)) throw new Error("secret_pattern_detected:" + patch.path);
    const blob = await gh(env, "/repos/" + repo + "/git/blobs", { method: "POST", body: JSON.stringify({ content: after, encoding: "utf-8" }) });
    entries.push({ path: patch.path, mode: existing?.mode || "100644", type: "blob", sha: blob.sha });
    changes.push({ path: patch.path, status: existing ? "modified" : "added", before: before.slice(0, 18000), after: after.slice(0, 18000) });
  }
  const nextTree = await gh(env, "/repos/" + repo + "/git/trees", { method: "POST", body: JSON.stringify({ base_tree: commit.tree.sha, tree: entries }) });
  const nextCommit = await gh(env, "/repos/" + repo + "/git/commits", { method: "POST", body: JSON.stringify({ message: "feat: implement requested code task", tree: nextTree.sha, parents: [baseSha] }) });
  const ref = branch.split("/").map(encodeURIComponent).join("/");
  await gh(env, "/repos/" + repo + "/git/refs/heads/" + ref, { method: "PATCH", body: JSON.stringify({ sha: nextCommit.sha, force: false }) });
  return { headSha: nextCommit.sha, changes };
}
export async function waitForChecks(env, repo, sha) {
  for (let i = 0; i < 40; i++) {
    const result = await gh(env, "/repos/" + repo + "/actions/runs?head_sha=" + sha + "&per_page=10");
    const run = (result.workflow_runs || []).find((item) => item.head_sha === sha);
    if (run?.status === "completed") {
      if (run.conclusion !== "success") throw new Error("ci_failed:" + run.html_url + ":" + run.conclusion);
      const artifacts = await gh(env, "/repos/" + repo + "/actions/runs/" + run.id + "/artifacts");
      return { runId: run.id, runUrl: run.html_url, artifacts: (artifacts.artifacts || []).map((a) => ({ name: a.name, url: "https://github.com/" + repo + "/actions/runs/" + run.id + "/artifacts/" + a.id })) };
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error("ci_run_timeout_or_not_found");
}
export async function createPullRequest(env, repo, branch, title, body) {
  return gh(env, "/repos/" + repo + "/pulls", { method: "POST", body: JSON.stringify({ title, head: branch, base: "main", body, draft: false }) });
}
