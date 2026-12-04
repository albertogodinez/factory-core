#!/usr/bin/env node
// Fails when a PR body ticks a checklist box the body doesn't back up, or excuses an unrun check
// by the size of the change.
//
//   node check-pr-body.mjs <body.md>
//   node check-pr-body.mjs --pr <N> [--repo <owner/repo>]   # reads the live body with gh
//   add --visual for a style or layout change: the body must also carry an image, not only a video, and show Before and
//   After each in its own image with alt text, under a Before/After heading or table header cell (a stitched composite
//   fails; a build-compare-grid image whose alt names its Before/After grid counts).
//   With --pr it turns on by itself when the PR changes a UI file (src/** minus tests and stories, or a docs
//   .mdx page) unless the body has a line "No visual change: <reason>".
//
// Every image outside a table needs a bold title as the nearest non-blank line above it
// (`**Header alignment**`), so a reader can scan the body without opening each screenshot.
//   add --ui-paths 'glob,glob' to replace the default UI-path test used by the stale-recording warning
//
// Stale recording: a body with a video must say which commit it was recorded at, on a line
// `Recorded at \`<sha>\``. With --pr, if that commit is not the PR head and a UI file or a dependency
// (package.json, a lockfile) changed since, it warns.
// With --pr, a recorded commit that is not in the head's history (amended, rebased away, never pushed) fails.
// --takes 'a.take.json,b.take.json' (record-flow's capture manifests) fails a take recorded on a tree with uncommitted
// changes unless a Recorded at line says "uncommitted".
// Warnings print on stderr as "!" and never change the exit code.
//
// Verified at: a body with a `## Verification` section must say which commit the checks ran on, on a line
// `Verified at \`<sha>\``. With --pr, a sha that is not the PR head fails once a non-doc file changed since.
//
// Canary pin: with --pr, a package.json line the PR adds with a `-canary.` version fails unless the PR is a
// draft and the body has a `Blocked on <source PR>` line.
//
// Stack link: with --pr, a PR whose base is not the trunk fails when it is in no gh stack, unless the body names its
// base PR and has a line "No stack link: <reason>" (GitHub stacks are linear: a parent's second child can't join).
//
// Template checklist: with --pr (or --template <file>), each checkbox item in the body must be one of the repo's
// `.github/pull_request_template.md` items as written. A template item with text added after it fails; an item the
// template doesn't have warns. Skipped when the repo has no template.
//
// Reviewer noise (warnings): decimal coordinates, "zoom N", trip or conversation URLs a reviewer can't open, and a
// commit sha in backticks that isn't a link.
//
// Body shape (warnings): a claim that the PR "doesn't touch X" or "only gates Y" with no `git diff` over the merge base
// in the body; numbered items, takes or steps that are not strictly increasing; a body past the word ceiling; more than three linked commits outside the
// Recorded at / Verified at stamps; and, with
// a template, headings out of the template's order. Re-run the check after every `gh pr edit --body-file`.
//
// Evidence (warnings): a video inside a collapsed <details>, and a Before/After section with no Prompt:/Route:/Steps: line.
//
// Exit 0: clean. 1: findings (one per line on stderr). 2: usage or gh error.
import { readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HEDGE = /\b(to be (attached|added|uploaded)|tbd|will (be )?(attach|add|upload)(ed)?|(attach|add|upload)(ed)? later|(are|is|kept|saved|stored|only) local(ly)?)\b/i;
const EVIDENCE_BOX = /\b(screenshots?|screen ?shots?|recording|video|gif)\b/i;
const SCREENSHOT_BOX = /\b(screenshots?|screen ?shots?)\b/i;
const UPLOADED = /github\.com\/user-attachments\/assets\/|<img\b|<video\b|!\[[^\]]*\]\(https?:\/\//i;
// gh --attach rewrites an image to ![alt](https://…) and a video to a bare URL line, so only these are images.
const IMAGE = /!\[[^\]]*\]\(https?:\/\/|<img\b/i;
// A video is a bare user-attachments URL on its own line (an image is wrapped in ![]() or <img>), a <video>, or an .mp4/.webm link.
const VIDEO = /^\s*https:\/\/github\.com\/user-attachments\/assets\/\S+\s*$|<video\b|\.(?:mp4|webm)\b/im;
// The convention is `Recorded at `<sha>``, the sha optionally linked (`[`<sha>`](<commit url>)`). A natural caption also counts: "this branch (`<sha>`)", "branch at `<sha>`".
const RECORDED_AT = /\brecorded at\s*\[?`([0-9a-f]{7,40})`/gi;
const CAPTION_AT = /\b(?:this branch|the branch|branch)\s*(?:\(|at\s*)\[?`([0-9a-f]{7,40})`/gi;
const NOT_UI = /(^|\/)(__tests__|__mocks__|__fixtures__|fixtures|e2e|cypress)\/|\.(test|spec|stories|story)\.[a-z]+$|\.mdx?$/i;
const DEFAULT_UI = (file) => /(^|\/)src\//.test(file) && !NOT_UI.test(file);
// A dependency bump can change what renders (a design-system or component package drawing the UI).
const DEPENDENCY_FILE = /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/;
// A docs page renders the component, so changing one is a visual change too.
const VISUAL_FILE = (file) => DEFAULT_UI(file) || /(^|\/)docs\/[^/]+\.mdx$/i.test(file);
const NO_VISUAL_CHANGE = /^\s*(?:[-*]\s*)?\**no visual change\**:\s*\S/im;
const TITLE = /^\s*\*\*[^*]+\*\*:?\s*$/;
const TICKED = /^\s*(?:[-*+]|\d+\.)\s+\[[xX]\]\s+(.*)$/;
const NOT_RUN = /\b(not (run|checked|done|measured|verified)|skipped)\b/i;
const VERIFIED_AT = /\bverified at\s*\[?`([0-9a-f]{7,40})`/gi;
const VERIFICATION_HEADING = /^#{2,4}\s+verification\b/im;
const DOC_ONLY = /\.mdx?$/i;
const CANARY_PIN = /^\+\s*"[^"]+"\s*:\s*"[^"]*-canary\.[^"]*"/m;
const BLOCKED_ON = /\bblocked on\b/i;
const SIZE_REASON = /\b(\d+[- ]line (change|diff|pr)|(small|tiny|trivial) (change|diff|pr)|no (new )?(heavy )?imports?( of heavy modules)?)\b/i;

function usage(message) {
  console.error(`check-pr-body: ${message}\nusage: check-pr-body.mjs <body.md> | --pr <N> [--repo <owner/repo>] [--visual]`);
  process.exit(2);
}

function flag(argv, name) {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
}

function readPr(rawArgv) {
  const argv = rawArgv.filter((arg) => arg !== '--visual');
  const pr = argv.indexOf('--pr');
  if (pr === -1) {
    const files = argv.filter((arg, i) => !arg.startsWith('--') && !['--template', '--ui-paths', '--repo', '--takes'].includes(argv[i - 1]));
    if (files.length !== 1) usage('pass one body file, or --pr');
    return { body: readFileSync(files[0], 'utf8') };
  }
  const number = argv[pr + 1];
  if (!/^\d+$/.test(number ?? '')) usage('--pr needs a number');
  const args = ['pr', 'view', number, '--json', 'body,headRefOid,isDraft,baseRefName'];
  const repo = flag(argv, '--repo');
  if (repo) args.push('--repo', repo);
  try {
    const { body, headRefOid, isDraft, baseRefName } = JSON.parse(execFileSync('gh', args, { encoding: 'utf8' }));
    return { body, head: headRefOid, isDraft, number, repo, base: baseRefName };
  } catch (error) {
    console.error(`check-pr-body: gh pr view failed: ${error.message}`);
    process.exit(2);
  }
}

// Files changed between a recorded commit and the head, without a local checkout.
function compareFiles(repo) {
  return (sha, head) => {
    const out = execFileSync('gh', ['api', `repos/${repo}/compare/${sha}...${head}`, '--paginate', '-q', '.files[].filename'], { encoding: 'utf8' });
    return out.split('\n').filter(Boolean);
  };
}

function compareStatus(repo) {
  return (sha, head) => execFileSync('gh', ['api', `repos/${repo}/compare/${sha}...${head}`, '-q', '.status'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function prFiles(repo, number) {
  return execFileSync('gh', ['api', `repos/${repo}/pulls/${number}/files`, '--paginate', '-q', '.[].filename'], { encoding: 'utf8' }).split('\n').filter(Boolean);
}

// --visual is the default for a PR that changes what renders; an explicit reason in the body turns it off.
export function impliedVisual(body, files) {
  if (NO_VISUAL_CHANGE.test(body)) return [];
  return files.filter(VISUAL_FILE);
}

// The added lines of every package.json the PR changes.
function packagePatches(repo, number) {
  const out = execFileSync('gh', ['api', `repos/${repo}/pulls/${number}/files`, '--paginate', '-q', '.[] | select(.filename == "package.json" or (.filename | endswith("/package.json"))) | .patch // ""'], { encoding: 'utf8' });
  return out;
}

function globToTest(globs) {
  const patterns = globs.map((glob) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '(?:.*/)?').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*')}$`));
  return (file) => patterns.some((pattern) => pattern.test(file));
}

export function recordedShas(body) {
  const explicit = [...body.matchAll(RECORDED_AT)].map((match) => match[1]);
  const found = explicit.length ? explicit : [...body.matchAll(CAPTION_AT)].map((match) => match[1]);
  return [...new Set(found.map((sha) => sha.toLowerCase()))];
}

export function recordingWarnings(body, { head, compare, isUi = DEFAULT_UI } = {}) {
  if (!VIDEO.test(body)) return [];
  const shas = recordedShas(body);
  if (!shas.length) return ['the body has a recording but no commit it was recorded at: add a line "Recorded at `<sha>`" next to it, so a later commit is not mistaken for what the video shows'];
  if (!head || !compare) return [];
  const out = [];
  for (const sha of shas) {
    if (head.toLowerCase().startsWith(sha)) continue;
    let files;
    try {
      files = compare(sha, head);
    } catch (error) {
      out.push(`recorded at ${sha} but the PR head is ${head.slice(0, 8)}; could not list the files changed between them (${String(error.message).split('\n')[0]})`);
      continue;
    }
    const deps = files.filter((file) => DEPENDENCY_FILE.test(file));
    if (deps.length) out.push(`recording is of ${sha} but the PR head is ${head.slice(0, 8)}, and the dependencies changed since (${deps.join(', ')}); a package that draws the UI may render differently now. Re-record, or compare the old and new package's dist and say so in the body`);
    const ui = files.filter(isUi);
    if (ui.length) out.push(`recording is of ${sha} but the PR head is ${head.slice(0, 8)}; ${ui.length} UI file${ui.length === 1 ? '' : 's'} changed since: ${ui.slice(0, 5).join(', ')}${ui.length > 5 ? `, and ${ui.length - 5} more` : ''}. Re-record, or say in the body what changed`);
  }
  return out;
}

// A recording of a commit the head doesn't contain (an amended, rebased-away or never-pushed commit) shows a build the
// PR can't produce. status(sha, head) is GitHub's compare status: "ahead" or "identical" means sha is in head's history.
export function historyFindings(body, { head, status } = {}) {
  const problems = [];
  const warnings = [];
  if (!head || !status || !VIDEO.test(body)) return { problems, warnings };
  for (const sha of recordedShas(body)) {
    if (head.toLowerCase().startsWith(sha)) continue;
    let state;
    try {
      state = status(sha, head);
    } catch (error) {
      const first = String(error.message).split('\n')[0];
      if (/\b404\b|no commit found|not found/i.test(first)) problems.push(`recorded at ${sha}, which the remote doesn't have (${first}); the video shows a build no pushed commit has. Push it, or re-record at the head`);
      else warnings.push(`recorded at ${sha}; could not check that it is in the PR head's history (${first})`);
      continue;
    }
    if (!['ahead', 'identical'].includes(state)) problems.push(`recorded at ${sha}, which is not in the PR head ${head.slice(0, 8)}'s history (${state}): the video shows a build the PR doesn't contain. Re-record at the head`);
  }
  return { problems, warnings };
}

// A take from record-flow (<take>.take.json) recorded on a tree with uncommitted changes shows what the PR alone doesn't
// produce; its Recorded at line has to say so.
export function takeFindings(body, takes = []) {
  const labelled = /\brecorded at\b[^\n]*\buncommitted\b/i.test(body);
  return takes.filter((take) => take.appDirty && !labelled).map((take) => `${take.file} was recorded on ${String(take.appSha).slice(0, 8)} plus uncommitted changes (${(take.appDirtyFiles ?? []).slice(0, 3).join(', ')}): the PR alone doesn't produce what it shows. Commit them, or say so on the line: "Recorded at \`<sha>\` plus uncommitted <what>, not in this PR"`);
}

export function verifiedShas(body) {
  return [...new Set([...body.matchAll(VERIFIED_AT)].map((match) => match[1].toLowerCase()))];
}

// A verification table is a claim about one tree; it must name that tree, and with --pr it must be the head.
export function verificationFindings(body, { head, compare } = {}) {
  if (!VERIFICATION_HEADING.test(body)) return [];
  const shas = verifiedShas(body);
  if (!shas.length) return ['the body has a Verification section but no commit it ran on: add a line "Verified at `<sha>`" under the table (the head you ran the checks on)'];
  if (!head || !compare) return [];
  const out = [];
  for (const sha of shas) {
    if (head.toLowerCase().startsWith(sha)) continue;
    let files;
    try {
      files = compare(sha, head);
    } catch (error) {
      out.push(`verified at ${sha} but the PR head is ${head.slice(0, 8)}; could not list the files changed between them (${String(error.message).split('\n')[0]})`);
      continue;
    }
    const code = files.filter((file) => !DOC_ONLY.test(file));
    if (code.length) out.push(`verification ran at ${sha} but the PR head is ${head.slice(0, 8)}, and ${code.length} file${code.length === 1 ? '' : 's'} changed since: ${code.slice(0, 5).join(', ')}${code.length > 5 ? `, and ${code.length - 5} more` : ''}. Re-run the checks on the head and update the table and its "Verified at" line`);
  }
  return out;
}

const CHECKBOX = /^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\]\s+(.*\S)\s*$/;
const squash = (text) => text.replace(/\s+/g, ' ').trim();

// The repo's PR template at the head, or null when it has none.
function prTemplate(repo, ref) {
  for (const path of ['.github/pull_request_template.md', '.github/PULL_REQUEST_TEMPLATE.md', 'docs/pull_request_template.md']) {
    try {
      const b64 = execFileSync('gh', ['api', `repos/${repo}/contents/${path}?ref=${ref}`, '-q', '.content'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return Buffer.from(b64.replace(/\s/g, ''), 'base64').toString('utf8');
    } catch {}
  }
  return null;
}

// The template's checklist is the repo's, so the body ticks its items as written: detail goes in the body above.
export function checklistFindings(body, template) {
  if (!template) return { problems: [], warnings: [] };
  const items = template.split('\n').map((line) => CHECKBOX.exec(line)?.[1]).filter(Boolean).map(squash);
  if (!items.length) return { problems: [], warnings: [] };
  const problems = [];
  const warnings = [];
  body.split('\n').forEach((line, index) => {
    const match = CHECKBOX.exec(line);
    if (!match) return;
    const text = squash(match[1]);
    if (items.includes(text)) return;
    const extended = items.find((item) => text.startsWith(item));
    if (extended) problems.push(`checklist item has text added after the template's wording; move it into the body above. line ${index + 1}: ${text.slice(extended.length).trim().slice(0, 100)}`);
    else warnings.push(`checklist item is not in the repo's PR template; keep the template's items as written. line ${index + 1}: ${text.slice(0, 100)}`);
  });
  return { problems, warnings };
}

const COORDINATE = /-?\b\d{1,3}\.\d{4,}\b/;
const ZOOM = /\bzoom(?: level)?\s*\d+\b/i;
const PRIVATE_LINK = /\/trips\/[0-9a-f-]{8,}|conversationId=[0-9a-f-]{8,}/i;
const BACKTICK_SHA = /(^|[^[])`([0-9a-f]{7,40})`/g;

// Numbers and links only the author can use; a reviewer gets the finding and steps to reproduce it instead.
export function noiseWarnings(body) {
  const out = [];
  let fenced = false;
  body.split('\n').forEach((line, index) => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced) return;
    const where = `line ${index + 1}: ${line.trim().slice(0, 100)}`;
    if (COORDINATE.test(line)) out.push(`the body gives a coordinate (${COORDINATE.exec(line)[0]}); say where the map lands instead. ${where}`);
    if (ZOOM.test(line)) out.push(`the body gives a zoom level ("${ZOOM.exec(line)[0]}"); describe what the reviewer sees instead. ${where}`);
    if (PRIVATE_LINK.test(line)) out.push(`the body links a trip or conversation only the author can open; describe the kind of trip and how to make one. ${where}`);
    for (const match of line.matchAll(BACKTICK_SHA)) {
      const sha = match[2];
      if (/[a-f]/.test(sha) && /\d/.test(sha)) out.push(`commit ${sha} is not a link; write it as [\`${sha}\`](<commit url>). ${where}`);
    }
  });
  return out;
}

// Scope claims are the ones that were wrong in review; the body has to carry the diff that proves them.
const SCOPE_CLAIM = /\b(?:does(?:n['’]t| not)|do(?:n['’]t| not)|did(?:n['’]t| not)|never|without)\s+(?:touch|change|modif(?:y|ies)|affect|alter)\b|\bonly\s+(?:gates?|affects?|changes?|touch(?:es)?|applies to|runs? (?:on|for))\b|\bno other (?:files?|code|callers?|behaviou?r)\b/i;
const MERGE_BASE_DIFF = /git diff\b[^\n]*(?:merge-base|\.\.\.)/i;

export function scopeClaimWarnings(body) {
  if (MERGE_BASE_DIFF.test(body)) return [];
  const out = [];
  let fenced = false;
  body.split('\n').forEach((line, index) => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced) return;
    const unquoted = line.replace(/"[^"]*"|“[^”]*”|`[^`]*`/g, '');
    if (SCOPE_CLAIM.test(unquoted)) out.push(`the body claims what the change leaves alone ("${SCOPE_CLAIM.exec(unquoted)[0]}") with no \`git diff $(git merge-base origin/<trunk> HEAD)..HEAD\` in it that proves it; run that diff, check the claim against it, and put the command and its file list in the body. line ${index + 1}: ${line.trim().slice(0, 100)}`);
  });
  return out;
}

const NUMBERED_ITEM = /^(\s*)(\d+)[.)]\s+\S/;
const LABELLED_TITLE = /^\s*(?:#{1,6}\s+|\*\*)\s*(take|step|part|case|scenario)\s+(\d+)\b/i;

// "1, 2, 4, 3, 5" reads as a mistake to a reviewer, whatever the cause. A list restarts at a heading or an unindented non-list line.
export function numberingWarnings(body) {
  const out = [];
  const last = new Map();
  let fenced = false;
  body.split('\n').forEach((line, index) => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced || !line.trim()) return;
    const where = `line ${index + 1}: ${line.trim().slice(0, 100)}`;
    const titled = LABELLED_TITLE.exec(line);
    if (titled) {
      const key = `title:${titled[1].toLowerCase()}`;
      const n = Number(titled[2]);
      if (last.has(key) && n <= last.get(key)) out.push(`${titled[1].toLowerCase()} ${n} comes after ${titled[1].toLowerCase()} ${last.get(key)}; number them in the order they appear. ${where}`);
      last.set(key, n);
      return;
    }
    const item = NUMBERED_ITEM.exec(line);
    if (item) {
      const key = `list:${item[1].length}`;
      const n = Number(item[2]);
      if (last.has(key) && n <= last.get(key)) out.push(`numbered item ${n} comes after ${last.get(key)}; number a list in the order it reads. ${where}`);
      last.set(key, n);
      return;
    }
    if (/^#{1,6}\s/.test(line) || !/^\s/.test(line)) for (const key of [...last.keys()]) if (key.startsWith('list:')) last.delete(key);
  });
  return out;
}

const WORD_CEILING = 450;
const COMMIT_LINK_CEILING = 3;
const COMMIT_LINK = /\/commits?\/([0-9a-f]{7,40})\b/gi;
const HEADING_LINE = /^(#{2,4})\s+(.*\S)\s*$/;
const headingKey = (text) => text.toLowerCase().replace(/[^a-z0-9 ]+/g, '').replace(/\s+/g, ' ').trim();

// Prose a reviewer reads: code fences, tables, images and URLs don't count.
export function wordCount(body) {
  let fenced = false;
  let words = 0;
  for (const line of body.split('\n')) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    if (fenced || line.trim().startsWith('|') || IMAGE.test(line)) continue;
    words += line.replace(/<[^>]+>|\bhttps?:\/\/\S+/g, ' ').split(/\s+/).filter((word) => /[A-Za-z0-9]/.test(word)).length;
  }
  return words;
}

export function shapeWarnings(body, template) {
  const out = [];
  const words = wordCount(body);
  if (words > WORD_CEILING) out.push(`the body is ${words} words of prose (ceiling ${WORD_CEILING}); a reviewer reads it in one pass. Cut what the diff, the table or the screenshots already say, and keep the template's sections`);
  const linked = new Set(body.split('\n').filter((line) => !/\b(?:recorded|verified) at\b/i.test(line)).flatMap((line) => [...line.matchAll(COMMIT_LINK)].map((match) => match[1].slice(0, 7).toLowerCase())));
  if (linked.size > COMMIT_LINK_CEILING) out.push(`the body links ${linked.size} commits (ceiling ${COMMIT_LINK_CEILING}); the PR's commit list already has them. Keep a link only where the body's argument needs that one commit`);
  if (template) {
    const order = template.split('\n').map((line) => HEADING_LINE.exec(line)?.[2]).filter(Boolean).map(headingKey);
    let at = -1;
    for (const line of body.split('\n')) {
      const heading = HEADING_LINE.exec(line)?.[2];
      const position = heading ? order.indexOf(headingKey(heading)) : -1;
      if (position === -1) continue;
      if (position < at) out.push(`section "${heading.trim()}" is out of the template's order; put the template's sections back in its order`);
      else at = position;
    }
  }
  return out;
}

const BEFORE_AFTER_HEADING = /^\s*(?:#{2,4}\s+|\*\*)\s*(?:before|after)\b/i;
const REPRO_LINE = /^\s*(?:[-*]\s*)?\**(?:prompt|route|url|steps?)\**\s*:\s*\S/im;

// Evidence a reviewer can't use as shown: a video folded away in <details>, or a Before/After pair with no way to reproduce it.
export function evidenceWarnings(body) {
  const out = [];
  let depth = 0;
  let fenced = false;
  body.split('\n').forEach((line, index) => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced) return;
    depth += (line.match(/<details\b/gi) ?? []).length;
    if (depth > 0 && VIDEO.test(line)) out.push(`a video sits inside a collapsed <details>; keep the video open and fold only the stills. line ${index + 1}: ${line.trim().slice(0, 100)}`);
    depth = Math.max(0, depth - (line.match(/<\/details>/gi) ?? []).length);
  });
  if (body.split('\n').some((line) => BEFORE_AFTER_HEADING.test(line)) && (IMAGE.test(body) || VIDEO.test(body)) && !REPRO_LINE.test(body)) {
    out.push('the body has Before/After evidence but no "Prompt:", "Route:" or "Steps:" line saying how to reproduce it; add one under each Before/After heading (or once above both)');
  }
  return out;
}

// A host pinned to a prerelease can't merge; the PR has to say so in a way a reviewer can't miss.
export function canaryFindings(body, { patches = '', isDraft } = {}) {
  const pin = CANARY_PIN.exec(patches);
  if (!pin) return [];
  const out = [];
  const what = pin[0].replace(/^\+\s*/, '').trim();
  if (isDraft === false) out.push(`package.json pins a canary (${what}) but the PR is not a draft: mark it draft until the source PR releases`);
  if (!BLOCKED_ON.test(body)) out.push(`package.json pins a canary (${what}) but the body has no "Blocked on <source PR URL>" line`);
  return out;
}

const IMAGE_TAG = /!\[([^\]]*)\]\(https?:\/\/[^)\s]*\)|<img\b[^>]*>/gi;
const STITCHED = /\b(?:side[- ]by[- ]side|stitched|composite|montage)\b/i;
const STATE_CELL = (state) => new RegExp(`^\\**\\s*${state}\\b`, 'i');
const altOf = (tag) => tag.startsWith('!') ? /^!\[([^\]]*)\]/.exec(tag)[1] : (/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag)?.slice(1).find((x) => x !== undefined) ?? '');
const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());

// A reviewer has to tell which screenshot is which state: each state in its own image, under its own heading or header
// cell, with alt text. A stitched composite with unlabelled panels doesn't say; a build-compare-grid image labels its columns.
export function visualFindings(body) {
  const out = [];
  const lines = body.split('\n');
  const shown = { before: false, after: false };
  let state = null;
  let fenced = false;
  lines.forEach((line, index) => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced) return;
    const where = `line ${index + 1}: ${line.trim().slice(0, 100)}`;
    if (BEFORE_AFTER_HEADING.test(line)) state = /before/i.test(line.replace(/^[\s#*]+/, '').slice(0, 6)) ? 'before' : 'after';
    else if (/^#{1,6}\s/.test(line)) state = null;
    for (const [tag] of line.matchAll(IMAGE_TAG)) {
      const alt = altOf(tag).trim();
      if (!alt) out.push(`image has no alt text; name its state and surface, e.g. ![after, Brand A header](…). ${where}`);
      if (STITCHED.test(alt)) out.push(`image is a stitched composite ("${STITCHED.exec(alt)[0]}"): a reviewer can't tell which panel is which. Attach each state as its own image under its Before/After heading or header cell. ${where}`);
      if (/\bbefore\b/i.test(alt) && /\bafter\b/i.test(alt) && /\bgrid\b/i.test(alt)) shown.before = shown.after = true;
      if (state && !line.trim().startsWith('|')) shown[state] = true;
    }
  });
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim().startsWith('|') || (i > 0 && lines[i - 1].trim().startsWith('|'))) continue;
    const header = cells(lines[i]);
    header.forEach((cell) => {
      if (/\bbefore\b/i.test(cell) && /\bafter\b/i.test(cell)) out.push(`table header cell "${cell}" names both states; give Before and After a header cell each, one image per cell. line ${i + 1}`);
    });
    const before = header.findIndex((cell) => STATE_CELL('before').test(cell) && !/\bafter\b/i.test(cell));
    const after = header.findIndex((cell) => STATE_CELL('after').test(cell) && !/\bbefore\b/i.test(cell));
    for (let j = i + 1; j < lines.length && lines[j].trim().startsWith('|'); j++) {
      const row = cells(lines[j]);
      if (before !== -1 && IMAGE.test(row[before] ?? '')) shown.before = true;
      if (after !== -1 && IMAGE.test(row[after] ?? '')) shown.after = true;
    }
  }
  if (IMAGE.test(body) && !(shown.before && shown.after)) out.push(`visual change but no labelled before/after pair${shown.before || shown.after ? ` (only ${shown.before ? 'Before' : 'After'} has an image)` : ''}: put each state's image under a "Before (main)" and an "After (this PR)" heading, or in a table with a Before and an After header cell`);
  return out;
}

const NO_STACK_LINK =/^\s*(?:[-*]\s*)?\**no stack link\**:\s*\S/im;

// A base branch other than the trunk is not a stack until gh stack link joins them. GitHub stacks are linear, so a second
// child of one parent can't join: the body then names its base PR and says why on a "No stack link:" line.
export function stackFindings(body, { base, trunk, stack, basePr } = {}) {
  if (!base || !trunk || base === trunk || stack !== null) return [];
  if (NO_STACK_LINK.test(body) && (!basePr || new RegExp(`#${basePr}\\b`).test(body))) return [];
  return [`the PR is based on ${base}${basePr ? ` (#${basePr})` : ''}, not ${trunk}, but is in no stack: run gh stack link --base ${trunk} <bottom> … <this PR> (factory-pr-create §4). When it can't join (GitHub stacks are linear, so a parent's second child can't), name the base PR${basePr ? ` #${basePr}` : ''} in the body and add a line "No stack link: <reason>"`];
}

// The PR's stack from GraphQL (null when it is in none), the trunk, and the PR whose head is the base branch.
function stackContext(slug, number, base) {
  const [owner, name] = slug.split('/');
  const query = `{ repository(owner:"${owner}",name:"${name}"){ pullRequest(number:${number}){ stack { number } } } }`;
  const stack = JSON.parse(execFileSync('gh', ['api', 'graphql', '-f', `query=${query}`, '-q', '.data.repository.pullRequest.stack'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() || 'null');
  const trunk = execFileSync('gh', ['api', `repos/${slug}`, '-q', '.default_branch'], { encoding: 'utf8' }).trim();
  const basePr = Number(execFileSync('gh', ['pr', 'list', '--repo', slug, '--head', base, '--state', 'all', '--json', 'number', '-q', '.[0].number'], { encoding: 'utf8' }).trim()) || undefined;
  return { stack, trunk, basePr };
}

export function findings(body, { visual = false } = {}) {
  const hasUpload = UPLOADED.test(body);
  const out = [];
  if (visual && !IMAGE.test(body)) {
    out.push('visual change but the body has no image: attach before/after screenshots on every brand (a video alone does not count)');
  }
  if (visual) out.push(...visualFindings(body));
  const lines = body.split('\n');
  lines.forEach((line, index) => {
    if (!IMAGE.test(line) || line.trim().startsWith('|')) return;
    let above = index - 1;
    while (above >= 0 && !lines[above].trim()) above -= 1;
    if (above < 0 || !TITLE.test(lines[above])) {
      out.push(`image has no bold title on the line above it; add one, e.g. **Header alignment**. line ${index + 1}: ${line.trim().slice(0, 100)}`);
    }
  });
  lines.forEach((line, index) => {
    // A quoted phrase is someone citing the excuse, not making it.
    const unquoted = line.replace(/"[^"]*"|“[^”]*”|`[^`]*`/g, '');
    if (NOT_RUN.test(unquoted) && SIZE_REASON.test(unquoted)) {
      out.push(`a check is excused by the change's size ("${SIZE_REASON.exec(unquoted)[0]}"); run it, or name what blocked it. line ${index + 1}: ${line.trim().slice(0, 100)}`);
    }
    const match = TICKED.exec(line);
    if (!match) return;
    const text = match[1].trim();
    const where = `line ${index + 1}: ${text.slice(0, 100)}`;
    if (HEDGE.test(text)) out.push(`ticked box hedges ("${HEDGE.exec(text)[0]}"); untick it or attach what it names. ${where}`);
    else if (EVIDENCE_BOX.test(text) && !hasUpload) out.push(`ticked box names screenshots/video but the body has no uploaded image or video. ${where}`);
    else if (SCREENSHOT_BOX.test(text) && !IMAGE.test(body)) out.push(`ticked box names screenshots but the body has only a video; attach the images. ${where}`);
  });
  return out;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  const { body, head, isDraft, number, repo, base } = readPr(argv);
  const uiPaths = flag(argv, '--ui-paths');
  const isUi = uiPaths ? globToTest(uiPaths.split(',').map((glob) => glob.trim()).filter(Boolean)) : DEFAULT_UI;
  let slug = repo;
  if (head && !slug) {
    try {
      slug = execFileSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { encoding: 'utf8' }).trim();
    } catch {}
  }
  let visual = argv.includes('--visual');
  if (!visual && number && slug) {
    try {
      const ui = impliedVisual(body, prFiles(slug, number));
      if (ui.length) {
        visual = true;
        console.error(`! treating this as a visual change: it changes ${ui.slice(0, 3).join(', ')}${ui.length > 3 ? `, and ${ui.length - 3} more` : ''}. A body line "No visual change: <reason>" turns this off`);
      }
    } catch (error) {
      console.error(`! could not list the PR's files, so a visual change was not inferred (${String(error.message).split('\n')[0]})`);
    }
  }
  const problems = findings(body, { visual });
  const compare = head && slug ? compareFiles(slug) : undefined;
  problems.push(...verificationFindings(body, { head, compare }));
  const history = historyFindings(body, { head, status: head && slug ? compareStatus(slug) : undefined });
  problems.push(...history.problems);
  for (const warning of history.warnings) console.error(`! ${warning}`);
  const takes = (flag(argv, '--takes') ?? '').split(',').filter(Boolean).map((file) => ({ file, ...JSON.parse(readFileSync(file, 'utf8')) }));
  problems.push(...takeFindings(body, takes));
  if (number && slug) {
    try {
      problems.push(...canaryFindings(body, { patches: packagePatches(slug, number), isDraft }));
    } catch (error) {
      console.error(`! could not read the PR's package.json changes, so the canary-pin check did not run (${String(error.message).split('\n')[0]})`);
    }
    if (base) {
      try {
        problems.push(...stackFindings(body, { base, ...stackContext(slug, number, base) }));
      } catch (error) {
        console.error(`! could not read the PR's stack, so the stack-link check did not run (${String(error.message).split('\n')[0]}). On a host without stacks, say so on a "No stack link: <reason>" line`);
      }
    }
  }
  const templateFile = flag(argv, '--template');
  let template = templateFile ? readFileSync(templateFile, 'utf8') : null;
  if (!template && head && slug) template = prTemplate(slug, head);
  const checklist = checklistFindings(body, template);
  problems.push(...checklist.problems);
  for (const warning of [...recordingWarnings(body, { head, compare, isUi }), ...checklist.warnings, ...noiseWarnings(body), ...scopeClaimWarnings(body), ...numberingWarnings(body), ...evidenceWarnings(body), ...shapeWarnings(body, template)]) console.error(`! ${warning}`);
  for (const problem of problems) console.error(`✗ ${problem}`);
  if (problems.length) process.exit(1);
  console.log('✓ PR body: every ticked box is backed, and no check is skipped for size');
}
