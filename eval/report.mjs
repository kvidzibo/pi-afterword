// Summarises results.jsonl: node eval/report.mjs [OUT]
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const rows = readFileSync(`${process.argv[2] ?? join(homedir(), ".local/state/pi-afterword/eval")}/results.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const notes = rows.filter((row) => row.kind === "note"), verdicts = rows.filter((row) => row.kind === "judge" && row.ranking);
const writers = [...new Set(notes.map((row) => row.model))].sort(), judges = [...new Set(verdicts.map((row) => row.model))].sort();
const mean = (list) => list.reduce((sum, value) => sum + value, 0) / list.length;
const at = (list, q) => list.sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))];
console.log("writer | saved | retried | median ms | p90 ms | mean $");
for (const writer of writers) {
	const own = notes.filter((row) => row.model === writer), ms = own.map((row) => row.ms);
	console.log([writer, `${own.filter((row) => row.note).length}/${own.length}`, own.filter((row) => row.attempts.length > 1).length, at(ms, 0.5), at(ms, 0.9), mean(own.map((row) => row.cost)).toFixed(3)].join(" | "));
}
for (const judge of judges) {
	const own = verdicts.filter((row) => row.model === judge);
	console.log(`\n${judge} (${own.length} verdicts): writer | first | mean rank | truth | usefulness | specificity`);
	for (const writer of writers) {
		const seen = own.filter((row) => row.order.includes(writer));
		if (!seen.length) continue;
		console.log([writer, seen.filter((row) => row.ranking[0] === writer).length, mean(seen.map((row) => row.ranking.indexOf(writer) + 1)).toFixed(2),
			...["truth", "usefulness", "specificity"].map((key) => mean(seen.map((row) => row.scores[writer][key])).toFixed(2))].join(" | "));
	}
	for (const [i, a] of writers.entries()) for (const b of writers.slice(i + 1)) {
		const both = own.filter((row) => row.order.includes(a) && row.order.includes(b));
		console.log(`${a} beats ${b}: ${both.filter((row) => row.ranking.indexOf(a) < row.ranking.indexOf(b)).length}/${both.length}`);
	}
}
console.log(`\nfailures: ${JSON.stringify(rows.filter((row) => row.failure).map(({ kind, case: id, model, failure, detail }) => ({ kind, id, model, failure, detail })))}`);
console.log(`total $${rows.reduce((sum, row) => sum + row.cost, 0).toFixed(2)} in ${rows.length} runs`);
