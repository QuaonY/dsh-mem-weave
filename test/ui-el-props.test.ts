/**
 * @vitest-environment happy-dom
 * el() 的 value/checked 必须走 DOM 属性而不是 setAttribute：
 * - setAttribute("value", ...) 对 textarea 无效，画像描述框会显示为空，保存即清空数据；
 * - setAttribute("checked", "false") 是布尔属性，反而让复选框选中。
 */
import { afterEach, describe, expect, it } from "vitest";
import { el, setRpcCtx, state } from "../src/client/ui";
import { pageProfile } from "../src/client/profile";
import type { UserProfile } from "../src/profile/types";

afterEach(() => {
  setRpcCtx(null);
  state.data = {};
  state.lang = "zh";
});

describe("el() 表单属性", () => {
  it("textarea 的 value 写入 DOM 属性", () => {
    const ta = el("textarea", { value: "已有的画像描述" });
    expect(ta.value).toBe("已有的画像描述");
  });

  it("checkbox checked:false 不选中，true / \"checked\" 选中", () => {
    expect(el("input", { type: "checkbox", checked: false }).checked).toBe(false);
    expect(el("input", { type: "checkbox", checked: true }).checked).toBe(true);
    // 旧调用点用字符串 "checked"，保持兼容
    expect(el("input", { type: "checkbox", checked: "checked" }).checked).toBe(true);
    expect(el("input", { type: "checkbox" }).checked).toBe(false);
  });

  it("input / option 的 value 正常", () => {
    expect(el("input", { type: "text", value: "abc" }).value).toBe("abc");
    expect(el("option", { value: "x", text: "X" }).value).toBe("x");
  });
});

describe("画像页表单", () => {
  const item = {
    category: "preference" as const,
    content: "喜欢简洁回复",
    source: "stated" as const,
    confidence: 1,
    evidenceIds: ["m1"],
    lastConfirmedAt: Date.now(),
  };
  const profile: UserProfile = {
    summary: "摘要",
    preferences: [item],
    communicationStyle: [],
    goals: [],
    boundaries: [],
    relationship: [],
    generatedAt: Date.now(),
    baseMemoryCount: 1,
    customDescription: "用户手改过的描述",
  };

  it("旧配置仅显示注入开关，空画像可重新生成", () => {
    state.data.profileResult = { ok: true, enabled: false };
    const node = pageProfile();
    expect(Array.from(node.querySelectorAll<HTMLInputElement>('input[type=checkbox]'), input => input.name)).toEqual(['injectToS2']);
    expect(node.textContent).toContain("重新生成");
  });

  it("只读时可查看依据，不允许修改摘要、移除和清空", () => {
    state.data.profileResult = { ok: true, profile };
    state.readonly = true;
    try {
      const node = pageProfile();
      const buttons = Array.from(node.querySelectorAll("button"));
      for (const label of ["编辑摘要", "重新生成", "移除", "清空画像"]) {
        expect(buttons.find(b => b.textContent === label)?.disabled).toBe(true);
      }
      expect(buttons.find(b => b.textContent === "查看证据")?.disabled).toBe(false);
    } finally { state.readonly = false; }
  });

  it("加载失败提示重试，不误报为画像已关闭", () => {
    state.data.profileResult = { ok: false, message: "数据暂不可用" };
    const node = pageProfile();
    expect(node.querySelector('[role="alert"]')?.textContent).toBe("数据暂不可用");
    expect(node.textContent).toContain("重新加载");
  });

  it("筛选、行内依据、长文展开和编辑摘要", () => {
    state.data.profileResult = { ok: true, profile: { ...profile, goals: [{ ...item, category: "goal", content: "学习绘画".repeat(55) }] } };
    const node = pageProfile();
    const click = (label: string) => Array.from(node.querySelectorAll("button")).find(b => b.textContent === label)!.click();
    expect(Array.from(node.querySelectorAll<HTMLInputElement>('input[type=checkbox]'), input => input.name)).toEqual(['injectToS2']);
    click("查看证据");
    expect(node.querySelector<HTMLElement>(".mw-portrait-evidence")?.hidden).toBe(false);
    click("目标 1");
    expect(node.querySelectorAll(".mw-portrait-list section:not([hidden])")).toHaveLength(1);
    click("展开全文");
    expect(node.textContent).toContain("学习绘画".repeat(55));
    click("编辑摘要");
    expect(node.querySelector("textarea")?.value).toBe("用户手改过的描述");
    click("取消");
    expect(node.querySelector("textarea")?.parentElement?.hidden).toBe(true);
  });
});