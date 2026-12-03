import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CODEX_DISABLED_FEATURES, DirectorProviderError, codexArgs, codexStreamParser, createDirectorProviderLayer, defaultConfig,
  gjcArgs, gjcStreamParser, parsePlanText, pickGjcCredential, validateImages, type ProviderConfig,
} from "../src/editor/director-provider.ts";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
const row = (o: Record<string, unknown> = {}) => ({ provider: "openai-codex", credentialKind: "oauth", credentialId: 29, disabled: false, identityLabel: "secret-person@example.com", usage: { report: { limits: [{ status: "ok", amount: { remainingFraction: 0.74 } }] } }, ...o });
const accounts = (...rows: unknown[]) => JSON.stringify({ ok: true, accounts: rows });
const code = (e: unknown) => (e as DirectorProviderError).code;

describe("pickGjcCredential", () => {
  it("pins exactly one openai-codex OAuth row and never echoes identity", () => {
    const r = pickGjcCredential(accounts(row(), { provider: "anthropic", credentialKind: "oauth", credentialId: 1, disabled: false }, { provider: "openai-codex", credentialKind: "api_key", credentialId: 2, disabled: false }));
    expect(r).toMatchObject({ ok: true, credentialId: 29 });
    expect(JSON.stringify(r)).not.toMatch(/example\.com|secret/);
  });
  it("disables on ambiguity instead of choosing another row, counting disabled/exhausted rows", () => {
    expect(pickGjcCredential(accounts(row(), row({ credentialId: 30, disabled: true }))).ok).toBe(false);
    expect(pickGjcCredential(accounts(row({ usage: { report: { limits: [{ status: "exhausted" }] } } }), row({ credentialId: 30 }))).ok).toBe(false);
  });
  it("uses only the configured id and never falls through", () => {
    expect(pickGjcCredential(accounts(row(), row({ credentialId: 30 })), 30)).toMatchObject({ ok: true, credentialId: 30 });
    expect(pickGjcCredential(accounts(row(), row({ credentialId: 30, disabled: true })), 30).ok).toBe(false);
    expect(pickGjcCredential(accounts(row()), 31).ok).toBe(false);
  });
  it("rejects disabled, exhausted, API-key-only and unparsable states", () => {
    expect(pickGjcCredential(accounts(row({ disabled: true }))).ok).toBe(false);
    expect(pickGjcCredential(accounts(row({ usage: { report: { limits: [{ status: "exhausted" }] } } }))).ok).toBe(false);
    expect(pickGjcCredential(accounts(row({ credentialKind: "api_key" }))).ok).toBe(false);
    expect(pickGjcCredential("not json").ok).toBe(false);
  });
});

