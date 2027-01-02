import { describe, expect, test } from "bun:test";
import { correctUserUnit } from "./unitCommands.js";

const unit = "app.service";

describe("correctUserUnit", () => {
  test.each([
    ["journalctl -u app.service", "journalctl --user-unit app.service"],
    ["journalctl -b -u app -n 50", "journalctl -b --user-unit app -n 50"],
    ["journalctl -xeu app.service", "journalctl -xe --user-unit app.service"],
    ["journalctl --unit app", "journalctl --user-unit app"],
    ["journalctl --unit='app.service'", "journalctl --user-unit='app.service'"],
    ["sudo journalctl -u app", "journalctl --user-unit app"],
    ["systemctl status app.service", "systemctl --user status app.service"],
    [
      'sudo systemctl enable --now "app"',
      'systemctl --user enable --now "app"',
    ],
    [
      "Run `systemctl restart app`, then `journalctl -u app | tail`.",
      "Run `systemctl --user restart app`, then `journalctl --user-unit app | tail`.",
    ],
    [
      "Run sudo systemctl restart docker.service and check journalctl -u app.",
      "Run sudo systemctl restart docker.service and check journalctl --user-unit app.",
    ],
    [
      "Run systemctl --user status other, then systemctl stop app then systemctl start app",
      "Run systemctl --user status other, then systemctl --user stop app then systemctl --user start app",
    ],
    [
      "```bash\nsystemctl stop app\njournalctl \\\n  -u app\n```",
      "```bash\nsystemctl --user stop app\njournalctl \\\n  --user-unit app\n```",
    ],
    ["sudo systemctl --user restart app", "systemctl --user restart app"],
    ["systemctl status other app", "systemctl --user status other app"],
    [
      "Run `sudo systemctl restart other app.service --now` again.",
      "Run `systemctl --user restart other app.service --now` again.",
    ],
    [
      "Run systemctl restart other.service app again.",
      "Run systemctl --user restart other.service app again.",
    ],
    [
      "systemctl -o short status -n all app",
      "systemctl --user -o short status -n all app",
    ],
    [
      "systemctl kill --signal TERM app",
      "systemctl --user kill --signal TERM app",
    ],
    [
      "systemctl show -p ActiveState app",
      "systemctl --user show -p ActiveState app",
    ],
    [
      "sudo systemctl \\\n  restart \\\n  app",
      "systemctl --user \\\n  restart \\\n  app",
    ],
    ["journalctl -u \\\n  app", "journalctl --user-unit \\\n  app"],
    ["sudo systemctl --user\\\nrestart app", "systemctl --user\\\nrestart app"],
    [
      "Avoid running with sudo\nsystemctl status app",
      "Avoid running with sudo\nsystemctl --user status app",
    ],
    [
      "systemctl status app && systemctl status other app",
      "systemctl --user status app && systemctl --user status other app",
    ],
    [
      "- systemctl status other app\n1. $ systemctl stop other app",
      "- systemctl --user status other app\n1. $ systemctl --user stop other app",
    ],
  ])("corrects %j", (wrong, right) => {
    expect(correctUserUnit(wrong, { unit, scope: "user" })).toBe(right);
    expect(correctUserUnit(right, { unit, scope: "user" })).toBe(right);
  });

  test("finds a unit with characters a shell or pattern would change", () => {
    expect(
      correctUserUnit(String.raw`journalctl -u 'app-a\x2db@1.service'`, {
        unit: String.raw`app-a\x2db@1.service`,
        scope: "user",
      }),
    ).toBe(String.raw`journalctl --user-unit 'app-a\x2db@1.service'`);
  });

  test.each([
    "journalctl --user -u app.service",
    "journalctl -u app.service --user",
    "systemctl --user restart app.service",
    "systemctl restart app.service --user",
    "systemctl --system status app.service",
    "journalctl -u app-helper.service",
    "journalctl -u my-app.service",
    "sudo systemctl restart app.timer",
    "sudo systemctl restart app@1.service",
    "sudo systemctl daemon-reload",
    "Use systemctl to restart app, or edit app.service.",
    "Run systemctl status and app shows as failed.",
    "Run `systemctl status`, which says app failed, then check `app`.",
    "systemctl status shows app is failing.",
    "sudo systemctl --user restart other",
    "sudo systemctl --user --machine=someone@ restart app",
    "sudo systemctl --system restart other app",
    "systemctl restart other app-helper my-app app.timer",
    "`systemctl restart other # not app`",
    "systemctl --host=remote restart app",
    "journalctl -M someone@ -u app",
    "`systemctl restart -H remote app`",
    "systemctl --user\\\nrestart app",
    "sudo systemctl --system\\\nrestart app",
    "systemctl status app/config",
    "Type ``a ` b`` first. Then systemctl status shows app is failing.",
    "```\necho `\n```\nThen systemctl status shows app is failing.",
  ])("leaves %j", (text) => {
    expect(correctUserUnit(text, { unit, scope: "user" })).toBe(text);
  });

  test("leaves a system unit's commands", () => {
    const text = "sudo systemctl restart app.service; journalctl -u app";

    expect(correctUserUnit(text, { unit, scope: "system" })).toBe(text);
  });

  test.each([
    ["app.timer", "systemctl restart app.timer.service"],
    ["app.timer.service", "systemctl restart app.timer"],
  ])("for %j leaves %j", (named, text) => {
    expect(correctUserUnit(text, { unit: named, scope: "user" })).toBe(text);
  });
});
