/*!
 * gh-push.js — 当本机 git 走 HTTPS 被卡住时，用 GitHub Git Data API 直接提交整个工作区
 * 用法：GITHUB_TOKEN=ghp_xxx node tools/gh-push.js "提交说明"
 */
const fs = require('fs'), path = require('path'), os = require('os');
const { execFileSync } = require('child_process');

const REPO = 'dbsquared/1attempt100marks';
const TOKEN = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN ||
  (fs.existsSync(path.join(os.homedir(), '.gh_token_1a1m'))
    ? fs.readFileSync(path.join(os.homedir(), '.gh_token_1a1m'), 'utf8').trim() : ''));
const MSG = process.argv[2] || 'update from WorkBuddy';
const root = path.join(__dirname, '..');

if (!TOKEN) { console.error('缺少 GITHUB_TOKEN'); process.exit(1); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ghpush-'));
function curl(method, url, body) {
  const args = ['-s', '-m', '120', '-X', method,
    '-H', 'Authorization: Bearer ' + TOKEN,
    '-H', 'Accept: application/vnd.github+json',
    '-H', 'X-GitHub-Api-Version: 2022-11-28'];
  let f = null;
  if (body !== undefined) {
    f = path.join(tmp, 'body.json');
    fs.writeFileSync(f, JSON.stringify(body));
    args.push('-d', '@' + f.replace(/\\/g, '/'));
  }
  args.push(url);
  let out;
  try {
    out = execFileSync('curl', args, { maxBuffer: 64 * 1024 * 1024 }).toString();
  } catch (e) {
    /* execFileSync 的 e.message 会带完整命令行（含 -H Authorization: Bearer <token>）。
       重新抛一个干净错误：既不泄露 token，也不会让输出触发敏感内容拦截。 */
    const err = new Error('curl ' + method + ' ' + url.replace(API, '') + ' 失败（状态 ' + (e.status || e.code || '?') + '）');
    err.status = e.status;
    throw err;
  }
  try { return JSON.parse(out); } catch (e) { return { raw: out }; }
}
const API = 'https://api.github.com/repos/' + REPO;

/* 0. 仓库为空时，先用 Contents API 建一个初始提交（Git Data API 不能操作空仓库） */
const meta = curl('GET', 'https://api.github.com/repos/' + REPO);
const BRANCH = (meta && meta.default_branch) || 'main';
if (!curl('GET', API + '/git/ref/heads/' + BRANCH).object) {
  const first = { path: 'README.md', message: 'init', content: Buffer.from('# ' + REPO + '\n').toString('base64') };
  const r0 = curl('PUT', API + '/contents/README.md', first);
  if (!r0.commit) { console.error('初始化空仓库失败: ' + JSON.stringify(r0).slice(0, 300)); process.exit(1); }
  console.log('空仓库已初始化（分支 ' + BRANCH + '）');
}

/* 1. 收集文件 */
const SKIP = new Set(['.git', 'node_modules', '.workbuddy', '.chromeprofile']);
/* 生成物不提交：tools/_*preview*.html 是核对用的临时页面（内嵌原卷图，体积大） */
const SKIP_RE = [/^tools\/_[^/]*preview[^/]*\.html$/i];
/* A1M_SKIP=前缀1,前缀2 —— 临时排除某些路径（例如另一个会话正在写、还没写完的文件）。
   注意：被排除的路径必须是「远程本来就没有」的，否则会在远程被删掉。 */
const SKIP_PREFIX = (process.env.A1M_SKIP || '').split(',').map(s => s.trim()).filter(Boolean);
const files = [];
const skipped = [];
(function walk(dir, rel) {
  for (const name of fs.readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = path.join(dir, name), r = (rel ? rel + '/' + name : name).replace(/\\/g, '/');
    if (fs.statSync(full).isDirectory()) walk(full, rel ? rel + '/' + name : name);
    else if (SKIP_RE.some(re => re.test(r))) skipped.push(r);
    else if (SKIP_PREFIX.some(p => r.indexOf(p) === 0)) skipped.push(r);
    else files.push({ path: r, full });
  }
})(root, '');
if (skipped.length) console.log('跳过 ' + skipped.length + ' 个文件：' + skipped.join(', '));
console.log('待提交文件 ' + files.length + ' 个');

/* 2. 逐个建 blob —— 先跟远程 tree 比 git blob sha，一致就复用，省掉重复上传
      （assets/originals 里有 60MB 的 PDF，每次全传一遍既慢又容易撞上 GitHub 的偶发 400） */
const crypto = require('crypto');
function blobSha(buf) {
  return crypto.createHash('sha1').update('blob ' + buf.length + '\0').update(buf).digest('hex');
}
const remoteSha = {};
(function loadRemoteTree() {
  const rt = curl('GET', API + '/git/trees/' + BRANCH + '?recursive=1');
  (rt.tree || []).forEach(e => { if (e.type === 'blob') remoteSha[e.path] = e.sha; });
})();

function makeBlob(fp, buf) {
  const body = { content: buf.toString('base64'), encoding: 'base64' };
  for (let attempt = 1; attempt <= 4; attempt++) {
    let r = null;
    try {
      r = curl('POST', API + '/git/blobs', body);
    } catch (e) {
      /* 网络类错误（curl 55 / 28 等）以前会让 execFileSync 直接抛穿循环，
         「重试 4 次」形同虚设。这里接住，只打状态码，不打印 e.message。 */
      if (attempt === 4) {
        console.error('\nblob 失败 ' + fp + '（curl 连续 4 次报错，最后状态 ' + (e.status || e.code || '?') + '）');
        process.exit(1);
      }
      process.stdout.write('!');
      continue;
    }
    if (r && r.sha) return r.sha;
    const msg = JSON.stringify(r || {}).slice(0, 160);
    if (attempt === 4) { console.error('blob 失败 ' + fp + '（重试 4 次）: ' + msg); process.exit(1); }
    process.stdout.write('!');
  }
}

const tree = [];
let reused = 0;
for (const f of files) {
  const rel = f.path.replace(/\\/g, '/');
  const buf = fs.readFileSync(f.full);
  const sha = blobSha(buf);
  if (remoteSha[rel] === sha) { tree.push({ path: rel, mode: '100644', type: 'blob', sha }); reused++; process.stdout.write('='); continue; }
  tree.push({ path: rel, mode: '100644', type: 'blob', sha: makeBlob(rel, buf) });
  process.stdout.write('.');
}
console.log('\nblob 完成（复用 ' + reused + ' 个未改动文件，上传 ' + (files.length - reused) + ' 个）');

/* 3. 建 tree */
const t = curl('POST', API + '/git/trees', { tree });
if (!t.sha) { console.error('tree 失败: ' + JSON.stringify(t).slice(0, 300)); process.exit(1); }

/* 4. 当前分支指向 */
const ref = curl('GET', API + '/git/ref/heads/' + BRANCH);
const parents = ref.object && ref.object.sha ? [ref.object.sha] : [];

/* 5. 提交 */
const c = curl('POST', API + '/git/commits', { message: MSG, tree: t.sha, parents });
if (!c.sha) { console.error('commit 失败: ' + JSON.stringify(c).slice(0, 300)); process.exit(1); }

/* 6. 移动分支指针 */
let r2 = curl('PATCH', API + '/git/refs/heads/' + BRANCH, { sha: c.sha });
if (!r2.object) r2 = curl('POST', API + '/git/refs', { ref: 'refs/heads/' + BRANCH, sha: c.sha });
if (!r2.object) { console.error('更新 ref 失败: ' + JSON.stringify(r2).slice(0, 300)); process.exit(1); }

console.log('✓ 已提交 ' + c.sha.slice(0, 7) + ' → ' + BRANCH + '（' + files.length + ' 个文件）');
console.log('  https://github.com/' + REPO + '/commit/' + c.sha);