describe("argument pinning", () => {
  it("GJC: provider/model + OAuth credential row, every context/tool disabled, prompt after --", () => {
    const a = gjcArgs("gpt-6-sol", 29, "medium", ["/w/a.jpg"], "-dangerous prompt");
    expect(a.slice(0, 7)).toEqual(["-p", "--mode", "json", "--model", "openai-codex/gpt-6-sol", "--credential", "openai-codex/id:29"]);
    for (const f of ["--no-tools", "--no-mcp", "--no-session", "--no-rules", "--no-skills", "--no-lsp", "--no-pty", "--no-title", "--system-prompt"]) expect(a).toContain(f);
    expect(a).not.toContain("--api-key"); expect(a).not.toContain("--prefer-credential");
    expect(a.slice(a.indexOf("--"))).toEqual(["--", "@/w/a.jpg", "-dangerous prompt"]);
    expect(() => gjcArgs("../x", 29, "medium", [], "p")).toThrow(DirectorProviderError);
  });
  it("Codex: forced ChatGPT login, no user config/rules, ephemeral read-only, features off, images, stdin prompt", () => {
    const a = codexArgs("gpt-6-sol", "low", "/w/s", "/w/s/schema.json", ["/w/a.jpg", "/w/b.jpg"]);
    for (const f of ["exec", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--json", "--output-schema"]) expect(a).toContain(f);
    expect(a[a.indexOf("--sandbox") + 1]).toBe("read-only");
    for (const c of ['forced_login_method="chatgpt"', 'model_provider="openai"', 'web_search="disabled"', "project_doc_max_bytes=0", "mcp_servers={}", "skills.include_instructions=false"]) expect(a[a.indexOf(c) - 1]).toBe("-c");
    for (const f of CODEX_DISABLED_FEATURES) expect(a).toContain(f);
    expect(a.filter(x => x.startsWith("--image="))).toEqual(["--image=/w/a.jpg", "--image=/w/b.jpg"]);
    expect(a.slice(-2)).toEqual(["--", "-"]);
    expect(a.join(" ")).not.toMatch(/api[_-]?key|dangerously|--oss|--profile/);
  });
});

describe("stream parsers", () => {
  const msg = (o: Record<string, unknown> = {}) => JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "openai-codex", model: "gpt-6-sol", stopReason: "stop", content: [{ type: "thinking", thinking: "x" }, { type: "text", text: '{"ok":1}' }], ...o } });
  it("GJC accepts only pinned provider/model text", () => {
    const p = gjcStreamParser("gpt-6-sol"); p.onLine("garbage"); p.onLine(msg()); expect(parsePlanText(p.result())).toEqual({ ok: 1 });
  });
  it.each(["tool_execution_start", "model_fallback_switched", "auto_retry_start", "credential_disabled"])("GJC aborts on %s", t => {
    expect(() => gjcStreamParser("gpt-6-sol").onLine(JSON.stringify({ type: t }))).toThrow(expect.objectContaining({ code: "director_provider_policy" }));
  });
  it("GJC aborts on another provider, model or a tool call", () => {
    for (const o of [{ provider: "openai" }, { model: "gpt-5" }, { content: [{ type: "toolCall" }] }, { stopReason: "toolUse" }])
      expect(() => gjcStreamParser("gpt-6-sol").onLine(msg(o))).toThrow(expect.objectContaining({ code: "director_provider_policy" }));
  });
  it("GJC maps errors to sanitized Korean errors without raw text", () => {
    const q = gjcStreamParser("gpt-6-sol"); q.onLine(msg({ stopReason: "error", errorMessage: "429 usage limit for someone@example.com" }));
    try { q.result(); throw 0; } catch (e) { expect(code(e)).toBe("director_provider_quota"); expect((e as Error).message).not.toMatch(/example|429/); expect((e as Error).message).toMatch(/[가-힣]/); }
    const a = gjcStreamParser("gpt-6-sol"); a.onLine(msg({ stopReason: "error", errorMessage: "401 unauthorized" }));
    expect(() => a.result()).toThrow(expect.objectContaining({ code: "director_provider_auth" }));
    expect(() => gjcStreamParser("gpt-6-sol").result()).toThrow(expect.objectContaining({ code: "director_provider_failed" }));
  });
  it("Codex rejects tool items and maps failures", () => {
    for (const t of ["command_execution", "file_change", "mcp_tool_call", "web_search", "collab_tool_call", "something_new"])
      expect(() => codexStreamParser().onLine(JSON.stringify({ type: "item.started", item: { type: t } }))).toThrow(expect.objectContaining({ code: "director_provider_policy" }));
    const ok = codexStreamParser();
    ok.onLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: '{"a":2}' } })); ok.onLine(JSON.stringify({ type: "turn.completed" }));
    expect(parsePlanText(ok.result())).toEqual({ a: 2 });
    const f = codexStreamParser(); f.onLine(JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit" } }));
    expect(() => f.result()).toThrow(expect.objectContaining({ code: "director_provider_quota" }));
  });
  it("plan text must be one JSON object", () => {
    expect(parsePlanText('```json\n{"x":1}\n```')).toEqual({ x: 1 });
    for (const t of ["[]", "hello {\"x\":1}", "", "null", "```json\n{}\n``` extra"]) expect(() => parsePlanText(t)).toThrow(DirectorProviderError);
  });
});

describe("image allowlist", () => {
  let dir = "";
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "cutroom-img-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
  it("accepts JPEG frames inside cwd and rejects everything else", async () => {
    await writeFile(join(dir, "a.jpg"), JPEG);
    expect(await validateImages([join(dir, "a.jpg")], dir)).toHaveLength(1);
    const outside = await mkdtemp(join(tmpdir(), "cutroom-out-")); await writeFile(join(outside, "x.jpg"), JPEG);
    await symlink(join(outside, "x.jpg"), join(dir, "link.jpg"));
    await writeFile(join(dir, "fake.jpg"), "not a jpeg"); await writeFile(join(dir, "p.png"), JPEG);
    for (const bad of [[join(outside, "x.jpg")], [join(dir, "link.jpg")], [join(dir, "fake.jpg")], [join(dir, "p.png")], ["a.jpg"], [join(dir, "missing.jpg")], [join(dir, "a.jpg"), join(dir, "a.jpg")], "x"])
      await expect(validateImages(bad, dir)).rejects.toMatchObject({ code: "director_images_invalid" });
    await rm(outside, { recursive: true, force: true });
  });
});

