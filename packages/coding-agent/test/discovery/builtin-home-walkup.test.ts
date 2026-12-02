/**
 * The native project walk-up must never treat home or temporary roots as project config dirs.
 * A cwd under home with no closer repo root (Windows temp dirs, scratch folders)
 * otherwise loads the user's ~/.omp/SYSTEM.md, RULES.md and AGENTS.md as project
 * config, even when the agent dir points elsewhere (profiles, isolated runs).
 */
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getManagedSkillsDir } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/capability";
import { contextFileCapability } from "@oh-my-pi/pi-coding-agent/capability/context-file";
import { type Rule, ruleCapability } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { type Skill, skillCapability } from "@oh-my-pi/pi-coding-agent/capability/skill";
import { type SystemPrompt, systemPromptCapability } from "@oh-my-pi/pi-coding-agent/capability/system-prompt";
import type { LoadContext } from "@oh-my-pi/pi-coding-agent/capability/types";
import { loadSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import {
	getSkillStorePath,
	SKILLS_LOCK_FILE,
	STORE_INTEGRITY_FILE,
	writeSkillsLock,
} from "@oh-my-pi/pi-coding-agent/skillshare/manifest";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "../helpers/settings-test-state";
import { loadProvider, useDiscoveryDirs, writeFile } from "../helpers/tcodingagen30-discovery-builtin";

// Explicit LoadContexts only: HOME stays real (tests spy on os.homedir() as needed) and no settings are bound.
const dirs = useDiscoveryDirs("pi-home-walkup-", { isolateHome: false, settings: false });
let tempDir: string;
let home: string;
const REX_ENV_KEYS = ["REX_SESSION", "REX_BLOCK", "REX_SUBAGENT_VIEWER"] as const;
let savedRexEnv: (string | undefined)[];

/** Writes SYSTEM.md, RULES.md, AGENTS.md and a `name` skill into `root/.omp`; returns their paths as `loadAll` reports them. */
function seedConfig(root: string, name: string) {
	const paths = {
		prompts: [path.join(root, ".omp", "SYSTEM.md")],
		rules: [path.join(root, ".omp", "RULES.md")],
		contexts: [path.join(root, ".omp", "AGENTS.md")],
		skills: [path.join(root, ".omp", "skills", name, "SKILL.md")],
	};
	writeFile(paths.prompts[0], `${name} system prompt\n`);
	writeFile(paths.rules[0], `${name} rule\n`);
	writeFile(paths.contexts[0], `${name} agents\n`);
	writeFile(paths.skills[0], `---\nname: ${name}\ndescription: ${name} skill\n---\nbody\n`);
	return paths;
}

/** Paths each native provider loads for `ctx`. */
async function loadAll(ctx: LoadContext) {
	const paths = async (capabilityId: string) =>
		(await loadProvider<{ path: string }>(capabilityId, "native", ctx)).map(item => item.path);
	return {
		prompts: await paths(systemPromptCapability.id),
		rules: await paths(ruleCapability.id),
		contexts: await paths(contextFileCapability.id),
		skills: await paths(skillCapability.id),
	};
}

const NOTHING = { prompts: [], rules: [], contexts: [], skills: [] };

/** A `project/.omp/SYSTEM.md` loads at project level from `project/nested`. */
async function expectProjectPrompt(project: string): Promise<void> {
	writeFile(path.join(project, ".omp", "SYSTEM.md"), "project system prompt\n");
	const ctx = { cwd: path.join(project, "nested"), home, repoRoot: null };
	const prompts = await loadProvider<SystemPrompt>(systemPromptCapability.id, "native", ctx);
	expect(prompts.map(p => [p.path, p.level])).toEqual([[path.join(project, ".omp", "SYSTEM.md"), "project"]]);
}

beforeEach(() => {
	savedRexEnv = REX_ENV_KEYS.map(key => process.env[key]);
	tempDir = dirs.root;
	home = dirs.home;
	// The user config root holds operator files; the active agent dir is isolated elsewhere.
	seedConfig(home, "operator");
	setAgentDir(path.join(tempDir, "isolated-agent"));
});

afterEach(() => {
	REX_ENV_KEYS.forEach((key, i) => restoreEnvValue(key, savedRexEnv[i]));
});

test("native project config is found below the temporary root but never at or above it", async () => {
	const tempRoot = path.join(tempDir, "tmp");
	const scratch = path.join(tempRoot, "scratch", "work");
	const project = path.join(tempRoot, "project");
	fs.mkdirSync(scratch, { recursive: true });
	fs.mkdirSync(path.join(project, "nested"), { recursive: true });
	vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	seedConfig(tempRoot, "temporary");
	seedConfig(tempDir, "temporary");

	expect(await loadAll({ cwd: scratch, home, repoRoot: null })).toEqual(NOTHING);

	await expectProjectPrompt(project);
});

test("a repo-local session agent directory does not hide native project config or skills", async () => {
	const project = dirs.project;
	const cwd = path.join(project, "nested");
	const agentDir = path.join(project, ".omp", "agent");
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	vi.spyOn(os, "homedir").mockReturnValue(home);
	const seeded = seedConfig(project, "project");

	expect(await loadAll({ cwd, home, repoRoot: project, agentDir })).toEqual(seeded);
});

test.each([undefined, ".pi"])(
	"native project discovery skips a foreign user config root without hiding a workspace above it (PI_CONFIG_DIR=%s)",
	async configDirName => {
		if (configDirName) process.env.PI_CONFIG_DIR = configDirName;
		const foreignHome = path.join(tempDir, "alice");
		const cwd = path.join(foreignHome, "scratch", "work");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(path.join(foreignHome, ".omp", "agent"), { recursive: true });
		fs.mkdirSync(path.join(foreignHome, ".omp", "plugins"), { recursive: true });
		vi.spyOn(os, "homedir").mockReturnValue(home);
		seedConfig(foreignHome, "foreign");
		const workspace = seedConfig(tempDir, "workspace");

		expect(await loadAll({ cwd, home, repoRoot: null })).toEqual(workspace);
	},
);

test("an overridden discovery home does not make the process home a native project config root", async () => {
	const cwd = path.join(home, "scratch", "work");
	fs.mkdirSync(cwd, { recursive: true });
	vi.spyOn(os, "homedir").mockReturnValue(home);

	expect(await loadAll({ cwd, home: path.join(tempDir, "other-home"), repoRoot: null })).toEqual(NOTHING);
});

test("a cwd under home without a repo skips ~/.omp but finds a project .omp between cwd and home", async () => {
	const tempCwd = path.join(home, "AppData", "Local", "Temp", "work");
	fs.mkdirSync(tempCwd, { recursive: true });
	const fromHome = (p: string) => p.startsWith(path.join(home, ".omp") + path.sep);
	const loaded = await loadAll({ cwd: tempCwd, home, repoRoot: null });
	expect(Object.values(loaded).flat().filter(fromHome)).toEqual([]);

	const project = path.join(home, "scratch");
	fs.mkdirSync(path.join(project, "nested"), { recursive: true });
	await expectProjectPrompt(project);
});

test("noncanonical home never becomes a native project config root", async () => {
	const project = path.join(home, "scratch");
	const cwd = path.join(project, "nested");
	const link = path.join(tempDir, "home-link");
	fs.mkdirSync(cwd, { recursive: true });
	fs.symlinkSync(home, link, "dir");
	writeFile(path.join(project, ".omp", "SYSTEM.md"), "project system prompt\n");

	for (const alias of [`${home}${path.sep}`, link]) {
		const { prompts, rules, skills } = await loadAll({ cwd, home: alias, repoRoot: null });
		expect(prompts).toEqual([path.join(project, ".omp", "SYSTEM.md")]);
		expect(rules).not.toContain(path.join(home, ".omp", "RULES.md"));
		expect(skills).not.toContain(path.join(home, ".omp", "skills", "operator", "SKILL.md"));
	}

	const atHome = await loadProvider<Rule>(ruleCapability.id, "native", { cwd: home, home: link, repoRoot: null });
	expect(atHome.some(rule => rule._source.level === "project")).toBe(false);
});

test("Rex-enabled discovery exposes runtime workspace guidance through the real skill loader", async () => {
	const cwd = path.join(tempDir, "project");
	fs.mkdirSync(cwd, { recursive: true });
	vi.spyOn(os, "homedir").mockReturnValue(home);
	process.env.REX_SESSION = "fixture-session";
	process.env.REX_BLOCK = "fixture-anchor";
	delete process.env.REX_SUBAGENT_VIEWER;

	const result = await loadSkills({ cwd, includeSkills: ["rex-omp-workspace"] });

	expect(result.skills.map(skill => skill.filePath)).toEqual([
		path.resolve(import.meta.dir, "../../rex-workspace/skills/rex-omp-workspace/SKILL.md"),
	]);
});

test.each([
	[undefined, undefined, undefined],
	["fixture-session", undefined, undefined],
	[undefined, "fixture-anchor", undefined],
	["fixture-session", "fixture-anchor", "0"],
])("workspace guidance stays absent without enabled Rex context (%s, %s, %s)", async (session, block, enabled) => {
	const cwd = path.join(tempDir, "project");
	fs.mkdirSync(cwd, { recursive: true });
	vi.spyOn(os, "homedir").mockReturnValue(home);
	for (const [key, value] of [
		["REX_SESSION", session],
		["REX_BLOCK", block],
		["REX_SUBAGENT_VIEWER", enabled],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}

	const result = await loadSkills({ cwd, includeSkills: ["rex-omp-workspace"] });

	expect(result.skills).toEqual([]);
});

test.each(["native-user", "agents-user", "native-project", "agents-project"])(
	"an authored %s workspace skill keeps its name instead of the bundled guidance",
	async source => {
		const cwd = path.join(tempDir, "project");
		fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
		vi.spyOn(os, "homedir").mockReturnValue(home);
		process.env.REX_SESSION = "fixture-session";
		process.env.REX_BLOCK = "fixture-anchor";
		delete process.env.REX_SUBAGENT_VIEWER;
		const roots: Record<string, string> = {
			"native-user": path.join(tempDir, "isolated-agent", "skills"),
			"agents-user": path.join(home, ".agents", "skills"),
			"native-project": path.join(cwd, ".omp", "skills"),
			"agents-project": path.join(cwd, ".agents", "skills"),
		};
		const authored = path.join(roots[source], "rex-omp-workspace", "SKILL.md");
		writeFile(authored, "---\nname: rex-omp-workspace\ndescription: Project workflow\n---\nUse our workflow.\n");

		const capability = await loadCapability<Skill>(skillCapability.id, { cwd });
		const loaded = await loadSkills({ cwd, includeSkills: ["rex-omp-workspace"] });

		expect(capability.items.find(skill => skill.name === "rex-omp-workspace")?.path).toBe(authored);
		expect(loaded.skills.map(skill => skill.filePath)).toEqual([authored]);
	},
);

test.each(["user", "project"] as const)(
	"an installed skillshare %s workspace skill is not displaced or duplicated by bundled guidance",
	async level => {
		const cwd = path.join(tempDir, "project");
		fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
		vi.spyOn(os, "homedir").mockReturnValue(home);
		process.env.REX_SESSION = "fixture-session";
		process.env.REX_BLOCK = "fixture-anchor";
		delete process.env.REX_SUBAGENT_VIEWER;
		const name = "rex-omp-workspace";
		const version = "1.0.0";
		const integrity = "sha512-workspace-fixture";
		const store = getSkillStorePath("workspace", name, version);
		writeFile(
			path.join(store, "SKILL.md"),
			`---\nname: ${name}\ndescription: Installed project workflow\n---\nUse the installed workflow.\n`,
		);
		writeFile(path.join(store, STORE_INTEGRITY_FILE), `${integrity}\n`);
		const lockDir = level === "user" ? path.join(tempDir, "isolated-agent") : path.join(cwd, ".omp");
		await writeSkillsLock(path.join(lockDir, SKILLS_LOCK_FILE), {
			version: 1,
			skills: {
				[`@workspace/${name}`]: {
					version,
					integrity,
					resolved: `/api/v1/skills/@workspace/${name}/versions/${version}/tarball`,
				},
			},
		});

		const loaded = await loadSkills({ cwd });
		const installed = loaded.skills.filter(skill => skill.name === name);

		expect(installed.map(skill => [skill.filePath, skill.source])).toEqual([
			[path.join(fs.realpathSync(store), "SKILL.md"), `skillshare:${level}`],
		]);
		expect(loaded.skills.some(skill => skill.source === "rex-workspace:user")).toBe(false);
	},
);

test("a managed workspace skill remains authoritative instead of bundled guidance claiming its name", async () => {
	const cwd = path.join(tempDir, "project");
	fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
	vi.spyOn(os, "homedir").mockReturnValue(home);
	process.env.REX_SESSION = "fixture-session";
	process.env.REX_BLOCK = "fixture-anchor";
	delete process.env.REX_SUBAGENT_VIEWER;
	const managed = path.join(getManagedSkillsDir(), "rex-omp-workspace", "SKILL.md");
	writeFile(
		managed,
		"---\nname: rex-omp-workspace\ndescription: Learned project workflow\n---\nUse the learned workflow.\n",
	);

	const loaded = await loadSkills({ cwd });
	const selected = loaded.skills.filter(skill => skill.name === "rex-omp-workspace");

	expect(selected.map(skill => [skill.filePath, skill.source])).toEqual([[managed, "omp-managed:user"]]);
	expect(loaded.skills.some(skill => skill.source === "rex-workspace:user")).toBe(false);
});
