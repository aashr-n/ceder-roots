// Checks the bank's source against FORMAT.md: every subject.json and pack.json against its schema, then what a schema
// can't say: that IDs are unique and resolve, that prerequisites don't cycle, that files exist and are safe to ship.
//
//   node tools/validate.mjs                     the whole bank
//   node tools/validate.mjs subjects/biology    one subject, or one pack's folder
//   --allow-missing-assets                      a missing asset file is a warning (while its maker is still at work)
//   --require-verified                          a pack with a concept that has fewer than 4 verified items fails
//   --text-only                                 a pack with a picture, a 3D model, a sequence or a label item fails
//   --kinds=choice,order                        an item of any other kind fails
//   --strict-cues                               a warning about what gives the right choice away fails (see below)
//   --fidelity                                  a pack that can't tell a student's mistakes apart fails (see below)
//
// Apps shuffle an item's choices, so where the right one sits in the file doesn't matter, and an explanation that
// names a choice by its place ("the first choice") would point at the wrong one: that is an error. What a shuffle
// can't hide is length, so a pack gets a warning when the right choice is the longest, or the shortest, in more than
// 35% of its choice items (tools/cues.mjs lists them).
//
// A concept may list `misconceptions`, the wrong ideas students bring to it, and a choice item may say in `mistakes`
// which of them each wrong choice gives away. These are always checked for sense. `--fidelity` also asks that a pack
// can tell mistakes apart: at least 2 misconceptions a concept, each given away by wrong choices in at least 2 items,
// and no more than 40% of items that only ask for a fact (difficulty 1).
//
// Exits 1 when anything fails. Other tools import `loadBank` and `checkBank`.

import Ajv2020 from "ajv/dist/2020.js";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readJson } from "./util.mjs";