/** Fake CLIs: one node script per binary, driven by a mode file (the child env is sanitized, so env vars can't carry test intent). */
const FAKE = String.raw`
const fs=require("fs"),path=require("path"),cp=require("child_process");
const dir=__dirname,args=process.argv.slice(2),mode=fs.existsSync(dir+"/mode")?fs.readFileSync(dir+"/mode","utf8").trim():"ok";
const isGjc=path.basename(__filename).startsWith("gjc");
const log=(k,v)=>fs.appendFileSync(dir+"/calls.jsonl",JSON.stringify({k,v})+"\n");
log("call",{args,cwd:process.cwd(),env:Object.keys(process.env).sort()});
const out=s=>process.stdout.write(s+"\n");
if(args[0]==="--version"){out(isGjc?"gjc/0.22.3":"codex-cli 0.172.0");process.exit(0);}
if(isGjc&&args[0]==="--list-models"){out("openai-codex  gpt-6-sol  1M  128K  low,medium,high,xhigh,max  yes");if(mode!=="missingastra")out("openai-codex  gpt-6.2-astra  600K  128K  low,medium,high,xhigh,max  yes");process.exit(0);}
if(isGjc&&args[0]==="accounts"){out(fs.readFileSync(dir+"/accounts.json","utf8"));process.exit(0);}
if(!isGjc&&args[0]==="login"){out(mode==="apikey"?"Logged in using an API key - sk-***":"Logged in using ChatGPT");process.exit(0);}
if(!isGjc&&args[0]==="features"){const off=new Set();for(let i=0;i<args.length;i++)if(args[i]==="--disable")off.add(args[i+1]);
  for(const f of off)out(f.padEnd(40)+" stable             "+(mode==="stuck"&&f==="unified_exec"?"true":"false"));process.exit(0);}
if(mode==="hang"){const g=cp.spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});fs.writeFileSync(dir+"/grandchild.pid",String(g.pid));fs.writeFileSync(dir+"/child.pid",String(process.pid));setInterval(()=>{},1000);return;}
if(mode==="flood"){process.stdout.write("x".repeat(5*1024*1024)+"\n",()=>process.exit(0));return;}
let stdin="";try{stdin=fs.readFileSync(0,"utf8");}catch{}
log("stdin",stdin.length);
if(isGjc){
  if(mode==="tool"){out(JSON.stringify({type:"tool_execution_start"}));setInterval(()=>{},1000);return;}
  out(JSON.stringify({type:"session"}));
  out(JSON.stringify({type:"message_end",message:{role:"assistant",provider:"openai-codex",model:mode==="wrongmodel"?"gpt-6-astra":args[args.indexOf("--model")+1].split("/")[1],stopReason:mode==="quota"?"error":"stop",errorMessage:mode==="quota"?"429 usage limit":undefined,content:[{type:"text",text:'{"cuts":[]}'}]}}));
  process.exit(mode==="quota"?1:0);
}else{
  out(JSON.stringify({type:"thread.started"}));
  out(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:'{"cuts":[1]}'}}));
  out(JSON.stringify({type:"turn.completed"}));process.exit(0);
}`;

