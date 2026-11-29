// 依存更新が「成果物 (= リリース/デプロイで利用者に届くもの) を変えるか」を、推測ではなく
// ビルドして確かめる。web app なら deploy 対象、plugin なら配布される main.js、
// GitHub Action なら commit される dist が成果物。
//
// 成果物が変われば merge 後にリリース/デプロイが要り、変わらなければ merge で終わる。
// この判定が landing-dep-bumps の needs-release / no-release ラベルの根拠になる。
//
//   node artifact-diff.mjs                       # cwd の repo を origin/main..HEAD で比較
//   node artifact-diff.mjs <repo-dir>            # 指定 repo
//   node artifact-diff.mjs <repo-dir> --base origin/main --head my-branch
//   node artifact-diff.mjs <repo-dir> --artifact main.js,styles.css,manifest.json   # 複数は comma 区切り
//   node artifact-diff.mjs <repo-dir> --base X --head X   # 同じ commit を 2 回 build して決定性だけ確かめる
//   node artifact-diff.mjs <repo-dir> --workdir <dir>     # build する場所 (既定 ~/.cache/harden-deps-artifact)
//   node artifact-diff.mjs <repo-dir> --keep <dir>        # build ごとの成果物を <dir>/<base|head|base2>/ に残す
//
// repo 側の宣言 (package.json)。無ければ既定値を使う:
//   "hardenDeps": {
//     "artifact": ["dist"],                 // 比べる file / dir (repo root からの相対)
//     "build": "pnpm build",                // 既定は lockfile から決める
//     "install": "pnpm install --frozen-lockfile",
//     "exclude": [                          // 配信されない file。glob (*, **, ?)
//       { "files": "dist/*/.vite/**", "reason": "..." }
//     ],
//     "normalize": [                        // 配信されるがビルドごとに変わる値
//       { "files": "out/sitemap.xml", "pattern": "<lastmod>[^<]*</lastmod>", "replace": "<lastmod/>", "reason": "..." },
//       { "valueFrom": ".next/BUILD_ID", "replace": "BUILD_ID", "reason": "..." }
//     ]
//   }
// exclude / normalize は本物の差分を隠しうる。何を除外・置換したかは毎回出力する。
// pattern は正規表現 (g)。valueFrom は build 後の作業 dir にある file の中身 (前後の空白は除く) を
// 文字列としてそのまま置換する。どちらも file の中身 (UTF-8 として読めるもの) と path の両方に効く。
//
// base / head / base2 は同じ path で順に build する。build の出力が checkout 先の絶対 path に
// 左右される (wrangler.json の configPath、Next.js の chunk 分割など) ので、場所を変えると
// 中身が同じでも成果物が違って見える。場所をそろえれば、比べているのは commit の違いだけになる。
//
// 注意: base と head の worktree で repo の install と build をそのまま実行する。
// 信頼している repo にだけ使う。
//
// exit code: 0 = 成果物は同一 / 1 = 成果物が変わる / 2 = 判定不能 (ビルド失敗・非決定的)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";

const DEFAULTS = {
  artifact: ["dist"],
  exclude: [],
  normalize: [],
};

// build / install を宣言していない repo は lockfile から決める。
// lockfile は commit ごとに変わりうる (npm から pnpm へ移った直後など) ので、build する worktree で見る。
const PACKAGE_MANAGERS = [
  { lockfile: "pnpm-lock.yaml", install: "pnpm install --frozen-lockfile", build: "pnpm build" },
  { lockfile: "package-lock.json", install: "npm ci", build: "npm run build" },
  { lockfile: "yarn.lock", install: "yarn install --immutable", build: "yarn build" },
  { lockfile: "bun.lock", install: "bun install --frozen-lockfile", build: "bun run build" },
];

const argv = process.argv.slice(2);
const flags = {};
const positional = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith("--")) flags[argv[i].slice(2)] = argv[++i];
  else positional.push(argv[i]);
}

const repo = resolve(positional[0] ?? ".");
const name = basename(repo);
const log = (m) => console.log(`artifact-diff: ${m}`);
const die = (m) => {
  console.error(`artifact-diff: ${m}`);
  process.exit(2);
};

function git(args, cwd = repo) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function config() {
  try {
    const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    return { ...DEFAULTS, ...(pkg.hardenDeps ?? {}) };
  } catch {
    return DEFAULTS;
  }
}