export const bankRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_ASSET_BYTES = 2 * 1024 * 1024;
/** What an SVG may not hold: anything that runs, loads, or points outside the file. */
const SVG_FORBIDDEN = [/<script\b/i, /<foreignObject\b/i, /<image\b/i, /<a\b/i, /<filter\b/i, /\bon[a-z]+\s*=/i, /\bhref\s*=\s*["'](?!#)/i, /url\(\s*["']?(?!#)/i, /<!ENTITY/i, /<style\b/i];

/** An explanation or prompt that names a choice by where it sits, which a shuffle makes wrong. */
export const PLACE = /\b(?:[Ff]irst|[Ss]econd|[Tt]hird|[Ff]ourth|[Ff]ifth|[Ll]ast)\s+(?:option|choice|answer)s?\b|\b(?:[Ff]irst|[Ll]ast)\s+(?:two|three)\s+(?:options|choices|answers)\b|\b[Oo]ptions?\s+[A-E1-5]\b|\b[Cc]hoices?\s+[A-E1-5]\b/;
/** Wording that probably does the same, such as "the third is wrong" or "the last one". */
export const MAYBE_PLACE = /\b[Tt]he\s+(?:first|second|third|fourth|last)\s+(?:one|is|has|gives|describes|swaps|fails|forgets)\b/;
/** The share of a pack's choice items in which the right choice may be the longest, or the shortest, before the pack is warned about. */
export const LONGEST_SHARE = 0.35;

const live = (item) => item.kind === "choice" && item.verification?.status !== "rejected";
/** A pack's choice items in which the right choice is longer than every other choice. */
export const rightIsLongest = (items) => items.filter((item) => live(item) && item.choices.every((choice, index) => index === item.answer || choice.length < item.choices[item.answer].length));
/** A pack's choice items in which the right choice is shorter than every other choice. */
export const rightIsShortest = (items) => items.filter((item) => live(item) && item.choices.every((choice, index) => index === item.answer || choice.length > item.choices[item.answer].length));

/** A subject's name or alias as names are compared: lower-cased, with runs of white space made one space. */
export const subjectKey = (name) => name.toLowerCase().replace(/\s+/g, " ").trim();

const folders = (path) => existsSync(path) ? readdirSync(path).filter((name) => !name.startsWith(".") && statSync(join(path, name)).isDirectory()).sort() : [];

/**
 * The bank's source as it is on disk: `{ subjects: [{ dir, data }], packs: [{ dir, data }], problems }`. A file that
 * isn't JSON is reported in `problems` and left out. `only` limits it to one subject's or pack's folder.
 */
export function loadBank(root = bankRoot, only) {
  const problems = [];
  const subjects = [];
  const packs = [];
  const wanted = only ? resolve(only) : null;
  for (const subject of folders(join(root, "subjects"))) {
    const subjectDir = join(root, "subjects", subject);
    if (wanted && !(wanted === subjectDir || wanted.startsWith(subjectDir + "/"))) continue;
    const file = join(subjectDir, "subject.json");
    try {
      subjects.push({ dir: subjectDir, folder: subject, data: readJson(file) });
    } catch (error) {
      problems.push(`${relative(root, file)}: ${error.message}`);
    }
    for (const pack of folders(subjectDir)) {
      const packDir = join(subjectDir, pack);
      if (wanted && wanted !== subjectDir && wanted !== packDir) continue;
      const packFile = join(packDir, "pack.json");
      if (!existsSync(packFile)) {
        problems.push(`${relative(root, packDir)}: no pack.json`);
        continue;
      }
      try {
        packs.push({ dir: packDir, folder: pack, subjectFolder: subject, data: readJson(packFile) });
      } catch (error) {
        problems.push(`${relative(root, packFile)}: ${error.message}`);
      }
    }
  }
  return { subjects, packs, problems };
}

/** Whether a folder given to `loadBank` is a subject's or a pack's folder that was loaded, so a typo isn't read as "nothing wrong". */
export const isLoadedFolder = (bank, folder) => {
  const wanted = resolve(folder);
  return bank.subjects.some((subject) => subject.dir === wanted) || bank.packs.some((pack) => pack.dir === wanted);
};

/**
 * Whether the build ships a pack: one with at least one verified item. A pack without any is left out of what apps
 * read, and so are its concepts.
 */
export const ships = (pack) => Array.isArray(pack?.items) && pack.items.some((item) => item?.verification?.status === "verified");

const refOf = (subject, id) => id.includes("/") ? id : `${subject}/${id}`;

/**
 * Everything wrong with a loaded bank, as `{ errors, warnings }` of plain sentences. `all` is the whole bank when
 * `bank` is only part of it, so prerequisites in other packs resolve.
 */
export function checkBank(bank, { root = bankRoot, allowMissingAssets = false, requireVerified = false, textOnly = false, kinds = null, strictCues = false, fidelity = false, all = bank } = {}) {
  const errors = [...bank.problems];
  const warnings = [];
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const validSubject = ajv.compile(readJson(join(root, "schema", "subject.schema.json")));
  const validPack = ajv.compile(readJson(join(root, "schema", "pack.schema.json")));
  const where = (entry, file) => relative(root, join(entry.dir, file));
  const schemaErrors = (validate, at) => (validate.errors ?? []).slice(0, 12).map((error) => `${at}${error.instancePath || ""}: ${error.message}${error.params?.additionalProperty ? ` (${error.params.additionalProperty})` : ""}${error.params?.unevaluatedProperty ? ` (${error.params.unevaluatedProperty})` : ""}`);

  for (const subject of bank.subjects) {
    const at = where(subject, "subject.json");
    if (!validSubject(subject.data)) errors.push(...schemaErrors(validSubject, at));
    else if (subject.data.id !== subject.folder) errors.push(`${at}: id “${subject.data.id}” doesn't match its folder “${subject.folder}”`);
  }

  // A subject's name and aliases are what a tutor's free-text subject is matched against, so each must lead to one
  // subject only. Aliases are common names, never a school's course code, so they hold no digits.
  const subjectNames = new Map();
  // An app matches by ID too, so an alias can't be another subject's ID either, read as words (“computer science”).
  const subjectIds = new Map();
  for (const subject of all.subjects) {
    if (typeof subject.data?.name === "string") subjectNames.set(subjectKey(subject.data.name), subject.data.id);
    if (typeof subject.data?.id === "string") subjectIds.set(subject.data.id.replace(/-/g, " "), subject.data.id);
  }
  const aliasOwners = new Map();
  for (const subject of all.subjects) {
    for (const alias of Array.isArray(subject.data?.aliases) ? subject.data.aliases : []) {
      if (typeof alias !== "string") continue;
      const key = subjectKey(alias);
      if (!aliasOwners.has(key)) aliasOwners.set(key, []);
      aliasOwners.get(key).push(subject);
    }
  }
  for (const subject of bank.subjects) {
    const at = where(subject, "subject.json");
    const id = subject.data?.id;
    const seen = new Set();
    for (const alias of Array.isArray(subject.data?.aliases) ? subject.data.aliases : []) {
      if (typeof alias !== "string") continue;
      const key = subjectKey(alias);
      if (/\d/.test(alias)) errors.push(`${at}: alias “${alias}” has a digit; aliases are common names, never a school's course code`);
      if (seen.has(key)) errors.push(`${at}: alias “${alias}” appears twice`);
      seen.add(key);
      const named = subjectNames.get(key);
      if (named === id) errors.push(`${at}: alias “${alias}” is the subject's own name`);
      else if (named !== undefined) errors.push(`${at}: alias “${alias}” is the name of the subject ${named}; ${id} can't have it too`);
      const byId = subjectIds.get(key.replace(/-/g, " "));
      if (byId !== undefined && byId !== id && byId !== named) errors.push(`${at}: alias “${alias}” is the ID of the subject ${byId}; ${id} can't have it`);
      for (const other of aliasOwners.get(key) ?? []) {
        if (other !== subject && other.data.id !== id) errors.push(`${at}: alias “${alias}” is also an alias of ${other.data.id}; an alias leads to one subject only`);
      }
    }
  }

  // Every concept in the whole bank, by ref, so prerequisites can cross packs and subjects.
  const concepts = new Map();
  const itemIds = new Map();
  for (const pack of all.packs) {
    for (const concept of Array.isArray(pack.data?.concepts) ? pack.data.concepts : []) {
      if (typeof concept?.id !== "string") continue;
      const ref = `${pack.subjectFolder}/${concept.id}`;
      if (concepts.has(ref) && concepts.get(ref).pack !== pack) {
        if (bank.packs.includes(pack)) errors.push(`${where(pack, "pack.json")}: concept “${concept.id}” is also in ${concepts.get(ref).pack.data.id}`);
        continue;
      }
      concepts.set(ref, { pack, concept });
    }
    for (const item of Array.isArray(pack.data?.items) ? pack.data.items : []) {
      if (typeof item?.id !== "string") continue;
      if (itemIds.has(item.id) && itemIds.get(item.id) !== pack && bank.packs.includes(pack)) errors.push(`${where(pack, "pack.json")}: item “${item.id}” is also in ${itemIds.get(item.id).data.id}`);
      itemIds.set(item.id, pack);
    }
  }

  for (const pack of bank.packs) {
    const at = where(pack, "pack.json");
    const data = pack.data;
    if (!validPack(data)) {
      errors.push(...schemaErrors(validPack, at));
      continue;
    }
    const fail = (message) => errors.push(`${at}: ${message}`);
    if (data.subject !== pack.subjectFolder) fail(`subject “${data.subject}” doesn't match its folder “${pack.subjectFolder}”`);
    if (data.id !== `${pack.subjectFolder}.${pack.folder}`) fail(`id “${data.id}” should be “${pack.subjectFolder}.${pack.folder}”`);
    if (!all.subjects.some((subject) => subject.folder === pack.subjectFolder)) fail(`its subject has no subject.json`);

    const byId = new Map();
    /** Each misconception in the pack, by ID, with the items whose wrong choices give it away. */
    const misconceptions = new Map();
    for (const concept of data.concepts) {
      if (byId.has(concept.id)) fail(`concept “${concept.id}” appears twice`);
      byId.set(concept.id, concept);
      for (const misconception of concept.misconceptions ?? []) {
        if (misconceptions.has(misconception.id)) fail(`misconception “${misconception.id}” appears twice; a misconception's ID is unique in its pack`);
        misconceptions.set(misconception.id, { concept: concept.id, items: new Set() });
      }
      const names = [concept.name, ...(concept.aliases ?? [])].map((name) => name.toLowerCase());
      if (new Set(names).size !== names.length) fail(`concept “${concept.id}” repeats its name in its aliases`);
      const elements = new Set();
      for (const element of concept.elements ?? []) {
        if (elements.has(element.id)) fail(`concept “${concept.id}” has element “${element.id}” twice`);
        elements.add(element.id);
      }
      for (const required of concept.requires ?? []) {
        const ref = refOf(data.subject, required);
        if (ref === `${data.subject}/${concept.id}`) fail(`concept “${concept.id}” requires itself`);
        else if (!concepts.has(ref)) fail(`concept “${concept.id}” requires “${required}”, which isn't in the bank`);
      }
      const words = (concept.explain?.text ?? "").trim().split(/\s+/).filter(Boolean).length;
      if (concept.explain && (words < 40 || words > 130)) fail(`concept “${concept.id}” has an explanation of ${words} words; write 50 to 110`);
    }

    const artifacts = new Map();
    for (const artifact of data.artifacts) {
      if (artifacts.has(artifact.id)) fail(`artifact “${artifact.id}” appears twice`);
      artifacts.set(artifact.id, artifact);
    }
    const asset = (path, what) => {
      const file = join(pack.dir, path);
      if (!existsSync(file)) {
        (allowMissingAssets ? warnings : errors).push(`${at}: ${what} file ${path} is missing`);
        return null;
      }
      const size = statSync(file).size;
      if (size > MAX_ASSET_BYTES) fail(`${path} is ${(size / 1048576).toFixed(1)} MB; keep assets under 2 MB`);
      return file;
    };
    for (const artifact of data.artifacts) {
      if (artifact.kind === "diagram") {
        const file = asset(artifact.file, `diagram “${artifact.id}”’s`);
        if (file) {
          const svg = readFileSync(file, "utf8");
          if (!/viewBox\s*=\s*["']0 0 1200 900["']/.test(svg)) fail(`${artifact.file} needs viewBox="0 0 1200 900"`);
          for (const pattern of SVG_FORBIDDEN) if (pattern.test(svg)) fail(`${artifact.file} holds something an SVG here may not: ${pattern.source}`);
        }
        const spots = artifact.hotspots ?? [];
        const seen = new Set();
        for (const spot of spots) {
          if (seen.has(spot.id)) fail(`diagram “${artifact.id}” has hotspot “${spot.id}” twice`);
          seen.add(spot.id);
        }
        // x and r are fractions of the width, y of the height: compare in the picture's own 1200 by 900 units.
        for (let i = 0; i < spots.length; i++) {
          for (let j = i + 1; j < spots.length; j++) {
            const distance = Math.hypot((spots[i].x - spots[j].x) * 1200, (spots[i].y - spots[j].y) * 900);
            if (distance < (spots[i].r + spots[j].r) * 1200) fail(`diagram “${artifact.id}”: hotspots “${spots[i].id}” and “${spots[j].id}” overlap`);
          }
        }
      } else if (artifact.kind === "model3d") {
        asset(artifact.files.usdz, `model “${artifact.id}”’s`);
        if (artifact.files.glb) asset(artifact.files.glb, `model “${artifact.id}”’s`);
        asset(artifact.poster, `model “${artifact.id}”’s poster`);
      } else if (artifact.kind === "sequence") {
        const over = artifacts.get(artifact.over);
        if (!over || over.kind !== "diagram") fail(`sequence “${artifact.id}” plays over “${artifact.over}”, which isn't a diagram in this pack`);
        else {
          const spots = new Set((over.hotspots ?? []).map((spot) => spot.id));
          for (const step of artifact.steps) if (step.focus && !spots.has(step.focus)) fail(`sequence “${artifact.id}” focuses on “${step.focus}”, which isn't a hotspot of “${artifact.over}”`);
        }
      }
    }
    for (const concept of data.concepts) {
      if (concept.explain?.artifact && !artifacts.has(concept.explain.artifact)) fail(`concept “${concept.id}” explains with “${concept.explain.artifact}”, which isn't an artifact in this pack`);
    }

    const verified = new Map(data.concepts.map((concept) => [concept.id, 0]));
    const seenItems = new Set();
    for (const item of data.items) {
      const failItem = (message) => fail(`item “${item.id}” ${message}`);
      if (item.kind === "choice" && item.mistakes) {
        if (item.mistakes.length !== item.choices.length) failItem(`has ${item.mistakes.length} entries in mistakes for ${item.choices.length} choices; it needs one for each`);
        else if (item.mistakes[item.answer] !== null) failItem("names a mistake for its right choice; that entry of mistakes must be null");
        for (const id of item.mistakes) {
          if (id === null) continue;
          if (!misconceptions.has(id)) failItem(`says a wrong choice gives away “${id}”, which no concept in the pack lists as a misconception`);
          else misconceptions.get(id).items.add(item.id);
        }
      } else if (item.mistakes) failItem(`is a ${item.kind} item, and only choice items have mistakes`);
      if (kinds && !kinds.includes(item.kind)) failItem(`is a ${item.kind} item, and this pack takes only ${kinds.join(" and ")} items`);
      if (textOnly && (item.kind === "label" || item.artifact)) failItem("uses a picture, and this pack is text only");
      if (item.kind === "choice" && item.verification.status !== "rejected") {
        const text = `${item.prompt} ${item.explanation}`;
        const place = PLACE.exec(text);
        if (place) failItem(`names a choice by its place (“${place[0]}”); apps shuffle the choices, so say what the choice says`);
        else if (MAYBE_PLACE.test(text)) (strictCues ? errors : warnings).push(`${at}: item “${item.id}” seems to name a choice by its place (“${MAYBE_PLACE.exec(text)[0]}”); apps shuffle the choices, so say what the choice says`);
      }
      if (seenItems.has(item.id)) failItem("appears twice");
      seenItems.add(item.id);
      if (!item.id.startsWith(`${data.id}.`) || !SLUG.test(item.id.slice(data.id.length + 1))) failItem(`should be named “${data.id}.<name>”`);
      const concept = byId.get(item.concept);
      if (!concept) {
        failItem(`checks “${item.concept}”, which isn't a concept in this pack`);
        continue;
      }
      if (item.element && !(concept.elements ?? []).some((element) => element.id === item.element)) failItem(`checks element “${item.element}”, which “${item.concept}” doesn't have`);
      if (item.artifact && !artifacts.has(item.artifact)) failItem(`shows “${item.artifact}”, which isn't an artifact in this pack`);
      if (item.kind === "choice") {
        if (item.answer >= item.choices.length) failItem("has an answer past its last choice");
        if (item.choices.some((choice) => /^(all|none) of the above\.?$/i.test(choice.trim()))) failItem("has an “all of the above” choice");
      }
      if (item.kind === "label") {
        const diagram = artifacts.get(item.artifact);
        if (!diagram || diagram.kind !== "diagram") failItem("needs a diagram to tap");
        else if (!(diagram.hotspots ?? []).some((spot) => spot.id === item.target)) failItem(`targets “${item.target}”, which isn't a hotspot of “${item.artifact}”`);
        else if ((diagram.hotspots ?? []).length < 3) failItem("is on a diagram with fewer than 3 hotspots, so it's a guess");
      }
      if (item.verification.status === "verified") {
        if (item.verification.agreed > item.verification.solvers) failItem("says more solvers agreed than answered");
        else if (item.verification.agreed < item.verification.solvers) failItem(`says only ${item.verification.agreed} of ${item.verification.solvers} solvers agreed, so it can't be verified`);
        verified.set(item.concept, verified.get(item.concept) + 1);
      }
    }
    for (const [id, count] of verified) {
      if (count < 4) (requireVerified ? errors : warnings).push(`${at}: concept “${id}” has ${count} verified item${count === 1 ? "" : "s"}; a pack needs 4 for each`);
    }
    for (const [id, entry] of misconceptions) {
      if (fidelity && entry.items.size < 2) errors.push(`${at}: misconception “${id}” is given away by wrong choices in ${entry.items.size} item${entry.items.size === 1 ? "" : "s"}; it takes 2 to tell it from a slip`);
    }
    if (fidelity) {
      for (const concept of data.concepts) if ((concept.misconceptions ?? []).length < 2) errors.push(`${at}: concept “${concept.id}” lists ${(concept.misconceptions ?? []).length} misconception${(concept.misconceptions ?? []).length === 1 ? "" : "s"}; name at least 2 wrong ideas students bring to it`);
      const live = data.items.filter((item) => item.verification.status !== "rejected");
      const facts = live.filter((item) => item.difficulty === 1).length;
      if (live.length && facts / live.length > 0.4) errors.push(`${at}: ${facts} of ${live.length} items only ask for a fact (difficulty 1); at most 40% may, so that most items make a student use the idea`);
    }
    // A student can score without knowing the subject when the right choice stands out by its length.
    const choices = data.items.filter((item) => item.kind === "choice" && item.verification.status !== "rejected");
    for (const [word, count] of [["longest", rightIsLongest(data.items).length], ["shortest", rightIsShortest(data.items).length]]) {
      if (choices.length >= 12 && count / choices.length > LONGEST_SHARE) (strictCues ? errors : warnings).push(`${at}: the right choice is the ${word} in ${count} of ${choices.length} choice items; make each item's choices alike in length (node tools/cues.mjs lists them)`);
    }
    if (textOnly) {
      if (data.artifacts.length) errors.push(`${at}: has ${data.artifacts.length} artifact${data.artifacts.length === 1 ? "" : "s"}, and this pack is text only`);
      for (const concept of data.concepts) if (concept.explain?.artifact) errors.push(`${at}: concept “${concept.id}” shows an artifact with its explanation, and this pack is text only`);
    }
  }

  // Prerequisites must not cycle, anywhere in the bank.
  const state = new Map();
  const visit = (ref, path) => {
    if (state.get(ref) === "done") return;
    if (state.get(ref) === "open") {
      errors.push(`prerequisites cycle: ${[...path.slice(path.indexOf(ref)), ref].join(" → ")}`);
      return;
    }
    state.set(ref, "open");
    const entry = concepts.get(ref);
    for (const required of entry?.concept.requires ?? []) {
      const next = refOf(entry.pack.subjectFolder, required);
      if (concepts.has(next)) visit(next, [...path, ref]);
    }
    state.set(ref, "done");
  };
  for (const ref of concepts.keys()) visit(ref, []);

  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const only = args.find((arg) => !arg.startsWith("--"));
  const all = loadBank(bankRoot);
  const bank = only ? loadBank(bankRoot, only) : all;
  // A path that names nothing would check nothing and pass, which the author and repair prompts would take for a clean pack.
  if (only && !bank.problems.length && !isLoadedFolder(bank, only)) {
    console.log(`error: ${only} is not a subject or pack folder`);
    process.exit(1);
  }
  const { errors, warnings } = checkBank(bank, {
    all,
    allowMissingAssets: args.includes("--allow-missing-assets"),
    requireVerified: args.includes("--require-verified"),
    textOnly: args.includes("--text-only"),
    kinds: args.find((arg) => arg.startsWith("--kinds="))?.slice(8).split(",").filter(Boolean) ?? null,
    strictCues: args.includes("--strict-cues"),
    fidelity: args.includes("--fidelity"),
  });
  for (const warning of warnings) console.log(`warning: ${warning}`);
  for (const error of errors) console.log(`error: ${error}`);
  const items = bank.packs.flatMap((pack) => Array.isArray(pack.data?.items) ? pack.data.items : []);
  const verified = items.filter((item) => item?.verification?.status === "verified").length;
  console.log(`${bank.subjects.length} subject${bank.subjects.length === 1 ? "" : "s"}, ${bank.packs.length} pack${bank.packs.length === 1 ? "" : "s"}, ${items.length} items (${verified} verified): ${errors.length} error${errors.length === 1 ? "" : "s"}, ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`);
  process.exit(errors.length ? 1 : 0);
}
