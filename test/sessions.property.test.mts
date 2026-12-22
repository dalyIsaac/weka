import assert from "node:assert/strict";
import { it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { devContainerUri } from "../src/session-commands.mts";

it("the VS Code URI gives back the host path and the folder", () =>
  hegel.test((tc) => {
    const text = gs.text({
      minSize: 1,
      maxSize: 12,
      excludeCategories: ["Cs"],
    });
    const hostPath = tc.draw(text);
    const names = tc.draw(gs.arrays(text, { minSize: 1, maxSize: 3 }));
    tc.assume(names.every((name) => name !== "." && name !== ".."));
    const folder = `/${names.join("/")}`;
    const uri = devContainerUri(hostPath, folder);
    const [, hex, path] =
      /^vscode-remote:\/\/dev-container\+([0-9a-f]+)(\/[^?#]*)$/.exec(uri) ??
      [];
    assert.equal(Buffer.from(hex ?? "", "hex").toString("utf8"), hostPath);
    assert.equal(decodeURIComponent(path ?? ""), folder);
  }));