const cfg = config();
const artifacts = flags.artifact ? flags.artifact.split(",").map((a) => a.trim()).filter(Boolean) : cfg.artifact;
const buildCmd = flags.build ?? cfg.build;
const installCmd = flags.install ?? cfg.install;

// `*` と `?` は `/` をまたがない。`**` はまたぐ。
function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        re += "(?:.*/)?";
      } else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const excludes = cfg.exclude.map((e) => {
  const rule = typeof e === "string" ? { files: e } : e;
  if (!rule.files) die(`hardenDeps.exclude に files が無い: ${JSON.stringify(e)}`);
  return { ...rule, re: globToRegExp(rule.files) };
});

const normalizes = cfg.normalize.map((n) => {
  if (typeof n.replace !== "string" || !!n.pattern === !!n.valueFrom) {
    die(`hardenDeps.normalize は pattern か valueFrom の片方と replace を持つ: ${JSON.stringify(n)}`);
  }
  return {
    ...n,
    re: n.files ? globToRegExp(n.files) : null,
    label: n.reason ?? (n.pattern ? `/${n.pattern}/ -> ${n.replace}` : `${n.valueFrom} の値 -> ${n.replace}`),
  };
});

let baseRef = flags.base;
if (!baseRef) {
  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    try {
      git(["rev-parse", "--verify", "--quiet", candidate]);
      baseRef = candidate;
      break;
    } catch {}
  }
}
if (!baseRef) die("base ref が決まらない。--base で指定する");
const headRef = flags.head ?? "HEAD";

const baseSha = git(["rev-parse", baseRef]);
const headSha = git(["rev-parse", headRef]);
const sameCommit = baseSha === headSha;

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile()) out.push(full);
  }
  return out;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
// 置換した結果と、置換した箇所の数を返す。
const replaceAll = (s, re, to) => {
  let n = 0;
  const out = s.replace(re, () => {
    n++;
    return to;
  });
  return [out, n];
};
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// valueFrom の値は build ごとに違うので、build した dir から読む。
// 短すぎる値は無関係な箇所まで置換して本物の差分を隠すので、拒否する。
function resolveNormalizers(root) {
  return normalizes.map((n) => {
    if (!n.valueFrom) return { ...n, apply: (s) => replaceAll(s, new RegExp(n.pattern, "g"), n.replace) };
    const file = join(root, n.valueFrom);
    if (!existsSync(file)) die(`normalize の valueFrom が見つからない: ${n.valueFrom}`);
    const value = readFileSync(file, "utf8").trim();
    if (value.length < 8) die(`normalize の valueFrom の値が短すぎる (${value.length} 文字): ${n.valueFrom}`);
    const re = new RegExp(escapeRegExp(value), "g");
    return { ...n, apply: (s) => replaceAll(s, re, n.replace) };
  });
}

// 成果物を {相対 path -> 中身の sha256} にする。
// path は実際の名前のまま持つ。内容ハッシュ付きの名前 (index-ZE4NK5WK.js) を
// 正規表現で潰すと、ハッシュに `-` が入る形 (index-tz9-vB7b.js) や、本当に
// ハイフンを含む名前と区別できない。名前の対応付けは差分表示のときだけ行う。
//
// あわせて、除外した file と、normalize で書き換えた file / 箇所の数を返す。
function hashArtifact(root) {
  const files = new Map();
  const excluded = [];
  const normalizers = resolveNormalizers(root);
  const touched = normalizers.map(() => ({ files: 0, count: 0 }));
  for (const a of artifacts) {
    const target = join(root, a);
    if (!existsSync(target)) die(`成果物が見つからない: ${a} (--artifact か package.json の hardenDeps.artifact で指定する)`);
    const entries = statSync(target).isDirectory() ? walk(target) : [target];
    for (const f of entries) {
      let path = relative(root, f).split(sep).join("/");
      const ex = excludes.find((e) => e.re.test(path));
      if (ex) {
        excluded.push({ path, why: ex.reason ?? ex.files });
        continue;
      }
      let buf = readFileSync(f);
      let text;
      try {
        text = utf8.decode(buf);
      } catch {}
      normalizers.forEach((n, i) => {
        if (n.re && !n.re.test(path)) return;
        const [nextPath, inPath] = n.apply(path);
        path = nextPath;
        let inText = 0;
        if (text !== undefined) [text, inText] = n.apply(text);
        if (inPath + inText > 0) {
          touched[i].files++;
          touched[i].count += inPath + inText;
        }
      });
      if (text !== undefined) buf = Buffer.from(text, "utf8");
      if (files.has(path)) die(`normalize の結果、別の file が同じ path になった: ${path}`);
      files.set(path, createHash("sha256").update(buf).digest("hex"));
    }
  }
  return { files, excluded, touched };
}

