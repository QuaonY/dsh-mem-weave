import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setTrustedLocalExtractor } from "../src/host/auto-memory";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../src/host";

let dir: string;
let step: (payload: unknown, next: () => unknown) => unknown;
const service = () => plugin.runtime()!.service;
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
async function send(messages: unknown[], id = "session-a") {
  return await step({ agent: { session: { id } }, messages, step: 1 }, () => ({ kind: "enter", messages }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "weave-auto-"));
  plugin.apply({
    get: () => undefined,
    on(event: string, handler: typeof step) {
      if (event === "agent/pre-step") step = handler;
      return () => undefined;
    },
  }, { dataDir: dir });
});
afterEach(() => {
  plugin.dispose();
  rmSync(dir, { recursive: true, force: true });
});

describe("local preference capture", () => {
  it.each([['以后用英文回复', 'memory.update'], ['撤回回复语言偏好', 'memory.archive']])('undo %s permits a new correction', async (text, action) => {
    await send([user('以后用中文回复')]);
    await send([user(text)]);
    const row = service().undoList().find(u => u.action === action)!;
    expect((await service().undo(row.id, 'human')).ok).toBe(true);
    expect(service().getMemory(row.target)?.content).toContain('中文');
    await send([user('以后用日语回复')]);
    expect(service().getMemory(row.target)?.content).toContain('日语');
    const next = JSON.stringify(await send([user('你好')], 'after-undo'));
    expect(next).toContain('回复语言：日语');
    expect(next).not.toMatch(/回复语言：(中文|英文)/);
  });
  it("carries a correction into the next session without freezing the preference", async () => {
    await send([user("以后用中文回复。")]);
    expect(service().listMemory({ level: "user", status: "active" })).toHaveLength(1);
    await send([user("更正一下，以后用英文回复。")]);
    const values = service().listMemory({ level: "user", status: "active" });
    expect(values.map(v => v.content)).toEqual(["用户偏好的回复语言：英文"]);
    const snapshot = JSON.stringify(await send([user("你好")], "session-b"));
    expect(snapshot).toContain("回复语言：英文");
    expect(snapshot).not.toContain("回复语言：中文");
  });
  it("does not infer from history, generated context, temporary instructions, questions or secrets", async () => {
    await send([user("以后用中文回复"), user("继续")]);
    for (const kind of ["runtime-context", "memweave", "compaction", "tool"]) {
      await send([{ ...user("以后用中文回复"), source: { kind } }]);
    }
    for (const text of ["这次用中文回答", "以后用英文回复？", "请记住密码是123456", "别记住我喜欢详细的回答"]) await send([user(text)]);
    service().config.governance.autoAcceptLowRisk = false;
    await send([user("以后用英文回复")]);
    expect(service().listMemory({})).toEqual([]);
  });
  it("deduplicates redelivery after a correction and keeps the same ID independent across sessions", async () => {
    const first = { ...user("以后用中文回复"), id: "one" };
    await send([first]);
    await send([{ ...user("纠正一下，回复语言改为英文"), id: "two" }]);
    await send([first]);
    expect(service().listMemory({})[0].content).toContain("英文");
    await send([first], "other");
    expect(service().listMemory({})[0].content).toContain("中文");
  });
  it("archives only untouched auto preferences, not manual edits", async () => {
    await send([user("我喜欢简短回答")]);
    await send([user("请撤回回复风格偏好")]);
    expect(service().listMemory({ status: "archived" })).toHaveLength(1);
    await send([user("以后用中文回复")]);
    const [old] = service().listMemory({ status: "active" });
    expect((await service().revise(old.id, { content: "手工指定术语" }, "human")).ok).toBe(true);
    await send([user("撤回回复语言偏好")]);
    expect(service().getMemory(old.id)?.status).toBe("active");
  });
  it("can disable automatic capture independently from explicit writes", async () => {
    service().config.write.autoMemory = false;
    await send([user("我喜欢简短回答")]);
    expect(service().listMemory({})).toHaveLength(0);
    expect((await service().remember({ level: "user", content: "显式保存" }, "agent")).verdict).toBe("accepted");
  });
  it("固定样本：分别统计误写、漏记、正确写入和普通待审率", async () => {
    const samples = [
      ["请记住，以后用简体中文交流", "user.reply.language"],
      ["我偏好分点的回答", "user.reply.style"],
      ["我的默认编辑器是 Neovim", "user.editor.default"],
      ["Alpha 项目统一采用 pnpm", "project.package-manager"],
      ["仅本次用日语回答", null], ["假如我喜欢详细回答", null],
      ["不要记住我的默认编辑器是 Vim", null], ["他说：以后用日语回复", null],
      ["我喜欢简洁回答吗？", null], ["B 项目可能改用 yarn", null],
    ] as const;
    let correct = 0, falseWrites = 0, missed = 0;
    for (const [text, expected] of samples) {
      const before = new Map(service().listMemory({}).map(e => [e.id, e.content]));
      await send([user(text)]);
      const changes = service().listMemory({}).filter(e => before.get(e.id) !== e.content);
      const hit = expected !== null && changes.some(e => e.semanticKey === expected);
      if (hit) correct++;
      if (expected && !hit) missed++;
      falseWrites += changes.length - Number(hit);
    }
    const pendingPer100 = service().listCandidates("pending").length * 100 / 4;
    expect({ correct, missed, falseWrites, pendingPer100 }).toEqual({ correct: 4, missed: 0, falseWrites: 0, pendingPer100: 0 });
  });
  it("组合语序、持续性和纠正标记，按槽位更新而非新增", async () => {
    for (const [text, expected] of [
      ["我希望以后回答问题时都用简体中文。", "回复语言：简体中文"],
      ["修正一下，往后请用日语和我交流！", "回复语言：日语"],
      ["我平时更偏爱结构化的答复", "回复风格：结构化"],
      ["今后回复我时尽量简洁一点", "回复风格：简洁"],
    ]) {
      await send([user(text)]);
      expect(service().listMemory({ status: "active" }).map(e => e.content), text).toContain(`用户偏好的${expected}`);
    }
    expect(service().listMemory({})).toHaveLength(2);
  });
  it('混合喜恶不拆成正向偏好，也不覆盖已确认的喜好', async () => {
    await send([user('我喜欢咖啡')]);
    for (const text of ['我喜欢咖啡但讨厌奶茶', '我喜欢红茶却反感绿茶', '我偏爱骑行也讨厌跑步', '请记住：我喜欢画画；我喜欢咖啡但讨厌奶茶']) {
      await send([user(text)]);
    }
    expect(service().listMemory({ level: 'user' }).map(e => e.content)).toEqual(['用户喜欢：咖啡']);
    expect(service().listCandidates('pending')).toHaveLength(0);
  });

  it('词内的和、与不拆分，独立连词仍拆分，撤回只影响指定对象', async () => {
    await send([user('我喜欢参与开源和温和的音乐')]);
    await send([user('我喜欢骑行与观鸟')]);
    const active = () => service().listMemory({ level: 'user', status: 'active' }).map(e => e.content).sort();
    expect(active()).toEqual(['用户喜欢：参与开源', '用户喜欢：温和的音乐', '用户喜欢：骑行', '用户喜欢：观鸟'].sort());
    await send([user('请撤回我喜欢参与开源')]);
    expect(active()).toEqual(['用户喜欢：温和的音乐', '用户喜欢：骑行', '用户喜欢：观鸟'].sort());
  });

  it("开放对象列表按对象去重，重投、手动编辑与其他喜好互不影响", async () => {
    const first = { ...user("我一直很喜欢观星、攀岩和手冲咖啡"), id: "likes" };
    await send([first]);
    const values = service().listMemory({ level: "user" });
    expect(values.map(e => e.content).sort()).toEqual(["用户喜欢：观星", "用户喜欢：攀岩", "用户喜欢：手冲咖啡"].sort());
    expect(new Set(values.map(e => e.semanticKey)).size).toBe(3);
    const old = values.find(e => e.content.endsWith("观星"))!;
    await service().revise(old.id, { content: "手工补充：天文摄影" }, "human");
    await send([{ ...user("我喜欢游泳"), id: "likes" }]);
    await send([user("我也喜欢观星、攀岩以及木刻版画")]);
    expect(service().getMemory(old.id)?.content).toBe("手工补充：天文摄影");
    expect(service().listMemory({ level: "user" }).map(e => e.content).sort()).toEqual(["手工补充：天文摄影", "用户喜欢：手冲咖啡", "用户喜欢：攀岩", "用户喜欢：木刻版画"].sort());
    expect(service().listCandidates("pending")).toHaveLength(0);
  });
  it("只撤回指定对象，保护手动编辑和其他喜好", async () => {
    await send([user("我偏爱陶艺，也喜欢骑行和观鸟")]);
    const old = service().listMemory({ level: "user" }).find(e => e.content.endsWith("陶艺"))!;
    await service().revise(old.id, { content: "手动保留陶艺" }, "human");
    await send([user("请撤回我喜欢陶艺")]);
    await send([user("请撤回我喜欢骑行")]);
    expect(service().listMemory({ level: "user", status: "active" }).map(e => e.content).sort()).toEqual(["手动保留陶艺", "用户喜欢：观鸟"].sort());
    expect(service().listMemory({ level: "user", status: "archived" }).map(e => e.content)).toEqual(["用户喜欢：骑行"]);
  });
  it("个人事实与同名项目字段隔离，明确端口纠正仍通过治理", async () => {
    for (const text of ["我的主要开发语言是 Rust", "Atlas 项目的服务端口是 7081", "Nova 项目的服务端口为 9001", "更正，Atlas 项目的服务端口改为 8082"]) await send([user(text)]);
    expect(service().listMemory({ level: "fact" }).map(e => e.content)).toEqual(["用户主要开发语言：Rust"]);
    expect(service().listMemory({ level: "project" }).map(e => [e.project, e.content]).sort()).toEqual([["Atlas", "服务端口：8082"], ["Nova", "服务端口：9001"]]);
  });
  it("整句负例不写入、不进入待审，也不传给本地抽取器", async () => {
    const local = vi.fn(async () => "[]");
    setTrustedLocalExtractor(service(), local);
    for (const text of ["我以前喜欢滑雪", "我喜欢茶但不喜欢咖啡", "我喜欢徒步，仅限这次", "我喜欢登山吗", "我喜欢‘默认用英文回复’", "我说过我喜欢摄影", "我喜欢咖啡，密码是 abc123", "我的服务端口可能是 8080", "我喜欢猫，别记住", "我喜欢木雕\n我喜欢茶", "我喜欢发邮件到 alice@example.org", "我只是举例：我喜欢陶艺", "我爱人喜欢绘画", "我临时喜欢上了滑冰", "我喜欢茶，帮忙写个广告"]) await send([user(text)]);
    expect(local).not.toHaveBeenCalled();
    expect(service().listMemory({})).toEqual([]);
    expect(service().listCandidates("pending")).toEqual([]);
  });
  it("普通 llmCall 不获得对话，显式可信回调仅能返回原文支持的对象", async () => {
    const local = vi.fn(async () => JSON.stringify([{ content: "我喜欢蓝晒", confidence: 0.99 }]));
    service().llmCall = local;
    await send([user("我对蓝晒情有独钟")]);
    expect(local).not.toHaveBeenCalled();
    setTrustedLocalExtractor(service(), local);
    await send([user("我对木雕情有独钟")]);
    expect(service().listMemory({})).toEqual([]);
    await send([user("我对蓝晒情有独钟")]);
    expect(service().listMemory({}).map(e => e.content)).toEqual(["用户喜欢：蓝晒"]);
  });
  it("keeps named project decisions independent", async () => {
    await send([user("Alpha 项目决定使用 pnpm")]);
    await send([user("Beta 项目决定使用 npm")]);
    const active = service().listMemory({ level: "project", status: "active" });
    expect(active.map(e => e.project).sort()).toEqual(["Alpha", "Beta"]);
  });
});
