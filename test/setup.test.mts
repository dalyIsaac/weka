import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { originLocation, sameRepository } from "../src/setup.mts";
import {
  drawRemoteUrl,
  drawUrlDecorations,
  hostName,
  repoSegment,
} from "./support/generators.mts";
import { withTempDir } from "./support/temp.mts";

const CWD = tmpdir();

describe("sameRepository", () => {
  it("treats trailing slashes, a trailing .git and host case as cosmetic", () => {
    hegel.test(
      (tc) => {
        const host = tc.draw(hostName());
        const path = `${tc.draw(repoSegment())}/${tc.draw(repoSegment())}`;
        const plain = `https://${host}/${path}`;
        const { gitSuffix, slashes, upperHost } = tc.draw(
          gs.composite(drawUrlDecorations),
        );
        const shownHost = upperHost ? host.toUpperCase() : host;
        const variant = `https://${shownHost}/${path}${gitSuffix ? ".git" : ""}${slashes}`;
        assert.equal(sameRepository(plain, variant, CWD), true, variant);
        assert.equal(sameRepository(variant, plain, CWD), true, variant);
      },
      { testCases: 100 },
    );
  });

  it("never treats different repository paths as equal", () => {
    hegel.test(
      (tc) => {
        const host = tc.draw(hostName());
        const url = `https://${host}/${tc.draw(repoSegment())}/${tc.draw(repoSegment())}`;
        // Appending a character changes the path or the host, so the two never name the same repository.
        const other = tc.draw(gs.booleans())
          ? url.replace(/\/([^/]*)$/, `/$1x`)
          : url.replace(/^https:\/\/([^/]*)/, `https://$1x`);
        assert.equal(sameRepository(url, other, CWD), false, `${url} ${other}`);
      },
      { testCases: 100 },
    );
  });

  it("does not treat https and ssh forms of one repository as equal", () => {
    hegel.test(
      (tc) => {
        const host = tc.draw(hostName());
        const path = `${tc.draw(repoSegment())}/${tc.draw(repoSegment())}`;
        assert.equal(
          sameRepository(`https://${host}/${path}`, `git@${host}:${path}`, CWD),
          false,
          path,
        );
      },
      { testCases: 50 },
    );
  });

  it("is symmetric", () => {
    hegel.test(
      (tc) => {
        const a = tc.draw(gs.composite(drawRemoteUrl));
        const b = tc.draw(gs.composite(drawRemoteUrl));
        assert.equal(
          sameRepository(a, b, CWD),
          sameRepository(b, a, CWD),
          `${a} ${b}`,
        );
      },
      { testCases: 150 },
    );
  });
});

describe("sameRepository for local paths", () => {
  it("treats a directory, its trailing-separator, ./ and symlink forms as one repository, and a different directory as another", () => {
    hegel.test(
      (tc) => {
        const name = tc.draw(repoSegment());
        withTempDir((base) => {
          const dir = join(base, name);
          const other = join(base, `${name}-other`);
          mkdirSync(dir);
          mkdirSync(other);
          const variants = [`${dir}${sep}`, `${base}/./${name}`];
          // A symlink is only one more variant; if this platform can't create one, it is left out.
          const link = join(base, "link");
          try {
            symlinkSync(
              dir,
              link,
              process.platform === "win32" ? "junction" : "dir",
            );
            variants.push(link);
          } catch {
            // Symlinks unavailable here.
          }
          for (const variant of variants) {
            assert.equal(sameRepository(dir, variant, CWD), true, variant);
            assert.equal(sameRepository(variant, dir, CWD), true, variant);
          }
          assert.equal(sameRepository(dir, other, CWD), false, other);
        });
      },
      { testCases: 10 },
    );
  });
});

describe("file:// URLs", () => {
  it("name the local path they point at, for origin and for the URL argument", () => {
    hegel.test(
      (tc) => {
        const name = tc.draw(repoSegment());
        withTempDir((base) => {
          const dir = join(base, name);
          const other = join(base, `${name}-other`);
          mkdirSync(dir);
          mkdirSync(other);
          const url = pathToFileURL(dir).href;
          assert.equal(originLocation(url, base), dir, url);
          assert.equal(sameRepository(url, dir, CWD), true, url);
          assert.equal(sameRepository(dir, url, CWD), true, url);
          assert.equal(sameRepository(url, other, CWD), false, url);
          assert.equal(
            sameRepository(url, pathToFileURL(other).href, CWD),
            false,
            url,
          );
        });
      },
      { testCases: 10 },
    );
  });
});
