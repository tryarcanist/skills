#!/usr/bin/env node
// Run one Arcanist review on a pull request and print the result as JSON.
//
// Backends:
//   cli  - `arcanist review <pr> --wait --json` (needs the arcanist CLI, logged in)
//   gh   - `gh` only: comment `@<app> /review`, poll the "Arcanist review" check, read the summary and threads
//   auto - cli when `arcanist auth whoami` works, else gh (default)
//
// Output (stdout, one JSON object):
//   { backend, repo, pr, headSha, verdict, headline, blocking, findings: [{ file, line, title, body, blocksMerge, threadId }] }
//   A finding the summary lists with no inline thread (anchored outside the diff) has threadId null;
//   one on a file the PR deletes also has file and line null.
// Exit codes: 0 no blocking finding, 1 blocking finding, 2 usage or tool error, 3 timeout.
//
// --no-trigger  wait for a review that is already running instead of asking for one.
// --any-head    accept the latest published review on an earlier commit of the PR (a workspace can
//               turn off "Review each push of new commits"); the result names the reviewed head.
// With the trigger on, the mention is posted only when the head has no "Arcanist review" check yet;
// a queued or running review is waited on, never requested twice.
// ARCANIST_REVIEW_APP  JSON for another Arcanist deployment's GitHub App: {"bot","check","marker","mention"}.
//               With the cli backend that needs ARCANIST_API_URL and ARCANIST_TOKEN for that deployment.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// REST reports the bot as "arcanist[bot]"; GraphQL reports it as "arcanist". `botLogin` matches both.
const DEFAULT_APP = {
  bot: "arcanist[bot]",
  check: "Arcanist review",
  marker: "arcanist-review:v1",
  mention: "@tryarcanist /review",
};
const APP_FIELDS = Object.keys(DEFAULT_APP);

function resolveApp() {
  const raw = process.env.ARCANIST_REVIEW_APP?.trim();
  if (!raw) return DEFAULT_APP;
  let app;
  try {
    app = JSON.parse(raw);
  } catch {
    usage("ARCANIST_REVIEW_APP must be JSON");
  }
  for (const field of APP_FIELDS) {
    if (typeof app?.[field] !== "string" || app[field].trim() === "") usage(`ARCANIST_REVIEW_APP needs a ${field} string`);
  }
  return app;
}
const HOLD_HEADLINE = "Hold off on merging";
const READY_HEADLINE = "Ready to merge";

function mergeTierMarker(reviewMarker) {
  const match = /^arcanist-review(-[a-z]+)?:v\d+$/.exec(reviewMarker);
  if (!match) return null;
  return `arcanist-review-merge-tier${match[1] ?? ""}:v1`;
}

function readMergeTier(body, reviewMarker, head) {
  const name = mergeTierMarker(reviewMarker);
  if (!name) return null;
  const marker = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<!-- ${marker} head=${head} tier=(\\w+) -->`).exec(body);
  if (match?.[1] === "merge" || match?.[1] === "merge_with_follow_ups" || match?.[1] === "do_not_merge") return match[1];
  return null;
}

function blocksMerge(tier, headline, conclusion) {
  if (tier === "do_not_merge") return true;
  if (tier === "merge" || tier === "merge_with_follow_ups") return false;
  return headline === HOLD_HEADLINE || (headline === null && conclusion === "action_required");
}

function headlineFor(tier, heading) {
  if (tier === "do_not_merge") return HOLD_HEADLINE;
  if (tier === "merge" || tier === "merge_with_follow_ups") return READY_HEADLINE;
  return heading;
}

const USAGE =
  "usage: arcanist-review.mjs [<pr-url|number>] [--repo owner/repo] [--backend auto|cli|gh] [--timeout seconds] [--interval seconds] [--no-trigger] [--any-head]\n";

function usage(message) {
  if (message) process.stderr.write(`error: ${message}\n`);
  process.stderr.write(USAGE);
  process.exit(2);
}

function parseArgs(argv) {
  const out = { backend: "auto", app: resolveApp(), timeout: 1800, interval: 30, trigger: true, anyHead: false };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    }
    if (arg === "--repo") out.repo = argv[(i += 1)];
    else if (arg === "--backend") out.backend = argv[(i += 1)];
    else if (arg === "--timeout") out.timeout = Number(argv[(i += 1)]);
    else if (arg === "--interval") out.interval = Number(argv[(i += 1)]);
    else if (arg === "--no-trigger") out.trigger = false;
    else if (arg === "--any-head") out.anyHead = true;
    else if (arg.startsWith("--")) usage(`unknown flag ${arg}`);
    else positional.push(arg);
  }
  if (!["auto", "cli", "gh"].includes(out.backend)) usage("--backend must be auto, cli, or gh");
  if (!Number.isFinite(out.timeout) || out.timeout <= 0) usage("--timeout must be a positive number");
  if (!Number.isFinite(out.interval) || out.interval <= 0) usage("--interval must be a positive number");
  out.pr = positional[0];
  return out;
}

function run(cmd, args, { allowFailure = false } = {}) {
  const result = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) {
    if (allowFailure) return null;
    usage(`${cmd} failed to start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    if (allowFailure) return null;
    process.stderr.write(result.stderr ?? "");
    usage(`${cmd} ${args[0]} exited ${result.status}`);
  }
  return result.stdout;
}

