import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A port nothing was listening on a moment ago. */
const freePort = () => {
  const listener = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = Number(listener.url.port);

  void listener.stop(true);

  return port;
};

describe("Server deletes", () => {
  const tokens = { host: "", worker: "", admin: "" };
  const port = freePort();
  const ingressPort = freePort();
  let directory = "";
  let server: ReturnType<typeof Bun.spawn> | undefined;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "triage-server-"));

    // Nothing of the caller's, so this can never reach a real server
    const env = {
      PATH: Bun.env["PATH"] ?? "",
      HOME: directory,
      XDG_STATE_HOME: directory,
      TRIAGE_SERVER_DB: join(directory, "server.db"),
    };

    const triage = ["bun", join(import.meta.dir, "../index.ts")];

    for (const [scope, command] of [
      ["host", "hosts"],
      ["worker", "workers"],
      ["admin", "admins"],
    ] as const) {
      const added = Bun.spawnSync([...triage, command, "add", scope], { env });

      tokens[scope] = added.stdout.toString().trim().split("\n").at(-1) ?? "";
    }

    server = Bun.spawn(
      [
        ...triage,
        "serve",
        "--hostname",
        "127.0.0.1",
        "--port",
        String(port),
        "--ingress-port",
        String(ingressPort),
        // So this test is Home Assistant Core to the ingress port
        "--ingress-from",
        "127.0.0.2",
        "--ingress-mcp-from",
        "127.0.0.1",
      ],
      { env, stdout: "ignore", stderr: "ignore" },
    );

    for (const listening of [port, ingressPort]) {
      while (
        !(await fetch(`http://127.0.0.1:${listening}/mcp`).catch(() => null))
      ) {
        await Bun.sleep(50);
      }
    }
  }, 30_000);

  afterAll(async () => {
    server?.kill();
    await server?.exited;
    await rm(directory, { recursive: true, force: true });
  });

  test("lets only an admin delete", async () => {
    const statuses = (token: string) =>
      Promise.all(
        ["", "/events/host/event", "/hosts/host"].map(async (path) => {
          const response = await fetch(
            `http://127.0.0.1:${port}/api/issues/0123456789abcdef${path}`,
            {
              method: "DELETE",
              headers: { authorization: `Bearer ${token}` },
            },
          );

          return response.status;
        }),
      );

    expect(await statuses(tokens.host)).toEqual([401, 401, 401]);
    expect(await statuses(tokens.worker)).toEqual([401, 401, 401]);
    // Let in, to find there's no such issue
    expect(await statuses(tokens.admin)).toEqual([404, 404, 404]);
  });

  test("keeps the delete tools from the ingress port's MCP", async () => {
    const listed = async (listening: number, authorization?: string) => {
      const url = `http://127.0.0.1:${listening}/mcp`;

      const headers = {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(authorization !== undefined && { authorization }),
      };

      const initialized = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          },
        }),
      });

      const response = await fetch(url, {
        method: "POST",
        headers: {
          ...headers,
          "mcp-protocol-version": "2025-06-18",
          "mcp-session-id": initialized.headers.get("mcp-session-id") ?? "",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });

      return response.text();
    };

    const ingress = await listed(ingressPort);
    const admin = await listed(port, `Bearer ${tokens.admin}`);

    expect(ingress).toContain("merge_issues");
    expect(ingress).not.toContain("delete_issue");
    expect(admin).toContain("delete_issue");
    expect(admin).toContain("delete_issue_events");
  });
});
