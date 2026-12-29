import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";

const OMP_MODEL_THINKING_DEFAULTS = {
  "www/gemini-4-neon": "high",
  "www/gemini-helium": "high",
  "www/gpt-6.2-sol": "medium",
  "www/muse-ember-1.1": "max",
  "www/gpt-6.1-terra": "max",
};

function loadRenderedVendorPrompt(agentDir, configPath, model) {
  if (!model) return undefined;
  let source;
  try {
    source = readFileSync(configPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  const mappings = JSON.parse(source.replace(/^\uFEFF/, ""));
  if (!mappings || typeof mappings !== "object" || Array.isArray(mappings)) {
    throw new Error("model-prompts.json must be an object mapping provider/model IDs to relative files");
  }
  for (const [key, file] of Object.entries(mappings)) {
    if (!/^[^\s/]+\/\S+$/.test(key) || typeof file !== "string" || !file.trim()) {
      throw new Error("model-prompts.json contains an invalid provider/model ID or file path");
    }
  }
  const key = `${model.provider}/${model.id}`;
  if (!Object.hasOwn(mappings, key)) return undefined;
  const file = mappings[key];
  if (isAbsolute(file) || win32.isAbsolute(file)) {
    throw new Error("Model prompt files must be relative to the Pi agent directory");
  }
  const promptPath = realpathSync(resolve(agentDir, file));
  const insidePath = relative(realpathSync(agentDir), promptPath);
  if (insidePath === ".." || insidePath.startsWith(`..${sep}`) || isAbsolute(insidePath)) {
    throw new Error("Model prompt files must stay inside the Pi agent directory");
  }
  const prompt = readFileSync(promptPath, "utf8");
  if (!prompt.trim()) throw new Error("Selected model prompt file is empty");
  return prompt.replaceAll("{{model_name}}", () => model.name || model.id);
}

/** @param {any} pi */
export default function modelPrompts(pi) {
  const isOmpHost = typeof pi?.pi?.getAgentDir === "function";
  const configuredDir = isOmpHost
    ? (pi.pi.getAgentDir() || process.env.OMP_CODING_AGENT_DIR || join(homedir(), ".omp", "agent"))
    : (process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
  const agentDir = resolve(String(configuredDir).replace(/^~(?=$|[\\/])/, () => homedir()));
  const configPath = join(agentDir, "model-prompts.json");

  if (isOmpHost) {
    pi.setLabel?.("pi-model-prompts");
    const explicitCliThinking = process.argv.some((a) => a === "--thinking" || a.startsWith("--thinking="));
    const resolveDefaultThinkingFallback = () => {
      try {
        const cfgLevel = pi?.pi?.cfgDefaultThinkingLevel?.get?.(pi.pi.settings);
        if (typeof cfgLevel === "string" && cfgLevel.trim()) return cfgLevel.trim();
      } catch {}
      return "medium";
    };
    const applyThinkingDefault = (ctx, isSwitch = false) => {
      const m = ctx?.model;
      if (!m || typeof pi.setThinkingLevel !== "function") return;
      const modelDefault =
        typeof m?.thinking?.defaultLevel === "string" && m.thinking.defaultLevel.trim()
          ? m.thinking.defaultLevel.trim()
          : undefined;
      const preferred =
        modelDefault ??
        OMP_MODEL_THINKING_DEFAULTS[`${m.provider}/${m.id}`] ??
        OMP_MODEL_THINKING_DEFAULTS[m.id] ??
        (isSwitch ? resolveDefaultThinkingFallback() : undefined);
      if (preferred) {
        const supported = Array.isArray(m?.thinking?.efforts) ? m.thinking.efforts : undefined;
        const level =
          supported && supported.length > 0 && !supported.includes(preferred)
            ? (supported.includes("high") ? "high" : supported[0])
            : preferred;
        try {
          pi.setThinkingLevel(level);
        } catch {}
      }
    };
    pi.on("session_start", (_ev, ctx) => {
      if (!explicitCliThinking) applyThinkingDefault(ctx, false);
    });
    pi.on("model_select", (_ev, ctx) => applyThinkingDefault(ctx, true));
  }

  pi.on("before_agent_start", (event, ctx) => {
    // OMP host: event.systemPrompt is string[]
    if (isOmpHost || (Array.isArray(event?.systemPrompt) && !event?.systemPromptOptions)) {
      const base = Array.isArray(event?.systemPrompt) ? event.systemPrompt : [];
      const stripped = base.filter((s) => !(typeof s === "string" && s.trim().startsWith("<vendor_model>")));
      const rendered = loadRenderedVendorPrompt(agentDir, configPath, ctx?.model);
      if (rendered === undefined) {
        return stripped.length !== base.length ? { systemPrompt: stripped } : undefined;
      }
      return { systemPrompt: [...stripped, `<vendor_model>\n${rendered}\n</vendor_model>`] };
    }

    // Pi host: event.systemPromptOptions.sections
    const options = event.systemPromptOptions;
    if (!options?.sections) throw new Error("pi-model-prompts requires Pi 1.5.2 or later");
    delete options.sections.vendor_model;
    if (options.forceSystemPrompt !== undefined) {
      options.forceSystemPrompt = options.forceSystemPrompt.replace(/(?:\r?\n\r?\n|^)<vendor_model>\r?\n[\s\S]*?\r?\n<\/vendor_model>/g, "");
    }
    const rendered = loadRenderedVendorPrompt(agentDir, configPath, ctx.model);
    if (rendered === undefined) return;
    options.sections.vendor_model = rendered;
    if (options.forceSystemPrompt !== undefined) {
      const separator = options.forceSystemPrompt ? "\n\n" : "";
      options.forceSystemPrompt += `${separator}<vendor_model>\n${options.sections.vendor_model}\n</vendor_model>`;
    }
  });
}
