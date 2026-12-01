import { expect, test } from "vitest";
import { fileUrl } from "../../src/shared/fileurl";

test("file URLs survive names with #, ? and spaces", () => {
  expect(fileUrl("/Users/maya/Music/exports/Mix #2?.wav")).toBe("file:///Users/maya/Music/exports/Mix%20%232%3F.wav");
  expect(fileUrl("/a/100%.wav")).toBe("file:///a/100%25.wav");
});

test("Windows paths", () => {
  expect(fileUrl("C:\\Users\\maya\\exports\\a#b.wav")).toBe("file:///C:/Users/maya/exports/a%23b.wav");
});