// 何を比較から外したかを必ず出す。ここが見えないと、除外や正規化が本物の差分を隠しても気づけない。
function report(tag, { excluded, touched }) {
  if (excluded.length > 0) {
    log(`${tag}: 比較から除外 ${excluded.length} file`);
    for (const e of excluded.sort((a, b) => a.path.localeCompare(b.path))) log(`  - ${e.path} (${e.why})`);
  }
  normalizes.forEach((n, i) => {
    log(`${tag}: 正規化 "${n.label}": ${touched[i].files} file / ${touched[i].count} 箇所`);
  });
}

// 内容ハッシュ付きの名前は中身が変わると名前ごと変わるので、消えた path と増えた path を
// 対にして rename として見せる。ハッシュ部分は `-` を含むことがある (index-tz9-vB7b.js) ので
// 区切り位置は決め打ちできない。同じ dir・同じ拡張子の中で、基底名の共通接頭辞が最も長い
// ものを選ぶ。あくまで表示のためで、成果物が変わったという判定には使わない。
function pairRenames(removed, added) {
  const parts = (p) => {
    const b = basename(p);
    const ext = extname(b);
    return { dir: dirname(p), ext, head: b.slice(0, b.length - ext.length) };
  };
  const commonPrefix = (a, b) => {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return i;
  };
  const scored = [];
  for (const r of removed) {
    const pr = parts(r);
    for (const a of added) {
      const pa = parts(a);
      if (pa.dir !== pr.dir || pa.ext !== pr.ext) continue;
      const score = commonPrefix(pr.head, pa.head);
      if (score > 0) scored.push({ score, r, a });
    }
  }
  scored.sort((x, y) => y.score - x.score);
  const pairs = [];
  for (const { r, a } of scored) {
    if (!removed.has(r) || !added.has(a)) continue;
    pairs.push([r, a]);
    removed.delete(r);
    added.delete(a);
  }
  return pairs;
}

function showDiff(from, to) {
  const removed = new Set([...from.keys()].filter((k) => !to.has(k)));
  const added = new Set([...to.keys()].filter((k) => !from.has(k)));
  for (const [r, a] of pairRenames(removed, added)) log(`  R ${r} -> ${a}`);
  for (const k of [...from.keys()].sort()) {
    if (to.has(k) && to.get(k) !== from.get(k)) log(`  M ${k}`);
  }
  for (const k of [...removed].sort()) log(`  D ${k}`);
  for (const k of [...added].sort()) log(`  A ${k}`);
}

const overall = (files) => {
  const h = createHash("sha256");
  for (const k of [...files.keys()].sort()) h.update(`${k}\0${files.get(k)}\0`);
  return h.digest("hex");
};

// 同じ repo に対して並行に走らせても衝突しないよう、実行ごとに一時 dir を切る。
// その中の build dir は実行中ずっと同じ path を使い回す。basename は repo 名にそろえる
// (dir 名から project 名を推測する tool がある)。
const workRoot = resolve(flags.workdir ?? process.env.HARDEN_DEPS_ARTIFACT_DIR ?? join(homedir(), ".cache", "harden-deps-artifact"));
mkdirSync(workRoot, { recursive: true });
const runDir = mkdtempSync(join(workRoot, `${name}-`));
const buildDir = join(runDir, name);
let checkedOut = false;

function removeWorktree() {
  if (!checkedOut) return;
  try {
    git(["worktree", "remove", "--force", buildDir]);
  } catch {}
  rmSync(buildDir, { recursive: true, force: true });
  checkedOut = false;
}

