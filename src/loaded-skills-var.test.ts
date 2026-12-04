import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { cleanupDir, createTestLoader, InMemoryStorage } from "./test-helpers.js";

const root = resolve(__dirname, "..");
const read = (f: string): string => readFileSync(resolve(root, f), "utf8");

describe("{{loaded_skills}}: a spawning state names the skills its session loaded", () => {
  let dir = "";
  afterEach(() => {
    if (dir) cleanupDir(dir);
  });

  const WF = {
    initial: "gate",
    states: {
      gate: {
        prompt: "Gate",
        skills: ["skill-a", "?skill-b"],
        transitions: { continue: "work" },
      },
      work: {
        prompt: "Spawn with: Skills to load first: {{loaded_skills}}.",
        transitions: { done: "end" },
      },
      end: { prompt: "Done", terminal: true, outcome: "complete" },
    },
  };

  function setup() {
    const storage = new InMemoryStorage();
    const t = createTestLoader({ wf: WF });
    dir = t.dir;
    return { storage, engine: new Engine(storage, t.loader, new Executor()) };
  }

  it("renders the loaded names, the optional prefix stripped", async () => {
    const { engine } = setup();
    const { sessionId } = await engine.start("wf");
    const r = await engine.transition(sessionId, "continue");
    expect(r.prompt).toContain("Skills to load first: skill-a, skill-b.");
  });

  it("a selector gate renders the skills the agent reported, not the selector's own name", async () => {
    const t = createTestLoader({
      wf: {
        initial: "gate",
        states: {
          gate: {
            prompt: "Gate",
            skills: ["coding-skill-selector", "?project-skill-selector"],
            transitions: { continue: "work" },
          },
          work: {
            prompt: "Spawn with: Skills to load first: {{loaded_skills}}.",
            transitions: { done: "end" },
          },
          end: { prompt: "Done", terminal: true, outcome: "complete" },
        },
      },
    });
    dir = t.dir;
    const engine = new Engine(new InMemoryStorage(), t.loader, new Executor());
    const started = await engine.start("wf");
    const { sessionId } = started;
    expect(started.prompt).toContain('"skills_loaded"');
    const r = await engine.transition(sessionId, "continue", undefined, {
      skills_loaded: "lang-haxe, hxq",
    });
    expect(r.prompt).toContain("Skills to load first: lang-haxe, hxq.");
    expect(r.prompt).not.toContain("coding-skill-selector");
  });

  it("renders none before any skill is loaded", async () => {
    const t = createTestLoader({
      wf: {
        initial: "work",
        states: {
          work: { prompt: "Skills: {{loaded_skills}}.", transitions: { done: "end" } },
          end: { prompt: "Done", terminal: true, outcome: "complete" },
        },
      },
    });
    dir = t.dir;
    const engine = new Engine(new InMemoryStorage(), t.loader, new Executor());
    const s = await engine.start("wf");
    const st = engine.getStatus(s.sessionId);
    expect(st.prompt).toContain("Skills: none.");
  });

  it("drops a skill loaded before a context clear (a stale epoch)", async () => {
    const { storage, engine } = setup();
    const { sessionId } = await engine.start("wf");
    await engine.transition(sessionId, "continue");
    const s = storage.read(sessionId)!;
    await storage.write(sessionId, { ...s, skill_epoch: 1 });
    const st = engine.getStatus(sessionId);
    expect(st.prompt).toContain("Skills to load first: none.");
  });
});

describe("the bundled prompts and agents carry the state's skills to a sub-agent", () => {
  for (const f of ["templates/planning.yaml", "templates/explore.yaml"]) {
    it(`${f} names workflow:recon with the skill line, never a bare built-in type`, () => {
      const text = read(f);
      expect(text).toContain('subagent_type: "workflow:recon"');
      expect(text).toContain("Skills to load first: {{loaded_skills}}.");
      expect(text).not.toMatch(/Plan\/Explore subagents/u);
      expect(text).not.toMatch(/flat `Explore`-type agents/u);
    });
  }

  for (const f of ["agents/recon.md", "agents/reviewer.md"]) {
    it(`${f} has the Skill tool and loads the named skills first`, () => {
      const text = read(f);
      const tools = /^tools: (.*)$/mu.exec(text)?.[1].split(/,\s*/u) ?? [];
      expect(tools).toContain("Skill");
      expect(text).toMatch(/Skills to load first:/u);
      expect(text).toMatch(/FIRST calls are `Skill`/u);
    });
  }
});
