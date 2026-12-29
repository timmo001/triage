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
  ])("leaves %j", (text) => {
    expect(correctUserUnit(text, { unit, scope: "user" })).toBe(text);
  });

  test("leaves a system unit's commands", () => {
    const text = "sudo systemctl restart app.service; journalctl -u app";

    expect(correctUserUnit(text, { unit, scope: "system" })).toBe(text);
  });
});
