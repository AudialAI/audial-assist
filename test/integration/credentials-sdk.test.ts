// The credentials file the app writes is the one the Python SDK (and so audial-mcp) reads.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { writeCredentials } from "../../src/main/audial/credentials";
import { withCommonBins } from "../../src/main/shellenv";

const sdk = path.resolve(__dirname, "..", "..", "..", "audial-sdk");

test.skipIf(!fs.existsSync(sdk))("the SDK loads credentials written by the app", () => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "afl-sdk-"));
  process.env.AUDIAL_TEST_HOME = home;
  try {
    writeCredentials({ api_key: "aud_0123456789abcdef_" + "x".repeat(32), user_id: "uid-sdk", email: "a@b.c", key_name: "k",
      api_base_url: "https://api.audialmusic.ai/api" });
    const env = withCommonBins({ PATH: process.env.PATH || "", HOME: home });
    const out = execFileSync("uv", ["run", "--directory", sdk, "python", "-c",
      "from audial.utils.config import load_credentials; c = load_credentials(); print(c['user_id'], c['email'])"],
      { env, encoding: "utf8", timeout: 120_000 });
    expect(out.trim().split("\n").at(-1)).toBe("uid-sdk a@b.c");
  } finally {
    delete process.env.AUDIAL_TEST_HOME;
  }
});