function gh(args) {
  return run("gh", args);
}

function resolvePr(input, repoFlag) {
  const match = input ? /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(input) : null;
  if (match) return { repo: match[1].replace(/\.git$/, ""), pr: Number(match[2]) };
  const viewArgs = [
    "pr",
    "view",
    ...(input ? [input] : []),
    ...(repoFlag ? ["--repo", repoFlag] : []),
    "--json",
    "number,url",
  ];
  const view = JSON.parse(gh(viewArgs));
  const fromUrl = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(view.url);
  return { repo: fromUrl[1], pr: view.number };
}

function headSha(repo, pr) {
  return JSON.parse(gh(["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid"])).headRefOid;
}

function cliAvailable() {
  return run("arcanist", ["auth", "whoami", "--json"], { allowFailure: true }) !== null;
}

function sleep(seconds) {
  // Synchronous sleep keeps the script dependency-free and simple to read.
  execFileSync("sleep", [String(seconds)]);
}

// Strip the folded "Agent prompt" block Arcanist appends: it is presentation, not part of the finding.
function cleanFindingBody(body) {
  return body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<details>[\s\S]*?<\/details>/g, "")
    .trim();
}

function titleOf(body) {
  const bold = /\*\*(.+?)\*\*/.exec(body);
  return bold ? bold[1].trim() : body.split("\n")[0].trim();
}

function botLogin(login) {
  return String(login ?? "").replace(/\[bot\]$/, "");
}

