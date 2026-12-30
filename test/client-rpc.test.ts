/**
 * Client RPC 服务缺失时应降级返回，不让页面刷新抛异常。
 */
import { afterEach, describe, expect, it } from "vitest";
import { rpc, setRpcCtx } from "../src/client/ui";
import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { RPC_METHODS } from "../src/host/rpc";

it("界面直接调用的 RPC 均已注册，静态参数包含所有必填字段", () => {
  const methods = new Map(RPC_METHODS.map(m => [`${m.ns}/${m.method}`, m.parameters]));
  expect(methods.size).toBe(RPC_METHODS.length);
  const errors: string[] = [];
  const checked = new Set<string>();
  for (const name of readdirSync('src/client', { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts'))) {
    const source = ts.createSourceFile(name, readFileSync(`src/client/${name}`, 'utf8'), ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'rpc') {
        const [id, args] = node.arguments;
        if (id && ts.isStringLiteralLike(id)) {
          const spec = methods.get(id.text);
          const where = `${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${id.text}`;
          if (!spec) errors.push(`${where}: 未注册`);
          else for (const branch of args && ts.isConditionalExpression(args) ? [args.whenTrue, args.whenFalse] : [args]) {
            if (branch && (!ts.isObjectLiteralExpression(branch) || branch.properties.some(ts.isSpreadAssignment))) continue;
            checked.add(id.text);
            const keys = new Set(branch?.properties.map(p => p.name?.getText().replace(/^['"]|['"]$/g, '')));
            for (const key of spec.required ?? []) if (!keys.has(key)) errors.push(`${where}: 缺少 ${key}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(errors).toEqual([]);
  expect(checked.has('backup/restore')).toBe(true);
});

afterEach(() => setRpcCtx(null));

describe("client RPC", () => {
  it("remote context 未注入时返回 E_UNAVAILABLE", async () => {
    setRpcCtx(null);
    await expect(rpc("status/get")).resolves.toEqual({
      ok: false,
      code: "E_UNAVAILABLE",
      message: "remote.memweave context has not been injected",
    });
  });

  it("无 context 时返回 E_UNAVAILABLE", async () => {
    setRpcCtx({});
    await expect(rpc("status/get")).resolves.toMatchObject({ ok: false, code: "E_UNAVAILABLE" });
  });

  it("调用 Typert 命名空间并解包成功结果", async () => {
    const calls: unknown[][] = [];
    setRpcCtx({ remote: { memweave: { invoke: async (...args: unknown[]) => { calls.push(args); return { ok: true, value: { ok: true, result: 7 } }; } } } });
    await expect(rpc("status/get", {}, "human")).resolves.toEqual({ ok: true, result: 7 });
    expect(calls).toEqual([["status/get", {}, "human"]]);
  });

  it("保留 Typert Remote 返回的具体错误", async () => {
    setRpcCtx({ remote: { memweave: { invoke: async () => ({ ok: false, error: { code: "gateway/unmounted", message: "method not mounted" } }) } } });
    await expect(rpc("status/get")).resolves.toEqual({ ok: false, code: "gateway/unmounted", message: "method not mounted" });
  });

  it("命名空间尚未挂载时返回可诊断错误", async () => {
    setRpcCtx({ remote: {} });
    await expect(rpc("status/get")).resolves.toEqual({ ok: false, code: "E_UNAVAILABLE", message: "remote.memweave.invoke is not mounted" });
  });

  it("调用拒绝时保留原始错误", async () => {
    setRpcCtx({ remote: { memweave: { invoke: async () => { throw new Error("gateway disconnected"); } } } });
    await expect(rpc("status/get")).resolves.toMatchObject({ ok: false, code: "E_REMOTE", message: "Error: gateway disconnected" });
  });
});