describe("provider layer with fake CLIs", () => {
  let bin = "", work = "";
  const cfg = (o: Partial<ProviderConfig> = {}): ProviderConfig => ({
    ...defaultConfig({}), gjcPath: join(bin, "gjc"), codexPath: join(bin, "codex"),
    trust: async p => (p.startsWith(bin) ? p : null), runTimeoutMs: 10_000, statusTimeoutMs: 5_000, killGraceMs: 300, ...o,
  });
  const calls = async () => (await readFile(join(bin, "calls.jsonl"), "utf8")).trim().split("\n").map(l => JSON.parse(l));
  const run = (layer: ReturnType<typeof createDirectorProviderLayer>, provider: string, signal = new AbortController().signal, images: string[] = []) =>
    layer.runDirectorProvider({ provider, prompt: "자막을 정리해 주세요", images, schema: { type: "object" }, cwd: work, signal });
  beforeEach(async () => {
    bin = await mkdtemp(join(tmpdir(), "cutroom-bin-")); work = await mkdtemp(join(tmpdir(), "cutroom-work-"));
    for (const n of ["gjc", "codex"]) { await writeFile(join(bin, n), `#!${process.execPath}\n${FAKE}`); await chmod(join(bin, n), 0o755); }
    await writeFile(join(bin, "accounts.json"), accounts(row()));
    await writeFile(join(work, "f1.jpg"), JPEG);
    process.env.OPENAI_API_KEY = "sk-test-should-not-leak";
  });
  afterEach(async () => { delete process.env.OPENAI_API_KEY; await rm(bin, { recursive: true, force: true }); await rm(work, { recursive: true, force: true }); });

  it("reports status, recommends GJC, keeps OmO off and never exposes identity", async () => {
    const s = await createDirectorProviderLayer(cfg()).directorProviders();
    expect(s.recommended).toBe("gjc-openai-codex");
    expect(s.providers.map(p => [p.id, p.available])).toEqual([["gjc-openai-codex", true], ["codex-chatgpt", true], ["omo", false]]);
    expect(JSON.stringify(s)).not.toMatch(/example\.com|sk-/);
  });
  it("runs GJC pinned with a sanitized env, attaches images, and cleans scratch", async () => {
    const r = await run(createDirectorProviderLayer(cfg()), "gjc-openai-codex", undefined, [join(work, "f1.jpg")]);
    expect(r).toEqual({ plan: { cuts: [] }, engine: "gjc/openai-codex/gpt-6-sol" });
    const c = (await calls()).filter(x => x.k === "call" && x.v.args[0] === "-p")[0].v;
    expect(c.args).toContain("openai-codex/id:29"); expect(c.args.some((a: string) => a.startsWith("@") && a.endsWith("/f1.jpg"))).toBe(true);
    expect(c.env).not.toContain("OPENAI_API_KEY"); expect(c.env.every((k: string) => /^(HOME|USER|LOGNAME|PATH|LANG|TMPDIR|NO_COLOR|TERM|GJC_[A-Z_]+|__CF_USER_TEXT_ENCODING)$/.test(k))).toBe(true);
    expect(c.cwd).toContain(".provider-");
    expect((await readdir(work)).filter(n => n.startsWith(".provider-"))).toEqual([]);
  });
  it("runs only the exact listed Astra 6.2 model; rejects fuzzy aliases and substitution", async () => {
    const layer = createDirectorProviderLayer(cfg());
    const invoke = (model: string) => layer.runDirectorProvider({provider:"gjc-openai-codex", model, effort:"xhigh", prompt:"fixture", images:[join(work,"f1.jpg")], cwd:work, schema:{type:"object"}, signal:new AbortController().signal});
    const result = await invoke("gpt-6.2-astra"); expect(result.engine).toBe("gjc/openai-codex/gpt-6.2-astra");
    await expect(invoke("astra")).rejects.toMatchObject({code:"director_provider_option"});
    await writeFile(join(bin,"mode"),"missingastra");
    await expect(invoke("gpt-6.2-astra")).rejects.toMatchObject({code:"director_provider_option"});
    expect((await calls()).filter(c=>c.k==="call"&&c.v.args[0]==="-p")).toHaveLength(1);
    await writeFile(join(bin,"mode"),"wrongmodel");
    await expect(invoke("gpt-6.2-astra")).rejects.toMatchObject({code:"director_provider_policy"});
  });
  it("refuses to run when the credential row changes after it was pinned", async () => {
    const layer = createDirectorProviderLayer(cfg());
    expect((await layer.directorProviders()).providers[0]!.available).toBe(true);
    await writeFile(join(bin, "accounts.json"), accounts(row({ credentialId: 77 })));
    await expect(run(layer, "gjc-openai-codex")).rejects.toMatchObject({ code: "director_provider_unavailable" });
    expect((await calls()).some(x => x.k === "call" && x.v.args[0] === "-p")).toBe(false);
  });
  it("refuses ambiguous GJC accounts without spawning a run", async () => {
    await writeFile(join(bin, "accounts.json"), accounts(row(), row({ credentialId: 30 })));
    await expect(run(createDirectorProviderLayer(cfg()), "gjc-openai-codex")).rejects.toMatchObject({ code: "director_provider_unavailable" });
  });
  it("kills the run on a tool event, and maps quota errors", async () => {
    await writeFile(join(bin, "mode"), "tool");
    await expect(run(createDirectorProviderLayer(cfg()), "gjc-openai-codex")).rejects.toMatchObject({ code: "director_provider_policy" });
    await writeFile(join(bin, "mode"), "quota");
    await expect(run(createDirectorProviderLayer(cfg()), "gjc-openai-codex")).rejects.toMatchObject({ code: "director_provider_quota" });
  });
  it("cancel kills the whole child process group", async () => {
    await writeFile(join(bin, "mode"), "hang");
    const ac = new AbortController();
    const p = run(createDirectorProviderLayer(cfg()), "gjc-openai-codex", ac.signal);
    // By the clock, not a poll count: the fake CLI is started several times before it hangs, slowly under load.
    for (const until = Date.now() + 120_000; Date.now() < until;) { try { if ((await readFile(join(bin, "child.pid"), "utf8")).length) break; } catch { /* not written yet */ } await new Promise(r => setTimeout(r, 50)); }
    ac.abort();
    await expect(p).rejects.toMatchObject({ code: "director_provider_cancelled" });
    const gpid = Number(await readFile(join(bin, "grandchild.pid"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(gpid, 0)).toThrow(), { timeout: 30_000, interval: 50 });
  });
  it("bounds time and stdout", async () => {
    await writeFile(join(bin, "mode"), "hang");
    await expect(run(createDirectorProviderLayer(cfg({ runTimeoutMs: 500 })), "gjc-openai-codex")).rejects.toMatchObject({ code: "director_provider_timeout" });
    await writeFile(join(bin, "mode"), "flood");
    await expect(run(createDirectorProviderLayer(cfg()), "gjc-openai-codex")).rejects.toMatchObject({ code: "director_provider_output_limit" });
  });
  it("runs official Codex only when selected, prompt via stdin, schema file, no API key env", async () => {
    const r = await run(createDirectorProviderLayer(cfg()), "codex-chatgpt", undefined, [join(work, "f1.jpg")]);
    expect(r).toEqual({ plan: { cuts: [1] }, engine: "codex-cli/chatgpt/gpt-6-sol" });
    const all = await calls(); const c = all.find(x => x.k === "call" && x.v.args[0] === "exec")!.v;
    expect(c.args).toContain("--ignore-user-config"); expect(c.args.some((a: string) => a.startsWith("--image=") && a.endsWith("f1.jpg"))).toBe(true);
    expect(c.env).not.toContain("OPENAI_API_KEY");
    expect(all.find(x => x.k === "stdin")!.v).toBeGreaterThan(10);
  });
  it("keeps Codex off when login is not ChatGPT or a tool cannot be disabled; unknown/omo ids fail", async () => {
    await writeFile(join(bin, "mode"), "apikey");
    let s = await createDirectorProviderLayer(cfg()).directorProviders();
    expect(s.providers[1]).toMatchObject({ id: "codex-chatgpt", available: false }); expect(JSON.stringify(s)).not.toMatch(/sk-/);
    await writeFile(join(bin, "mode"), "stuck");
    s = await createDirectorProviderLayer(cfg()).directorProviders();
    expect(s.providers[1]!.available).toBe(false); expect(s.providers[1]!.detail).toMatch(/unified_exec/);
    await expect(run(createDirectorProviderLayer(cfg()), "codex-chatgpt")).rejects.toMatchObject({ code: "director_provider_unavailable" });
    await expect(run(createDirectorProviderLayer(cfg()), "omo")).rejects.toMatchObject({ code: "director_provider_unavailable" });
    await expect(run(createDirectorProviderLayer(cfg()), "openai-api")).rejects.toMatchObject({ code: "director_provider_unknown" });
  });
  it("untrusted binaries are unavailable", async () => {
    const s = await createDirectorProviderLayer(cfg({ trust: async () => null })).directorProviders();
    expect(s.recommended).toBeNull();
  });
});
