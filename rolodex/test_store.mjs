// Lookup checks against the real Antfly WASM database, with hand-written "transcripts".
// Usage: node test_store.mjs   (needs dist/, written by build_static.py)
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { createRolodex, searchable, timeEntries } from "./static/store.js";
import { instantiateAntflyEmbeddedApiFromBytes } from "./vendor/antfly-db/antfly_embedded_wasm_client.mjs";

const stored = JSON.parse(await readFile(new URL("./dist/entries.json", import.meta.url), "utf8"));
// A fixed Wednesday, so the date entries are the same on every run.
const entries = [...stored, ...timeEntries(stored, new Date(2026, 11, 9))];
const api = await instantiateAntflyEmbeddedApiFromBytes(await readFile(new URL("./dist/db/antfly.wasm", import.meta.url)));
api.open();
api.putMany(Object.fromEntries(entries.map(searchable)));
api.runUntilIdle();
const rolodex = createRolodex(api, entries);
const person = (text) => ({ text, kind: "person" }), org = (text) => ({ text, kind: "org" });
const cases = [
  ["exact company", "Yesterday I sent the pricing over to Walmart.", [org("Walmart")], ["Walmart", "Yesterday"]],
  ["company by its other name", "The dashboards move to Google Cloud this week.", [org("Google Cloud")], ["Alphabet", "This week"]],
  ["misheard company", "The contract redlines went back to Abvie legal.", [org("Abvie")], ["AbbVie"]],
  ["misheard company with the wrong label", "The session with Qualcom went well.", [person("Qualcom")], ["Qualcomm"]],
  ["long name split in two", "then the connector for sales force is nearly done.", [], ["Salesforce"]],
  ["ampersand name spoken as and", "Procter and Gamble want the onboarding forms back.", [org("Procter and Gamble")], ["Procter & Gamble"]],
  ["initials", "The security questionnaire for J.P. Morgan is half done.", [org("J.P. Morgan")], ["JPMorgan Chase"]],
  ["full name without GLiNER", "Maya is meeting Solveig Halvorsen on Friday.", [], ["Friday", "Solveig Halvorsen"]],
  ["full name misheard", "Maya is meeting Solveig Halverson on Friday.", [person("Solveig Halverson")], ["Friday", "Solveig Halvorsen"]],
  ["team names are not lookups", "Maya and Jonas and Priya talked to Dev and Lena.", [person("Maya"), person("Jonas"), person("Priya"), person("Dev"), person("Lena")], []],
  ["lowercase common words", "she needs a visa, an apple and a new adobe house near the oracle.", [], []],
  ["unique first name", "I think Zoltan wants the test results next week.", [person("Zoltan")], ["Next week", "Zoltan Farkas"]],
  ["unique first name GLiNER missed", "I think Zoltan wants the test results next week.", [], ["Next week", "Zoltan Farkas"]],
  ["shared first name with company", "Jarek over at Qualcomm offered early modem access.", [person("Jarek"), org("Qualcomm")], ["Jarek Wisniewski", "Qualcomm"]],
  ["shared first name, topical context", "Jarek said the lead time on the battery monitor chip is fourteen weeks.", [person("Jarek")], ["Jarek Novak"]],
  ["shared first name, no context", "I emailed Jarek about it.", [person("Jarek")], []],
  ["someone else's full name", "Did you read what Jarek Kowalski wrote?", [person("Jarek Kowalski")], []],
  ["unknown person", "I met someone named Bartholomew Quince.", [person("Bartholomew Quince")], []],
  ["capitalized word that is not a name", "Will that work for everyone? Chase it up soon.", [], []],
  ["short form of a company", "Goldman asked for the revenue model.", [org("Goldman")], ["Goldman Sachs"]],
  ["a cat by name", "Tomas is taking Bartleby and Ptolemy in for their physicals.", [person("Bartleby"), person("Ptolemy")], ["Bartleby", "Ptolemy"]],
  ["a cat's name as an ordinary word", "there was marzipan and a clementine on the table.", [], []],
  ["a product", "The quieter rotor profile ships in the Lynx 4 firmware.", [], ["Lynx 4"]],
  ["a product heard as two words", "Dev is recalibrating Whisker Sense now.", [], ["WhiskerSense"]],
  ["an invented organization, misheard", "Brindelwood signed off on the physicals.", [org("Brindelwood")], ["Brindlewood Veterinary Partners"]],
  ["a weekday and a relative day", "I will send it tomorrow, and the review is on Thursday.", [], ["Thursday", "Tomorrow"]],
  ["a month and a quarter", "The pilot closes in January, so it lands in Q1.", [], ["January", "Q1"]],
  ["a quarter spoken out", "we want this signed before the end of the first quarter.", [], ["Q1"]],
  ["May opening a sentence", "May I ask about Mandy's notes?", [person("Mandy")], []],
  ["May as a month", "The audit moved to May.", [], ["May"]],
  ["a city", "Jonas flies to Houston for the plant walkthrough.", [], ["Houston"]],
  ["a city inside another city's name", "The facility tour is in North Chicago.", [], ["North Chicago"]],
  ["a project and a site", "The Project Tailwind trial at Kestrel Ridge moved a week.", [], ["Kestrel Ridge", "Project Tailwind"]],
];
let failed = 0;
for (const [label, text, mentions, expected] of cases) {
  const started = performance.now();
  const got = rolodex.match({ text, mentions }).map((match) => match.entry.name).sort();
  const ok = JSON.stringify(got) === JSON.stringify([...expected].sort());
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${label} (${(performance.now() - started).toFixed(1)} ms)${ok ? "" : `\n     expected ${JSON.stringify(expected)}\n     got      ${JSON.stringify(got)}`}`);
}
const wisniewski = entries.find((entry) => entry.name === "Jarek Wisniewski").id;
assert.deepEqual(rolodex.match({ text: "Jarek got back to me.", mentions: [person("Jarek")], active: new Set([wisniewski]) }).map((m) => m.entry.name), ["Jarek Wisniewski"]);
console.log("ok   shared first name, already on screen");
// Every name a record or an entry points at is itself an entry, so links on a card can be followed.
for (const entry of entries) for (const name of entry.related) assert.ok(rolodex.named(name), `${entry.name} -> ${name}`);
console.log("ok   every link leads to an entry");
const view = (name) => entries.find((entry) => entry.name === name);
assert.equal(view("Thursday").description.slice(0, 7), "Dec 10.");
assert.deepEqual(view("This week").items.map((item) => item.days).filter((days) => days < -2 || days > 4), []);
assert.match(view("Q1").detail, /2027/); assert.match(view("November").detail, /2026/); assert.match(view("June").detail, /202[67]/);
assert.ok(view("Today").items.length + view("Tomorrow").items.length > 0);
console.log("ok   date entries cover the right days:", ["Today", "Thursday", "This week", "December", "Q4", "Q1"].map((name) => `${name} ${view(name).items.length}`).join(", "));

// The Whisper dictionary is every name and alias, without the dates.
for (const name of ["Solveig Halvorsen", "Google", "Whisker Sense", "Kuching"]) assert.ok(rolodex.names.includes(name), name);
for (const name of ["Thursday", "Q1", "Solveig"]) assert.ok(!rolodex.names.includes(name), name);
console.log(`ok   dictionary: ${rolodex.names.length} names`);
for (const query of ["walmart", "sales force", "refinery inspection", "halvorsen", "veterinarian", "outdoor wind"]) console.log(`search ${JSON.stringify(query)} ->`, rolodex.search(query, 3).map((entry) => entry.name));
process.exit(failed ? 1 : 0);