function botThreads(repo, pr, bot) {
  const [owner, name] = repo.split("/");
  const query = `
    query($owner: String!, $name: String!, $pr: Int!, $after: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $pr) {
          reviewThreads(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes {
              id isResolved path line originalLine
              comments(first: 1) { nodes { author { login } body } }
            }
          }
        }
      }
    }`;
  const threads = [];
  let after = null;
  for (;;) {
    const args = [
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-F",
      `owner=${owner}`,
      "-F",
      `name=${name}`,
      "-F",
      `pr=${pr}`,
    ];
    if (after) args.push("-F", `after=${after}`);
    const page = JSON.parse(gh(args)).data.repository.pullRequest.reviewThreads;
    threads.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  return threads
    .filter((thread) => botLogin(thread.comments.nodes[0]?.author?.login) === botLogin(bot))
    .map((thread) => {
      const body = cleanFindingBody(thread.comments.nodes[0].body);
      return {
        file: thread.path,
        line: thread.line ?? thread.originalLine ?? null,
        title: titleOf(body),
        body,
        threadId: thread.id,
        resolved: thread.isResolved,
      };
    });
}

function unresolvedThreads(repo, pr, bot) {
  return botThreads(repo, pr, bot)
    .filter((thread) => !thread.resolved)
    .map(({ resolved, ...finding }) => finding);
}

const SUMMARY_FINDING = /^\*\*\d+\. (.+?)\*\*(?: \(\[(link|comment)\]\((https:\/\/github\.com\/[^)]+)\)\))?$/gm;
const SOURCE_LINK = /^https:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[0-9a-f]+\/([^#]+)(?:#L(\d+))?$/;

// The summary lists every finding as "**N. Title**" followed by one of:
//   ([link](.../blob/<sha>/<path>#L<line>))  a finding on the head; one off the diff has no inline thread
//   ([comment](<thread url>))                a finding carried from an earlier head, still open at this one
//   nothing                                  a finding on a file the PR deletes
function summaryFindings(body) {
  const entries = [...String(body ?? "").matchAll(SUMMARY_FINDING)];
  return entries.map((entry, index) => {
    const start = entry.index + entry[0].length;
    const rest = body.slice(start, entries[index + 1]?.index ?? body.length);
    const end = rest.search(/^(### |<details>)/m);
    const text = cleanFindingBody(end === -1 ? rest : rest.slice(0, end));
    const title = entry[1].trim();
    const source = entry[2] === "link" ? SOURCE_LINK.exec(entry[3]) : null;
    return {
      file: source ? decodeURIComponent(source[1]) : null,
      line: source?.[2] ? Number(source[2]) : null,
      title,
      body: `**${title}**\n\n${text}`.trim(),
      threadId: null,
      carried: entry[2] === "comment",
    };
  });
}

// Unresolved inline threads, then each summary finding no unresolved thread carries. A resolved thread
// hides a finding on this head; a carried finding is still open after its thread was resolved.
function findingsFrom(threads, summaryBody) {
  const unresolved = threads.filter((thread) => !thread.resolved).map(({ resolved, ...finding }) => finding);
  const open = new Set(unresolved.map((thread) => thread.title));
  const resolved = new Map(threads.filter((thread) => thread.resolved).map((thread) => [thread.title, thread]));
  const fromSummary = summaryFindings(summaryBody).flatMap(({ carried, ...finding }) => {
    if (open.has(finding.title)) return [];
    const thread = resolved.get(finding.title);
    if (thread === undefined) return [finding];
    if (!carried) return [];
    return [{ ...finding, file: thread.file, line: thread.line, threadId: thread.threadId }];
  });
  return [...unresolved, ...fromSummary];
}

function summaryFromComment(comment, app, sha, anyHead) {
  if (comment.user?.login !== app.bot) return null;
  const body = comment.body ?? "";
  const marker = app.marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactRe = new RegExp(`<!-- ${marker} [^>]*head=${sha} verdict=(\\w+) -->`);
  const anyRe = new RegExp(`<!-- ${marker} [^>]*head=([0-9a-f]+) verdict=(\\w+) -->`);
  const exact = exactRe.exec(body);
  const any = anyHead ? anyRe.exec(body) : null;
  const match = exact ?? any;
  if (!match) return null;
  const verdict = exact ? exact[1] : any[2];
  const head = exact ? sha : any[1];
  const tier = readMergeTier(body, app.marker, head);
  const heading = /^## (.+?)(?: <a |$)/m.exec(body)?.[1]?.trim() ?? null;
  return { verdict, headline: headlineFor(tier, heading), head, tier, body };
}

function summaryFor(repo, pr, app, sha, anyHead = false) {
  const comments = JSON.parse(gh(["api", "--paginate", "--slurp", `repos/${repo}/issues/${pr}/comments`])).flat();
  for (const comment of comments.reverse()) {
    const summary = summaryFromComment(comment, app, sha, anyHead);
    if (summary) return summary;
  }
  return null;
}

// True when any check with the app's name exists on the sha: a review is queued, running, or done.
function checkExists(repo, sha, app) {
  const out = gh([
    "api",
    `repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(app.check)}&per_page=100`,
    "--jq",
    `[.check_runs[] | select(.name=="${app.check}")] | length`,
  ]).trim();
  return Number(out) > 0;
}

function completedCheck(repo, sha, app) {
  const out = gh([
    "api",
    `repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(app.check)}&per_page=100`,
    "--jq",
    `.check_runs[] | select(.name=="${app.check}" and .status=="completed") | .conclusion`,
  ]).trim();
  return out.length > 0 ? out.split("\n")[0] : null;
}

// The reviewed sha and its conclusion, or null. With anyHead and no check on the current head, the
// head named in the latest summary comment wins: it survives a rebase, and a stack parent's own
// check on an ancestor commit never stands in for this PR's review. A queued or running check on
// the current head wins over an earlier head's summary: the caller waits for it.
function findCompleted(repo, pr, head, app, anyHead) {
  const conclusion = completedCheck(repo, head, app);
  if (conclusion) return { sha: head, conclusion };
  if (!anyHead || checkExists(repo, head, app)) return null;
  const published = summaryFor(repo, pr, app, head, true);
  if (!published) return null;
  return { sha: published.head, conclusion: completedCheck(repo, published.head, app) ?? "published" };
}

function reviewViaGh(repo, pr, options) {
  const app = options.app;
  const head = headSha(repo, pr);
  const deadline = Date.now() + options.timeout * 1000;
  let done = findCompleted(repo, pr, head, app, options.anyHead);
  if (!done && options.trigger) {
    if (checkExists(repo, head, app)) {
      process.stderr.write(`a "${app.check}" check already exists on ${head.slice(0, 7)}; waiting on it\n`);
    } else {
      gh(["pr", "comment", String(pr), "--repo", repo, "--body", app.mention]);
      process.stderr.write(`posted "${app.mention}" on ${repo}#${pr} head ${head.slice(0, 7)}\n`);
    }
  }
  while (!done) {
    if (Date.now() > deadline) {
      process.stderr.write(`timed out after ${options.timeout}s waiting for "${app.check}" on ${head.slice(0, 7)}\n`);
      process.exit(3);
    }
    process.stderr.write(`waiting for "${app.check}" on ${head.slice(0, 7)}\n`);
    sleep(options.interval);
    done = findCompleted(repo, pr, head, app, options.anyHead);
  }
  const { sha, conclusion } = done;
  // The summary comment lands right after the check completes; give it a few polls.
  let summary = summaryFor(repo, pr, app, sha);
  for (let attempt = 0; !summary && attempt < 6; attempt += 1) {
    sleep(10);
    summary = summaryFor(repo, pr, app, sha);
  }
  const findings = findingsFrom(botThreads(repo, pr, app.bot), summary?.body);
  const headline = summary?.headline ?? null;
  const blocking = blocksMerge(summary?.tier ?? null, headline, conclusion);
  return {
    backend: "gh",
    repo,
    pr,
    headSha: sha,
    verdict: summary?.verdict ?? (conclusion === "success" ? "clear" : "unknown"),
    headline,
    blocking,
    findings: findings.map((finding) => ({ ...finding, blocksMerge: blocking })),
  };
}

function parseJson(text) {
  try {
    return JSON.parse(text ?? "");
  } catch {
    return null;
  }
}

function reviewViaCli(repo, pr, options) {
  const app = options.app;
  const head = headSha(repo, pr);
  if (findCompleted(repo, pr, head, app, options.anyHead) || checkExists(repo, head, app)) {
    process.stderr.write(`a "${app.check}" review already exists for ${head.slice(0, 7)}; reading it via gh\n`);
    return reviewViaGh(repo, pr, { ...options, trigger: false });
  }
  const url = `https://github.com/${repo}/pull/${pr}`;
  const result = spawnSync("arcanist", ["review", url, "--wait", "--json"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) usage(`arcanist failed to start: ${result.error.message}`);
  // The CLI prints a result on stdout and an {error} object on stderr.
  const payload = [result.stdout, result.stderr].map(parseJson).find(Boolean);
  if (!payload) {
    process.stderr.write(result.stderr ?? "");
    usage(`arcanist review exited ${result.status} without JSON`);
  }
  if (payload.error?.code === "conflict") {
    // A review for this head is already running or was replaced by a newer one: wait on it, never re-trigger.
    process.stderr.write(`arcanist review: ${payload.error.message}; waiting on the running review via gh\n`);
    return reviewViaGh(repo, pr, { ...options, trigger: false });
  }
  if (payload.error) usage(`arcanist review: ${payload.error.message ?? JSON.stringify(payload.error)}`);
  const findings = payload.findings ?? [];
  const blocking = findings.some((finding) => finding.blocksMerge === true);
  // Thread ids come from GitHub so the loop can resolve them after a fix.
  const threads = unresolvedThreads(repo, pr, app.bot);
  const threadFor = (finding) =>
    threads.find(
      (thread) => thread.file === finding.file && (thread.line === finding.line || thread.title === finding.title),
    )?.threadId ?? null;
  return {
    backend: "cli",
    repo,
    pr,
    headSha: payload.headSha ?? head,
    verdict: payload.verdict ?? "unknown",
    headline: blocking ? HOLD_HEADLINE : READY_HEADLINE,
    blocking,
    findings: findings.map((finding) => ({
      file: finding.file,
      line: finding.line ?? null,
      title: finding.title,
      body: finding.body,
      blocksMerge: finding.blocksMerge === true,
      nit: finding.nit === true,
      threadId: threadFor(finding),
    })),
  };
}

export { blocksMerge, findingsFrom, summaryFindings, summaryFromComment };

// argv[1] keeps a symlinked path while import.meta.url is the real file, so compare real paths.
const runAsScript =
  process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (runAsScript) {
  const options = parseArgs(process.argv.slice(2));
  const { repo, pr } = resolvePr(options.pr, options.repo);
  const backend = !options.trigger
    ? "gh"
    : options.backend === "auto"
      ? options.app === DEFAULT_APP && cliAvailable()
        ? "cli"
        : "gh"
      : options.backend;
  if (backend === "cli" && options.app !== DEFAULT_APP && !process.env.ARCANIST_API_URL) {
    usage("ARCANIST_REVIEW_APP with the cli backend needs ARCANIST_API_URL (and ARCANIST_TOKEN) for that deployment");
  }
  const result = backend === "cli" ? reviewViaCli(repo, pr, options) : reviewViaGh(repo, pr, options);
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  process.exitCode = result.blocking ? 1 : 0;
}
