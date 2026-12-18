// Creates a Hyperdrive config from a JSON file that has NO password, adding the password from
// a git-ignored connector file, so it never appears in a file you commit, a chat or your shell
// history. You run this in your own terminal.
//
//   npm run hyperdrive:create -- hyperdrive.enterprise-demo.json .env.enterprise-connector
//
// The JSON is the body cf hyperdrive create takes (name, origin without password, caching).
// The connector file is what npm run db:connector writes: one line ending in the connector
// role's connection string. The password is taken from that string, put into the body in
// memory, and passed to `cf hyperdrive create --body`, which runs without a shell so nothing
// is echoed. cf prints the new config with its id; the password is never in that output.
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const [jsonFile, connectorFile] = process.argv.slice(2);
if (!jsonFile || !connectorFile) {
	console.error("Usage: npm run hyperdrive:create -- <hyperdrive json> <.env connector file>");
	process.exit(1);
}

type Body = { name: string; origin: { host: string; port: number; database: string; user: string; scheme: string; password?: string }; caching?: { disabled: boolean } };
const body = JSON.parse(await readFile(jsonFile, "utf8")) as Body;
if (body.origin.password) {
	console.error(`${jsonFile} has a password in it. Remove it: it comes from ${connectorFile}.`);
	process.exit(1);
}
if (body.caching?.disabled !== true) {
	console.error(`${jsonFile} must have "caching": { "disabled": true }: a cache keyed on SQL text could hand one company another's rows.`);
	process.exit(1);
}

const line = (await readFile(connectorFile, "utf8")).split("\n").find((l) => l.includes("="));
const connector = new URL(line!.slice(line!.indexOf("=") + 1).trim());
if (connector.hostname !== body.origin.host || decodeURIComponent(connector.username) !== body.origin.user) {
	console.error(`${connectorFile} is for ${connector.username}@${connector.hostname.split(".")[0]}, not the host and user in ${jsonFile}.`);
	process.exit(1);
}
body.origin.password = decodeURIComponent(connector.password);

// Run the cf CLI's own entry file with Node, without a shell, so the JSON reaches it intact.
// npm runs scripts from the step folder, so this step's own copy of cf is used.
const cfBin = join(process.cwd(), "node_modules", "cf", "bin", "cf");
try {
	const output = execFileSync(process.execPath, [cfBin, "hyperdrive", "create", "--body", JSON.stringify(body)], { encoding: "utf8" });
	console.log(output.split(body.origin.password).join("***"));
	console.log("Copy the id above and give it to Claude for cloudflare.config.ts.");
} catch (error) {
	const e = error as { stdout?: string; stderr?: string };
	console.error(`${e.stdout ?? ""}${e.stderr ?? ""}`.split(body.origin.password).join("***"));
	process.exit(1);
}
