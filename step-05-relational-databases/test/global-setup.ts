// Runs in Node once per test run. vitest.config.ts created this run's database; the
// function returned here runs after every test file has finished and drops it.
import { dropTestDatabase } from "./postgres";

export default function setup(): () => Promise<void> {
	return dropTestDatabase;
}