function detectCommands(dir) {
  const pm = PACKAGE_MANAGERS.find((p) => existsSync(join(dir, p.lockfile)));
  return {
    install: installCmd ?? pm?.install ?? die("lockfile が無く install が決まらない。--install か hardenDeps.install で指定する"),
    build: buildCmd ?? pm?.build ?? die("lockfile が無く build が決まらない。--build か hardenDeps.build で指定する"),
  };
}

// この script を起動した shell の toolchain (PATH 上の node など) を子に引き継ぐと、repo が
// mise.toml で宣言した version と食い違う (engines で install が落ちる、別の Node で build される)。
// mise があれば build dir の宣言で実行する。
const mise = (() => {
  try {
    execFileSync("mise", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

function run(cmd, opts = {}) {
  const [file, args] = mise ? ["mise", ["exec", "-C", buildDir, "--", "sh", "-c", cmd]] : ["sh", ["-c", cmd]];
  return execFileSync(file, args, { cwd: buildDir, stdio: "pipe", encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...opts });
}

function buildAt(sha, tag) {
  removeWorktree();
  git(["worktree", "add", "--detach", buildDir, sha]);
  checkedOut = true;
  const cmd = detectCommands(buildDir);
  log(`${tag}: ${sha.slice(0, 12)} を build (${cmd.install} && ${cmd.build})`);
  try {
    log(`${tag}: node ${run("node --version").trim()}${mise ? " (mise exec)" : ""}`);
    run(cmd.install);
    run(cmd.build);
  } catch (e) {
    console.error(`${e.stdout ?? ""}${e.stderr ?? ""}`.slice(-3000) || e.message);
    die(`${tag} のビルドに失敗した (${buildDir})`);
  }
  const result = hashArtifact(buildDir);
  report(tag, result);
  if (flags.keep) {
    // 差分の中身を見るために、build ごとの成果物 (正規化前) を残す
    for (const a of artifacts) cpSync(join(buildDir, a), join(resolve(flags.keep), tag, a), { recursive: true });
    log(`${tag}: 成果物を ${join(resolve(flags.keep), tag)} に残した`);
  }
  return result.files;
}

process.on("exit", () => {
  removeWorktree();
  rmSync(runDir, { recursive: true, force: true });
});
// 中断されても worktree を残さない (exit handler は signal では走らない)
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(2));

log(`repo=${name} base=${baseRef} head=${headRef} artifact=${artifacts.join(",")}`);
log(`build dir=${buildDir} (base / head とも同じ path で build する)`);
if (sameCommit) log(`base と head が同じ commit (${baseSha.slice(0, 12)})。2 回 build して決定性を確かめる`);
const baseFiles = buildAt(baseSha, "base");
const headFiles = buildAt(headSha, sameCommit ? "base2" : "head");
const baseHash = overall(baseFiles);
const headHash = overall(headFiles);
log(`base ${artifacts.join(",")} sha256 ${baseHash.slice(0, 16)} (${baseFiles.size} file)`);
log(`head ${artifacts.join(",")} sha256 ${headHash.slice(0, 16)} (${headFiles.size} file)`);

const nondeterministic = (base2Files) => {
  console.error("artifact-diff: base を 2 回 build して成果物が一致しない = ビルドが非決定的。判定不能");
  console.error("artifact-diff: 2 回の build で違った file:");
  showDiff(baseFiles, base2Files);
  console.error("artifact-diff: ビルド側で非決定性 (timestamp / 並び順 / 乱数 id など) を潰すか、配信されない file は");
  console.error("artifact-diff: hardenDeps.exclude、配信されるがビルドごとに変わる値は hardenDeps.normalize で宣言する");
  process.exit(2);
};

if (baseHash === headHash) {
  if (sameCommit) log("=> 2 回の build で成果物は同一。ビルドは決定的");
  else log("=> 成果物は同一。リリース/デプロイは不要 (no-release)");
  process.exit(0);
}
if (sameCommit) nondeterministic(headFiles);

// 差が出たときだけ、それがビルドの非決定性ではないことを確かめる。
// ここを飛ばすと、毎回変わるビルドを「更新のせい」と誤読する。
log("差が出たので base をもう一度 build して、ビルドが決定的か確かめる");
const base2Files = buildAt(baseSha, "base2");
if (overall(base2Files) !== baseHash) nondeterministic(base2Files);

showDiff(baseFiles, headFiles);
log("=> 成果物が変わる。merge 後にリリース/デプロイが要る (needs-release)");
process.exit(1);
